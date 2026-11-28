import { Strategy } from "../schemas/strategy.js";
import { PacificaClient } from "./pacifica-client.js";
import { TreasolDatabase, getSharedDatabase } from "./sqlite-db.js";

export interface PaperTradeRecord {
  id: string;
  strategyId: string;
  timestamp: string;
  type: string;
  asset: string;
  entryPrice: number;
  currentPrice: number;
  amount: number;
  pnlUsd: number;
  pnlPercent: number;
  status: "OPEN" | "CLOSED";
  venue?: "raydium" | "jupiter" | "pacifica" | "spl";
  liveExecution?: boolean;
  inputToken?: string;
  outputToken?: string;
  inputAmount?: number;
  outputAmount?: number;
  leverage?: number;
}

export class PaperTradingEngine {
  private trades: Map<string, PaperTradeRecord[]> = new Map();
  private pacificaClient: PacificaClient;
  private db: TreasolDatabase;

  constructor(pacificaClient?: PacificaClient, db?: TreasolDatabase) {
    this.pacificaClient = pacificaClient || new PacificaClient();
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    this.db = db || (isTestEnv ? new TreasolDatabase(":memory:") : getSharedDatabase());
    for (const trade of this.db.listPaperTrades()) {
      const existing = this.trades.get(trade.strategyId) || [];
      existing.push(trade);
      this.trades.set(trade.strategyId, existing);
    }
  }

  addTrade(trade: PaperTradeRecord): void {
    const existing = this.trades.get(trade.strategyId) || [];
    existing.push(trade);
    this.trades.set(trade.strategyId, existing);
    this.db.upsertPaperTrade(trade);
  }

  getAllTrades(): PaperTradeRecord[] {
    const all: PaperTradeRecord[] = [];
    for (const list of this.trades.values()) {
      all.push(...list);
    }
    return all.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  async getLatestPrice(asset: string): Promise<number> {
    try {
      const pacificaData = await this.pacificaClient.getPrice(asset);
      if (pacificaData && pacificaData.mark) {
        const markNum = parseFloat(pacificaData.mark);
        if (!isNaN(markNum) && markNum > 0) {
          return markNum;
        }
      }
    } catch {
      // Fallback to simulated pricing if offline or endpoint unreachable
    }

    if (asset === "SOL") {
      return 185.45 + (Math.random() - 0.5) * 2.5;
    }
    return 1.0;
  }

  async getFundingRate(asset: string): Promise<number> {
    try {
      const pacificaData = await this.pacificaClient.getPrice(asset);
      if (pacificaData && pacificaData.funding) {
        const fundNum = parseFloat(pacificaData.funding);
        if (!isNaN(fundNum)) {
          return fundNum * 100;
        }
      }
    } catch {
      // Retain simulated funding rate when Pacifica is unreachable
    }

    return -0.045 + (Math.random() - 0.5) * 0.02;
  }

  async evaluateAndSimulate(strategy: Strategy): Promise<{ triggered: boolean; trade?: PaperTradeRecord }> {
    const trigger = strategy.triggers[0];
    const livePrice = await this.getLatestPrice(trigger.targetAsset);
    const liveFunding = await this.getFundingRate(trigger.targetAsset);

    let triggered = false;

    if (trigger.type === "funding_rate") {
      if (trigger.operator === "<=" && liveFunding <= trigger.value) triggered = true;
      if (trigger.operator === ">=" && liveFunding >= trigger.value) triggered = true;
    } else if (trigger.type === "price_threshold") {
      if (trigger.operator === "<=" && livePrice <= trigger.value) triggered = true;
      if (trigger.operator === ">=" && livePrice >= trigger.value) triggered = true;
    }

    if (!triggered) {
      return { triggered: false };
    }

    const action = strategy.actions[0];
    const trade: PaperTradeRecord = {
      id: Math.random().toString(36).substring(7),
      strategyId: strategy.id,
      timestamp: new Date().toISOString(),
      type: action.type,
      asset: action.outputToken,
      entryPrice: livePrice,
      currentPrice: livePrice,
      amount: action.amount,
      pnlUsd: 0,
      pnlPercent: 0,
      status: "OPEN",
      venue: action.venue,
      liveExecution: strategy.isLive,
    };

    this.addTrade(trade);

    return { triggered: true, trade };
  }

  getPaperHistory(strategyId: string): PaperTradeRecord[] {
    return this.trades.get(strategyId) || [];
  }
}
