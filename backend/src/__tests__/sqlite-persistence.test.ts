import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { describe, it, expect } from "vitest";
import { Keypair } from "@solana/web3.js";
import { TreasolDatabase, PersistentStrategyStore } from "../services/sqlite-db.js";
import { AgentWalletService } from "../services/agent-wallet.js";
import { FaucetService } from "../services/faucet.js";
import { PermitService } from "../services/permit-service.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { PacificaClient } from "../services/pacifica-client.js";
import { RaydiumClient } from "../services/raydium-client.js";
import { McpToolService } from "../services/mcp-tools.js";
import { StrategyRunner } from "../services/strategy-runner.js";
import { StrategySchema } from "../schemas/strategy.js";

describe("SQLite Persistence across backend restarts", () => {
  it("persists wallets, balances, security limits, strategies, trades, positions, and cron logs", async () => {
    const dbPath = path.join(os.tmpdir(), `treasol-sqlite-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    const owner = Keypair.generate().publicKey.toBase58();

    try {
      // Session 1: write state across every backend service
      const db1 = new TreasolDatabase(dbPath);
      const walletSvc1 = new AgentWalletService(db1);
      const createdWallet = walletSvc1.getOrCreateAgentWallet(owner);

      const faucet1 = new FaucetService(undefined, db1);
      faucet1.adjustUsdcBalance(createdWallet.agentAddress, 325.5);

      const permit1 = new PermitService(undefined, db1);
      await permit1.grantPermit(owner, 750, 750, 125, createdWallet.agentAddress);

      const store1 = new PersistentStrategyStore(db1);
      const stratId = crypto.randomUUID();
      const strat = StrategySchema.parse({
        id: stratId,
        title: "Persist Swap BTC",
        description: "Every 60s swap 25 USDC to BTC",
        walletAddress: owner,
        isLive: false,
        cronStatus: "active",
        positionState: "idle",
        triggers: [{ type: "schedule", targetAsset: "BTC", operator: ">=", value: 60, intervalHours: 0.0167 }],
        actions: [{ type: "spot_swap", inputToken: "USDC", outputToken: "BTC", amount: 25, maxSlippageBps: 50, leverage: 1, venue: "raydium" }],
        riskLimits: { maxDailyBudgetUsd: 750, stopLossPercent: 5, takeProfitPercent: 10, reduceOnly: true },
        createdAt: "2026-11-26T00:00:00.000Z",
      });
      store1.set(strat.id, strat);

      const paper1 = new PaperTradingEngine(new PacificaClient(), db1);
      paper1.addTrade({
        id: "trade-sqlite-1",
        strategyId: strat.id,
        timestamp: "2026-11-26T00:01:00.000Z",
        type: "spot_buy",
        asset: "BTC",
        entryPrice: 60000,
        currentPrice: 60000,
        amount: 25,
        pnlUsd: 0,
        pnlPercent: 0,
        status: "OPEN",
        venue: "raydium",
      });

      const mcp1 = new McpToolService({
        agentWalletService: walletSvc1,
        pacificaClient: new PacificaClient(),
        raydiumClient: new RaydiumClient(),
        paperEngine: paper1,
        faucetService: faucet1,
        permitService: permit1,
        strategiesStore: store1,
        db: db1,
      });

      const runner1 = new StrategyRunner({
        strategiesStore: store1,
        mcpTools: mcp1,
        paperEngine: paper1,
        permitService: permit1,
        db: db1,
      });
      await runner1.tickStrategy(strat.id);
      const expectedUsdcAfterTick = (await faucet1.getBalance(createdWallet.agentAddress)).usdcBalance;
      const expectedTradesCount = paper1.getPaperHistory(strat.id).length;
      const expectedPositionsCount = mcp1.getPositionsForOwner(owner).length;

      db1.close();

      // Session 2: reopen fresh service instances against the same SQLite file
      const db2 = new TreasolDatabase(dbPath);
      const walletSvc2 = new AgentWalletService(db2);
      const restoredWallet = walletSvc2.getOrCreateAgentWallet(owner);
      expect(restoredWallet.agentAddress).toBe(createdWallet.agentAddress);
      expect(restoredWallet.isNew).toBe(false);

      const faucet2 = new FaucetService(undefined, db2);
      const restoredBal = await faucet2.getBalance(restoredWallet.agentAddress);
      expect(restoredBal.usdcBalance).toBe(expectedUsdcAfterTick);

      const permit2 = new PermitService(undefined, db2);
      const restoredPermit = await permit2.getPermitStatus(owner);
      expect(restoredPermit.isActive).toBe(true);
      expect(restoredPermit.maxDailyBudgetUsd).toBe(750);
      expect(restoredPermit.maxSlippageBps).toBe(125);

      const store2 = new PersistentStrategyStore(db2);
      expect(store2.size).toBe(1);
      expect(store2.get(strat.id)?.title).toBe("Persist Swap BTC");
      expect(store2.get(strat.id)?.cronStatus).toBe("active");

      const paper2 = new PaperTradingEngine(new PacificaClient(), db2);
      expect(paper2.getPaperHistory(strat.id)).toHaveLength(expectedTradesCount);
      expect(paper2.getAllTrades().some((t) => t.id === "trade-sqlite-1")).toBe(true);

      const mcp2 = new McpToolService({
        agentWalletService: walletSvc2,
        pacificaClient: new PacificaClient(),
        raydiumClient: new RaydiumClient(),
        paperEngine: paper2,
        faucetService: faucet2,
        permitService: permit2,
        strategiesStore: store2,
        db: db2,
      });
      expect(mcp2.getPositionsForOwner(owner)).toHaveLength(expectedPositionsCount);
      expect(mcp2.getPositionsForOwner(owner)[0].asset).toBe("BTC");

      const runner2 = new StrategyRunner({
        strategiesStore: store2,
        mcpTools: mcp2,
        paperEngine: paper2,
        permitService: permit2,
        db: db2,
      });
      expect(runner2.getLogsForStrategy(strat.id).length).toBeGreaterThanOrEqual(1);
      db2.close();
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) {
        const f = `${dbPath}${suffix}`;
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  });

  it("persists wallet rename and delete (re-promoting next active wallet) across restart", () => {
    const dbPath = path.join(os.tmpdir(), `treasol-wallet-mgmt-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    const owner = Keypair.generate().publicKey.toBase58();

    try {
      const db1 = new TreasolDatabase(dbPath);
      const svc1 = new AgentWalletService(db1);
      const w1 = svc1.getOrCreateAgentWallet(owner);
      const w2 = svc1.createAdditionalWallet(owner);

      const renamed = svc1.renameWallet(owner, w2.agentAddress, "Perp Alpha");
      expect(renamed.label).toBe("Perp Alpha");

      // Cannot delete if down to last wallet; first verify deleting w2 succeeds and promotes w1
      const delRes = svc1.deleteWallet(owner, w2.agentAddress);
      expect(delRes.deletedAddress).toBe(w2.agentAddress);
      expect(delRes.activeWallet.agentAddress).toBe(w1.agentAddress);
      expect(delRes.activeWallet.isActive).toBe(true);

      // Cannot delete last remaining wallet
      expect(() => svc1.deleteWallet(owner, w1.agentAddress)).toThrow(/last remaining/i);

      // Rename w1 and verify persistence across restart
      svc1.renameWallet(owner, w1.agentAddress, "Primary Treasury");
      db1.close();

      const db2 = new TreasolDatabase(dbPath);
      const svc2 = new AgentWalletService(db2);
      const list = svc2.listWalletsForOwner(owner);
      expect(list).toHaveLength(1);
      expect(list[0].agentAddress).toBe(w1.agentAddress);
      expect(list[0].label).toBe("Primary Treasury");
      db2.close();
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) {
        const f = `${dbPath}${suffix}`;
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  });
});
