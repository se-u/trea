import crypto from "crypto";
import { Strategy, type ExecutionAction } from "../schemas/strategy.js";
import { McpToolService, CronControlDelegate } from "./mcp-tools.js";
import { PaperTradingEngine } from "./paper-engine.js";
import { PermitService } from "./permit-service.js";
import { executeScheduledSplPayout } from "./solana-pay.js";
import type { SupportedTransferAsset } from "./wallet-transfer.js";
import type { StoredNotificationRow, TreasolDatabase } from "./sqlite-db.js";

export interface CronTickLog {
  timestamp: string;
  strategyId: string;
  strategyTitle: string;
  phase: "entry" | "exit";
  metric: string;
  observedValue: number;
  targetValue: number;
  triggered: boolean;
  status: "waiting" | "scheduled" | "executing" | "executed" | "failed" | "paused" | "completed";
  actionTaken: string;
  error?: string;
  txResult?: any;
}

export type RunnerEvent =
  | {
      type: "strategy_status";
      strategyId: string;
      status: string;
      nextRunAt?: string;
      executionCount?: number;
      lastError?: string;
      timestamp: string;
    }
  | {
      type: "notification";
      notification: StoredNotificationRow;
    };

/**
 * Event-driven strategy scheduler:
 * - Schedule triggers use exact per-strategy `setTimeout` targeted to `nextRunAt`
 *   (no 15s polling jitter and no `waiting_for_schedule` log spam).
 * - Conditional triggers (`funding_rate`, `price_threshold`) evaluate market feeds
 *   silently and log/notify on trigger fires or failures.
 */
export class StrategyRunner implements CronControlDelegate {
  private strategiesStore: Map<string, Strategy>;
  private mcpTools: McpToolService;
  private paperEngine: PaperTradingEngine;
  private permitService: PermitService;
  private db?: TreasolDatabase;
  private timer: NodeJS.Timeout | null = null;
  private scheduledTimers = new Map<string, NodeJS.Timeout>();
  private executingIds = new Set<string>();
  private listeners = new Set<(ev: RunnerEvent) => void>();
  private isTicking = false;
  private intervalMs = 15000;
  private logs: CronTickLog[] = [];

  constructor(deps: {
    strategiesStore: Map<string, Strategy>;
    mcpTools: McpToolService;
    paperEngine: PaperTradingEngine;
    permitService: PermitService;
    db?: TreasolDatabase;
  }) {
    this.strategiesStore = deps.strategiesStore;
    this.mcpTools = deps.mcpTools;
    this.paperEngine = deps.paperEngine;
    this.permitService = deps.permitService;
    this.db = deps.db;
    if (this.db) {
      this.logs = this.db.listCronLogs(100);
    }
    this.mcpTools.setCronDelegate(this);
  }

  onEvent(listener: (ev: RunnerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitEvent(ev: RunnerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        // Ignore listener failure
      }
    }
  }

  private getScheduleIntervalMs(strat: Strategy): number {
    const activeTrigger =
      strat.positionState === "entered" && strat.exitTriggers?.length
        ? strat.exitTriggers[0]
        : strat.triggers[0];
    const intervalSec =
      strat.intervalSeconds ||
      (activeTrigger?.intervalHours ? activeTrigger.intervalHours * 3600 : 60);
    return Math.max(1000, Math.round(intervalSec * 1000));
  }

  private isScheduleStrategy(strat: Strategy): boolean {
    const activeTrigger =
      strat.positionState === "entered" && strat.exitTriggers?.length
        ? strat.exitTriggers[0]
        : strat.triggers[0];
    return activeTrigger?.type === "schedule";
  }

  private clearStrategyTimer(strategyId: string): void {
    const existing = this.scheduledTimers.get(strategyId);
    if (existing) {
      clearTimeout(existing);
      this.scheduledTimers.delete(strategyId);
    }
  }

  private armStrategyTimer(strat: Strategy): void {
    this.clearStrategyTimer(strat.id);
    if (strat.cronStatus !== "active" || !this.isScheduleStrategy(strat)) return;

    const targetMs = strat.nextRunAt
      ? new Date(strat.nextRunAt).getTime()
      : new Date(strat.lastExecutedAt || strat.cronStartedAt || strat.createdAt).getTime() +
        this.getScheduleIntervalMs(strat);
    const delayMs = Math.max(250, Math.min(targetMs - Date.now(), 2_147_483_647));

    const handle = setTimeout(() => {
      this.scheduledTimers.delete(strat.id);
      this.tickStrategy(strat.id).catch((err) => {
        console.warn("[StrategyRunner] Scheduled execution error:", err?.message || err);
      });
    }, delayMs);
    handle.unref();
    this.scheduledTimers.set(strat.id, handle);
  }

