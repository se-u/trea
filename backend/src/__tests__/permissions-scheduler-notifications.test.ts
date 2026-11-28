import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { describe, it, expect, vi } from "vitest";
import { Keypair } from "@solana/web3.js";
import { TreasolDatabase, PersistentStrategyStore } from "../services/sqlite-db.js";
import { AgentWalletService } from "../services/agent-wallet.js";
import { FaucetService } from "../services/faucet.js";
import { PermitService } from "../services/permit-service.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { PacificaClient } from "../services/pacifica-client.js";
import { RaydiumClient } from "../services/raydium-client.js";
import { McpToolService } from "../services/mcp-tools.js";
import { StrategyRunner, RunnerEvent } from "../services/strategy-runner.js";
import { StrategyLLMParser } from "../services/llm-parser.js";
import { StrategySchema } from "../schemas/strategy.js";

describe("Ask/Auto Permissions, Exact Scheduler & Deduplicated Notifications", () => {
  it("enforces Ask vs Auto executionMode and persists mode in SQLite", async () => {
    const dbPath = path.join(os.tmpdir(), `treasol-mode-test-${Date.now()}.sqlite`);
    const owner = Keypair.generate().publicKey.toBase58();

    try {
      const db1 = new TreasolDatabase(dbPath);
      const permit1 = new PermitService(undefined, db1);
      expect(permit1.getExecutionMode(owner)).toBe("ask");
      permit1.setExecutionMode(owner, "auto");
      db1.close();

      const db2 = new TreasolDatabase(dbPath);
      const permit2 = new PermitService(undefined, db2);
      expect(permit2.getExecutionMode(owner)).toBe("auto");

      const walletSvc = new AgentWalletService(db2);
      const agent = walletSvc.getOrCreateAgentWallet(owner);
      const faucet = new FaucetService(undefined, db2);
      faucet.adjustUsdcBalance(agent.agentAddress, 500);
      const pacifica = new PacificaClient();
      const raydiumClient = new RaydiumClient("https://api.devnet.solana.com", pacifica);
      const executeSpotSpy = vi.spyOn(raydiumClient, "executeSpotTrade").mockResolvedValue({
        success: true,
        mode: "live",
        side: "buy",
        asset: "BTC",
        inputToken: "USDC",
        outputToken: "BTC",
        inputAmount: 10,
        outputAmount: 0.00015,
        fillPriceUsd: 66000,
        amountUsd: 10,
        slippageBps: 50,
        priceImpactPct: 0.05,
        txSignature: "5MockAutoSwapSig1111111111111111111111111",
        explorerUrl: "https://explorer.solana.com/tx/5MockAutoSwapSig1111111111111111111111111?cluster=devnet",
        agentAddress: agent.agentAddress,
        quoteSource: "raydium_devnet",
      });

      const mcpTools = new McpToolService({
        agentWalletService: walletSvc,
        pacificaClient: pacifica,
        raydiumClient,
        paperEngine: new PaperTradingEngine(pacifica, db2),
        faucetService: faucet,
        permitService: permit2,
        strategiesStore: new PersistentStrategyStore(db2),
        db: db2,
      });

      const parser = new StrategyLLMParser("");

      // Ask mode returns pendingActions instead of executing trade
      const askRes = await parser.chat("beli 10 USDC ke BTC", [], owner, mcpTools, undefined, {
        executionMode: "ask",
      });
      expect(executeSpotSpy).not.toHaveBeenCalled();
      expect(askRes.pendingActions?.length).toBe(1);
      expect(askRes.pendingActions?.[0].tool).toBe("execute_spot_trade");

      // Auto mode executes immediately
      const autoRes = await parser.chat("beli 10 USDC ke BTC", [], owner, mcpTools, undefined, {
        executionMode: "auto",
      });
      expect(executeSpotSpy).toHaveBeenCalledTimes(1);
      expect(autoRes.toolCalls?.[0].tool).toBe("execute_spot_trade");
      expect(autoRes.pendingActions).toBeUndefined();

      db2.close();
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) {
        const f = `${dbPath}${suffix}`;
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  });

  it("sets exact nextRunAt, avoids waiting_for_schedule log spam, and deduplicates notifications", async () => {
    const dbPath = path.join(os.tmpdir(), `treasol-notif-test-${Date.now()}.sqlite`);
    const owner = Keypair.generate().publicKey.toBase58();

    try {
      const db = new TreasolDatabase(dbPath);
      const walletSvc = new AgentWalletService(db);
      const agent = walletSvc.getOrCreateAgentWallet(owner);
      const faucet = new FaucetService(undefined, db);
      faucet.adjustUsdcBalance(agent.agentAddress, 500);
      const permit = new PermitService(undefined, db);
      const pacifica = new PacificaClient();
      const paper = new PaperTradingEngine(pacifica, db);
      const store = new PersistentStrategyStore(db);

      const strat = StrategySchema.parse({
        id: crypto.randomUUID(),
        title: "Scheduled 1x BTC",
        description: "Swap $10 USDC to BTC every 60s (max 1x)",
        walletAddress: owner,
        isLive: false,
        cronStatus: "paused",
        positionState: "idle",
        intervalSeconds: 60,
        maxExecutions: 1,
        triggers: [{ type: "schedule", targetAsset: "BTC", operator: ">=", value: 60, intervalHours: 0.0167 }],
        actions: [{ type: "spot_swap", inputToken: "USDC", outputToken: "BTC", amount: 10, maxSlippageBps: 50, leverage: 1, venue: "raydium" }],
        riskLimits: { maxDailyBudgetUsd: 500, stopLossPercent: 5, takeProfitPercent: 10, reduceOnly: true },
        createdAt: new Date().toISOString(),
      });
      store.set(strat.id, strat);

      const mcp = new McpToolService({
        agentWalletService: walletSvc,
        pacificaClient: pacifica,
        raydiumClient: new RaydiumClient("https://api.devnet.solana.com", pacifica),
        paperEngine: paper,
        faucetService: faucet,
        permitService: permit,
        strategiesStore: store,
        db,
      });

      const runner = new StrategyRunner({
        strategiesStore: store,
        mcpTools: mcp,
        paperEngine: paper,
        permitService: permit,
        db,
      });

      const events: RunnerEvent[] = [];
      runner.onEvent((e) => events.push(e));

      const started = runner.startStrategyCron(strat.id);
      expect(started?.nextRunAt).toBeTruthy();

      // Early manual tick must NOT write waiting_for_schedule spam to logs
      const waitTick = await runner.tickStrategy(strat.id);
      expect(waitTick.status).toBe("waiting");
      expect(runner.getLogsForStrategy(strat.id).some((l) => l.status === "waiting")).toBe(false);

      // Force elapsed schedule -> triggers execution + creates exactly 1 notification
      const sRef = store.get(strat.id)!;
      sRef.cronStartedAt = new Date(Date.now() - 120_000).toISOString();
      store.set(strat.id, sRef);

      const execTick = await runner.tickStrategy(strat.id);
      expect(execTick.status).toBe("executed");
      expect(store.get(strat.id)?.cronStatus).toBe("completed");
      expect(store.get(strat.id)?.nextRunAt).toBeUndefined();

      const notifs = db.listNotifications(owner, 20);
      expect(notifs).toHaveLength(1);
      expect(notifs[0].status).toBe("executed");
      expect(events.some((e) => e.type === "notification")).toBe(true);

      // Duplicate insert with same dedupeKey must be ignored cleanly
      const dupInserted = db.insertNotification({
        ...notifs[0],
        id: crypto.randomUUID(),
      });
      expect(dupInserted).toBe(false);

      db.markNotificationsRead(owner);
      expect(db.listNotifications(owner, 20)[0].isRead).toBe(true);

      permit.setExecutionMode(owner, "auto");
      const statusBeforeGrant = await permit.getPermitStatus(owner);
      expect(statusBeforeGrant.exists).toBe(false);
      expect(statusBeforeGrant.revoked).toBe(false);

      const liveSched = StrategySchema.parse({
        id: crypto.randomUUID(),
        title: "Live Scheduled Check",
        description: "Must not false-pause before Kill Switch",
        walletAddress: owner,
        isLive: true,
        triggers: [{ type: "schedule", targetAsset: "BTC", operator: ">=", value: 30, intervalHours: 1 }],
        actions: [
          {
            type: "spot_swap",
            inputToken: "dUSDC",
            outputToken: "BTC",
            amount: 10,
            maxSlippageBps: 50,
            leverage: 1,
            venue: "raydium",
          },
        ],
        cronStatus: "active",
        positionState: "idle",
        intervalSeconds: 30,
        maxExecutions: 1,
        cronStartedAt: new Date(Date.now() - 45_000).toISOString(),
        executionCount: 0,
        riskLimits: { maxDailyBudgetUsd: 500, stopLossPercent: 5, takeProfitPercent: 10, reduceOnly: true },
        createdAt: new Date().toISOString(),
      });
      store.set(liveSched.id, liveSched);
      const liveTick = await runner.tickStrategy(liveSched.id);
      expect(liveTick.status).toBe("executed");
      expect(liveTick.actionTaken).not.toBe("paused_by_kill_switch");

      await permit.revokePermit(owner);
      const liveBlocked = StrategySchema.parse({
        ...liveSched,
        id: crypto.randomUUID(),
        cronStatus: "active",
        executionCount: 0,
      });
      store.set(liveBlocked.id, liveBlocked);
      const revokedTick = await runner.tickStrategy(liveBlocked.id);
      expect(revokedTick.actionTaken).toBe("paused_by_kill_switch");

      runner.stop();
      db.close();
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) {
        const f = `${dbPath}${suffix}`;
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  });
});