  start(intervalMs: number = 15000): void {
    this.intervalMs = intervalMs;
    // Re-arm all active schedule strategies persisted in SQLite
    for (const strat of this.strategiesStore.values()) {
      if (strat.cronStatus === "active" && this.isScheduleStrategy(strat)) {
        if (!strat.nextRunAt) {
          const baseMs = new Date(strat.lastExecutedAt || strat.cronStartedAt || strat.createdAt).getTime();
          strat.nextRunAt = new Date(baseMs + this.getScheduleIntervalMs(strat)).toISOString();
          this.strategiesStore.set(strat.id, strat);
        }
        this.armStrategyTimer(strat);
      }
    }

    if (this.timer) return;
    // Conditional watcher checks only non-schedule (price/funding) strategies silently
    this.timer = setInterval(() => {
      this.tickConditionalActive().catch((err) => {
        console.warn("[StrategyRunner] Background watcher error:", err?.message || err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const handle of this.scheduledTimers.values()) {
      clearTimeout(handle);
    }
    this.scheduledTimers.clear();
  }

  startStrategyCron(strategyId: string): Strategy | null {
    const strat = this.strategiesStore.get(strategyId);
    if (!strat) return null;
    const nowIso = new Date().toISOString();
    strat.cronStatus = "active";
    if (!strat.cronStartedAt) strat.cronStartedAt = nowIso;
    if (!strat.positionState) strat.positionState = "idle";

    if (this.isScheduleStrategy(strat)) {
      const intervalMs = this.getScheduleIntervalMs(strat);
      strat.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
      this.strategiesStore.set(strategyId, strat);
      this.armStrategyTimer(strat);
      this.pushLog({
        timestamp: nowIso,
        strategyId: strat.id,
        strategyTitle: strat.title,
        phase: strat.positionState === "entered" ? "exit" : "entry",
        metric: "schedule",
        observedValue: 0,
        targetValue: Math.round(intervalMs / 1000),
        triggered: false,
        status: "scheduled",
        actionTaken: `Scheduled for ${new Date(strat.nextRunAt).toLocaleTimeString()}`,
      });
    } else {
      this.strategiesStore.set(strategyId, strat);
      if (!this.timer) {
        this.start(this.intervalMs);
      }
    }

    this.emitEvent({
      type: "strategy_status",
      strategyId: strat.id,
      status: "active",
      nextRunAt: strat.nextRunAt,
      executionCount: strat.executionCount || 0,
      timestamp: nowIso,
    });

    return strat;
  }

  stopStrategyCron(strategyId: string): Strategy | null {
    const strat = this.strategiesStore.get(strategyId);
    if (!strat) return null;
    this.clearStrategyTimer(strategyId);
    strat.cronStatus = "paused";
    strat.nextRunAt = undefined;
    this.strategiesStore.set(strategyId, strat);
    this.emitEvent({
      type: "strategy_status",
      strategyId: strat.id,
      status: "paused",
      executionCount: strat.executionCount || 0,
      timestamp: new Date().toISOString(),
    });
    return strat;
  }

  getLogs(limit: number = 50): CronTickLog[] {
    return this.logs.slice(0, limit);
  }

  getLogsForStrategy(strategyId: string, limit: number = 30): CronTickLog[] {
    return this.logs.filter((l) => l.strategyId === strategyId).slice(0, limit);
  }

  getStatus() {
    const all = Array.from(this.strategiesStore.values());
    const activeJobs = all.filter((s) => s.cronStatus === "active");
    return {
      running: Boolean(this.timer) || this.scheduledTimers.size > 0,
      intervalMs: this.intervalMs,
      activeCount: activeJobs.length,
      totalStrategies: all.length,
      activeJobs: activeJobs.map((s) => ({
        id: s.id,
        title: s.title,
        walletAddress: s.walletAddress,
        positionState: s.positionState || "idle",
        executionCount: s.executionCount || 0,
        nextRunAt: s.nextRunAt,
        executing: this.executingIds.has(s.id),
        lastCheckedAt: s.lastCheckedAt,
        lastExecutedAt: s.lastExecutedAt,
      })),
      recentLogs: this.getLogs(50),
    };
  }

  private pushLog(log: CronTickLog): void {
    this.logs.unshift(log);
    if (this.logs.length > 100) {
      this.logs.length = 100;
    }
    this.db?.appendCronLog(log, 500);
  }

  private recordNotification(
    strat: Strategy,
    status: "executed" | "failed" | "completed",
    message: string,
    timestamp: string,
    explorerUrl?: string
  ): void {
    const row: StoredNotificationRow = {
      id: crypto.randomUUID(),
      ownerAddress: strat.walletAddress,
      strategyId: strat.id,
      status,
      title: strat.title,
      message,
      explorerUrl,
      dedupeKey: `${strat.id}:${status}:${strat.executionCount || 0}:${timestamp}`,
      isRead: false,
      createdAt: timestamp,
    };
    const inserted = this.db ? this.db.insertNotification(row) : true;
    if (inserted) {
      this.emitEvent({ type: "notification", notification: row });
    }
  }

  async tickConditionalActive(): Promise<CronTickLog[]> {
    if (this.isTicking) return [];
    this.isTicking = true;
    const results: CronTickLog[] = [];
    try {
      for (const strat of this.strategiesStore.values()) {
        if (strat.cronStatus === "active" && !this.isScheduleStrategy(strat)) {
          const log = await this.tickStrategy(strat.id);
          results.push(log);
        }
      }
      return results;
    } finally {
      this.isTicking = false;
    }
  }

  async tickAllActive(): Promise<CronTickLog[]> {
    if (this.isTicking) return [];
    this.isTicking = true;
    const results: CronTickLog[] = [];
    try {
      for (const strat of this.strategiesStore.values()) {
        if (strat.cronStatus === "active") {
          const log = await this.tickStrategy(strat.id);
          results.push(log);
        }
      }
      return results;
    } finally {
      this.isTicking = false;
    }
  }

  async tickStrategy(strategyId: string): Promise<CronTickLog> {
    const strat = this.strategiesStore.get(strategyId);
    const now = new Date().toISOString();
    if (!strat) {
      return {
        timestamp: now,
        strategyId,
        strategyTitle: "Unknown",
        phase: "entry",
        metric: "none",
        observedValue: 0,
        targetValue: 0,
        triggered: false,
        status: "failed",
        actionTaken: "strategy_not_found",
        error: "Strategy not found",
      };
    }

    strat.lastCheckedAt = now;

    if (
      strat.cronStatus === "completed" ||
      (strat.maxExecutions && (strat.executionCount || 0) >= strat.maxExecutions && strat.positionState !== "entered")
    ) {
      this.clearStrategyTimer(strat.id);
      strat.cronStatus = "completed";
      strat.nextRunAt = undefined;
      this.strategiesStore.set(strat.id, strat);
      const log: CronTickLog = {
        timestamp: now,
        strategyId: strat.id,
        strategyTitle: strat.title,
        phase: "entry",
        metric: "max_executions",
        observedValue: strat.executionCount || 0,
        targetValue: strat.maxExecutions || 1,
        triggered: false,
        status: "completed",
        actionTaken: "completed_max_executions",
      };
      this.pushLog(log);
      this.emitEvent({
        type: "strategy_status",
        strategyId: strat.id,
        status: "completed",
        executionCount: strat.executionCount || 0,
        timestamp: now,
      });
      return log;
    }

    // Respect on-chain Kill Switch for live strategies
    if (strat.isLive) {
      const permit = await this.permitService.getPermitStatus(strat.walletAddress).catch(() => null);
      if (permit?.revoked || (permit?.exists && !permit.isActive)) {
        this.clearStrategyTimer(strat.id);
        strat.cronStatus = "paused";
        strat.nextRunAt = undefined;
        this.strategiesStore.set(strat.id, strat);
        const log: CronTickLog = {
          timestamp: now,
          strategyId: strat.id,
          strategyTitle: strat.title,
          phase: strat.positionState === "entered" ? "exit" : "entry",
          metric: "permit",
          observedValue: 0,
          targetValue: 1,
          triggered: false,
          status: "paused",
          actionTaken: "paused_by_kill_switch",
        };
        this.pushLog(log);
        return log;
      }
    }

    const isEntered = strat.positionState === "entered" && Boolean(strat.exitTriggers?.length);
    const phase: "entry" | "exit" = isEntered ? "exit" : "entry";
    const activeTrigger = isEntered ? strat.exitTriggers![0] : strat.triggers[0];
    const asset = activeTrigger.targetAsset || "SOL";

    let observedValue = 0;
    let targetValue = activeTrigger.value;
    let triggered = false;

    if (activeTrigger.type === "schedule") {
      const intervalSec = strat.intervalSeconds || (activeTrigger.intervalHours ? activeTrigger.intervalHours * 3600 : 60);
      const refIso = strat.lastExecutedAt || strat.cronStartedAt || strat.createdAt;
      const elapsedSec = Math.max(0, (Date.now() - new Date(refIso).getTime()) / 1000);
      observedValue = Number(elapsedSec.toFixed(1));
      targetValue = intervalSec;
      triggered = elapsedSec >= intervalSec - 0.5;
    } else {
      observedValue =
        activeTrigger.type === "funding_rate"
          ? await this.paperEngine.getFundingRate(asset)
          : await this.paperEngine.getLatestPrice(asset);
      triggered = this.mcpTools.evaluateTriggerValue(observedValue, activeTrigger.operator, activeTrigger.value);
    }

    if (!triggered) {
      this.strategiesStore.set(strat.id, strat);
      // Return status without polluting persistent cronLogs with repetitive waiting ticks
      return {
        timestamp: now,
        strategyId: strat.id,
        strategyTitle: strat.title,
        phase,
        metric: activeTrigger.type,
        observedValue: Number(observedValue.toFixed(4)),
        targetValue,
        triggered: false,
        status: "waiting",
        actionTaken: activeTrigger.type === "schedule" ? "waiting_for_schedule" : "waiting_for_condition",
      };
    }

    this.executingIds.add(strat.id);
    this.emitEvent({
      type: "strategy_status",
      strategyId: strat.id,
      status: "executing",
      executionCount: strat.executionCount || 0,
      timestamp: now,
    });

    let execRecord: any;

    const executeSingleAction = async (action: ExecutionAction, legPhase: "entry" | "exit") => {
      if (action.type === "rebalance") {
        if (legPhase === "exit") return null;
        return this.mcpTools.executeTool(
          "rebalance_portfolio",
          {
            ownerAddress: strat.walletAddress,
            targetWeights: action.targetWeights || { [action.outputToken]: 50, [action.inputToken]: 50 },
            driftThresholdPct: action.driftThresholdPct ?? 5,
            slippageBps: action.maxSlippageBps,
            executeLive: strat.isLive,
            strategyId: strat.id,
          },
          strat.walletAddress
        );
      }

      if (action.type === "spl_transfer") {
        if (legPhase === "exit") return null;
        if (!action.recipientAddress) {
          throw new Error("Scheduled spl_transfer action missing recipientAddress");
        }
        const asset = (action.tokenMint || action.outputToken || "dUSDC") as SupportedTransferAsset;
        const payout = await executeScheduledSplPayout({
          ownerAddress: strat.walletAddress,
          recipientAddress: action.recipientAddress,
          asset,
          amount: action.amount,
          memo: action.memo,
          checkPermit: (ctx) => {
            const check = this.permitService.checkTradeAllowance(
              ctx.ownerAddress,
              ctx.amount,
              action.maxSlippageBps
            );
            return { allowed: check.allowed, reason: check.reason };
          },
          transferAsset: async (req) => {
            const transferRec = await this.mcpTools.executeTool(
              "transfer_token",
              {
                ownerAddress: req.ownerAddress,
                destinationAddress: req.recipientAddress,
                asset: req.asset,
                amountToken: req.amount,
                strategyId: strat.id,
              },
              strat.walletAddress
            );
            this.permitService.recordSpendUsd(strat.walletAddress, req.amount);
            return transferRec.result;
          },
        });
        return {
          tool: "transfer_token",
          category: "tx",
          args: action,
          result: payout,
          summary: `PAYOUT ${payout.amount} ${payout.asset} -> ${payout.recipientAddress.slice(0, 6)}...${payout.recipientAddress.slice(-4)}`,
          timestamp: now,
        };
      }

      if (action.type === "spot_swap") {
        const isExit = legPhase === "exit";
        return this.mcpTools.executeTool(
          "execute_spot_trade",
          {
            ownerAddress: strat.walletAddress,
            side: isExit ? "sell" : "buy",
            asset: action.outputToken,
            inputToken: isExit ? action.outputToken : action.inputToken,
            outputToken: isExit ? action.inputToken : action.outputToken,
            amountUsd: action.amount,
            slippageBps: action.maxSlippageBps,
            executeLive: strat.isLive,
            strategyId: strat.id,
          },
          strat.walletAddress
        );
      }

      return this.mcpTools.executeTool(
        "execute_perp_order",
        {
          ownerAddress: strat.walletAddress,
          side: legPhase === "exit" ? "close" : action.type === "perp_short" ? "short" : "long",
          asset: action.outputToken,
          amountUsd: action.amount,
          leverage: action.leverage,
          slippageBps: action.maxSlippageBps,
          executeLive: strat.isLive,
          strategyId: strat.id,
        },
        strat.walletAddress
      );
    };

    try {
      const actionsToRun = phase === "entry" ? strat.actions : [...strat.actions].reverse();
      const legResults: any[] = [];
      for (const leg of actionsToRun) {
        const rec = await executeSingleAction(leg, phase);
        if (rec) legResults.push(rec);
      }
      execRecord =
        legResults.length <= 1
          ? legResults[0] || { summary: "No action required", result: {} }
          : {
              ...legResults[legResults.length - 1],
              summary: legResults.map((r) => r.summary).join(" + "),
              result: {
                ...legResults[legResults.length - 1]?.result,
                legs: legResults.map((r) => ({ tool: r.tool, summary: r.summary, result: r.result })),
              },
            };
      strat.positionState =
        phase === "entry" && strat.exitTriggers?.length ? "entered" : "idle";
    } catch (err: any) {
      this.executingIds.delete(strat.id);
      this.clearStrategyTimer(strat.id);
      const reason = err?.message || "Strategy execution failed";
      strat.lastError = reason;
      strat.cronStatus = "failed";
      strat.nextRunAt = undefined;
      this.strategiesStore.set(strat.id, strat);

      const failLog: CronTickLog = {
        timestamp: now,
        strategyId: strat.id,
        strategyTitle: strat.title,
        phase,
        metric: activeTrigger.type,
        observedValue: Number(observedValue.toFixed(4)),
        targetValue,
        triggered: true,
        status: "failed",
        actionTaken: `Gagal: ${reason}`,
        error: reason,
      };
      this.pushLog(failLog);
      this.recordNotification(strat, "failed", reason, now);
      this.emitEvent({
        type: "strategy_status",
        strategyId: strat.id,
        status: "failed",
        executionCount: strat.executionCount || 0,
        lastError: reason,
        timestamp: now,
      });
      return failLog;
    }

    this.executingIds.delete(strat.id);
    strat.lastError = undefined;
    strat.lastExecutedAt = now;
    strat.executionCount = (strat.executionCount || 0) + 1;

    if (strat.maxExecutions && strat.executionCount >= strat.maxExecutions && strat.positionState === "idle") {
      this.clearStrategyTimer(strat.id);
      strat.cronStatus = "completed";
      strat.nextRunAt = undefined;
    } else if (strat.cronStatus === "active" && this.isScheduleStrategy(strat)) {
      strat.nextRunAt = new Date(Date.now() + this.getScheduleIntervalMs(strat)).toISOString();
      this.armStrategyTimer(strat);
    }
    this.strategiesStore.set(strat.id, strat);

    const log: CronTickLog = {
      timestamp: now,
      strategyId: strat.id,
      strategyTitle: strat.title,
      phase,
      metric: activeTrigger.type,
      observedValue: Number(observedValue.toFixed(4)),
      targetValue,
      triggered: true,
      status: "executed",
      actionTaken: execRecord.summary,
      txResult: execRecord.result,
    };
    this.pushLog(log);
    this.recordNotification(
      strat,
      "executed",
      execRecord.summary,
      now,
      execRecord.result?.explorerUrl
    );
    this.emitEvent({
      type: "strategy_status",
      strategyId: strat.id,
      status: strat.cronStatus || "active",
      nextRunAt: strat.nextRunAt,
      executionCount: strat.executionCount || 0,
      timestamp: now,
    });
    return log;
  }
}
