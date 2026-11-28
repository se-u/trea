import { describe, it, expect, beforeEach } from "vitest";
import crypto from "crypto";
import { Keypair } from "@solana/web3.js";
import { TreasolDatabase } from "../services/sqlite-db.js";
import { AgentWalletService } from "../services/agent-wallet.js";
import { PacificaClient } from "../services/pacifica-client.js";
import { RaydiumClient } from "../services/raydium-client.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { FaucetService } from "../services/faucet.js";
import { PermitService } from "../services/permit-service.js";
import { AiProvenanceService } from "../services/provenance-service.js";
import { PortfolioRebalancer } from "../services/rebalancer.js";
import { McpToolService } from "../services/mcp-tools.js";
import { StrategyRunner } from "../services/strategy-runner.js";
import { StrategyLLMParser } from "../services/llm-parser.js";
import { StrategySchema, type Strategy } from "../schemas/strategy.js";

describe("Wave 2: StrategyRunner & McpToolService Integration", () => {
  const ownerWallet = Keypair.generate().publicKey.toBase58();
  let db: TreasolDatabase;
  let agentWalletService: AgentWalletService;
  let faucetService: FaucetService;
  let permitService: PermitService;
  let paperEngine: PaperTradingEngine;
  let provenanceService: AiProvenanceService;
  let mcpTools: McpToolService;
  let runner: StrategyRunner;
  let strategiesStore: Map<string, Strategy>;

  beforeEach(async () => {
    db = new TreasolDatabase(":memory:");
    agentWalletService = new AgentWalletService(db);
    const pacificaClient = new PacificaClient();
    const raydiumClient = new RaydiumClient(undefined, pacificaClient);
    paperEngine = new PaperTradingEngine(pacificaClient, db);
    faucetService = new FaucetService(undefined, db);
    permitService = new PermitService(undefined, db);
    provenanceService = new AiProvenanceService({ db });
    strategiesStore = new Map<string, Strategy>();

    const walletSummary = agentWalletService.getOrCreateAgentWallet(ownerWallet);
    await faucetService.requestFaucet(walletSummary.agentAddress, 2, 500);

    mcpTools = new McpToolService({
      agentWalletService,
      pacificaClient,
      raydiumClient,
      paperEngine,
      faucetService,
      permitService,
      provenanceService,
      rebalancer: new PortfolioRebalancer(),
      strategiesStore,
      db,
    });

    runner = new StrategyRunner({
      strategiesStore,
      mcpTools,
      paperEngine,
      permitService,
      db,
    });
  });

  it("executes rebalance_portfolio via StrategyRunner and attaches provenance proof", async () => {
    const strat: Strategy = StrategySchema.parse({
      id: crypto.randomUUID(),
      title: "60/40 SOL Rebalance",
      description: "Maintain 60% SOL and 40% dUSDC every 60s",
      walletAddress: ownerWallet,
      isLive: false,
      triggers: [{ type: "schedule", targetAsset: "SOL", operator: ">=", value: 60, intervalHours: 0.0167 }],
      actions: [
        {
          type: "rebalance",
          inputToken: "dUSDC",
          outputToken: "SOL",
          amount: 0,
          maxSlippageBps: 50,
          leverage: 1,
          venue: "raydium",
          targetWeights: { SOL: 60, dUSDC: 40 },
          driftThresholdPct: 1,
        },
      ],
      cronStatus: "active",
      intervalSeconds: 60,
      cronStartedAt: new Date(Date.now() - 120_000).toISOString(),
      riskLimits: { maxDailyBudgetUsd: 500, stopLossPercent: 5, takeProfitPercent: 10, reduceOnly: true },
      createdAt: new Date().toISOString(),
    });
    strategiesStore.set(strat.id, strat);

    const log = await runner.tickStrategy(strat.id);
    expect(log.status).toBe("executed");
    expect(log.txResult?.provenance?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(provenanceService.listProofs(ownerWallet).length).toBeGreaterThanOrEqual(1);
  });

  it("executes scheduled spl_transfer payroll and respects kill switch", async () => {
    const recipient = Keypair.generate().publicKey.toBase58();
    const calls: any[] = [];
    const origExecute = mcpTools.executeTool.bind(mcpTools);
    mcpTools.executeTool = async (name: string, args: any, ctx?: string) => {
      if (name === "transfer_token") {
        calls.push(args);
        return {
          tool: "transfer_token",
          category: "tx",
          args,
          result: {
            success: true,
            asset: args.asset,
            amount: args.amountToken,
            destinationAddress: args.destinationAddress,
            txSignature: "5PayrollTestSig111111111111111111111111111111",
            explorerUrl: "https://explorer.solana.com/tx/5PayrollTestSig111111111111111111111111111111?cluster=devnet",
          },
          summary: `TRANSFER ${args.amountToken} ${args.asset}`,
          timestamp: new Date().toISOString(),
        };
      }
      return origExecute(name, args, ctx);
    };

    const strat: Strategy = StrategySchema.parse({
      id: crypto.randomUUID(),
      title: "Weekly USDC Payroll",
      description: "Send 15 dUSDC on schedule",
      walletAddress: ownerWallet,
      isLive: true,
      triggers: [{ type: "schedule", targetAsset: "dUSDC", operator: ">=", value: 60, intervalHours: 0.0167 }],
      actions: [
        {
          type: "spl_transfer",
          inputToken: "dUSDC",
          outputToken: "dUSDC",
          amount: 15,
          maxSlippageBps: 50,
          leverage: 1,
          venue: "spl",
          recipientAddress: recipient,
          tokenMint: "dUSDC",
        },
      ],
      cronStatus: "active",
      intervalSeconds: 60,
      cronStartedAt: new Date(Date.now() - 120_000).toISOString(),
      riskLimits: { maxDailyBudgetUsd: 200, stopLossPercent: 5, takeProfitPercent: 10, reduceOnly: true },
      createdAt: new Date().toISOString(),
    });
    strategiesStore.set(strat.id, strat);

    const log = await runner.tickStrategy(strat.id);
    expect(log.status).toBe("executed");
    expect(calls).toHaveLength(1);
    expect(calls[0].destinationAddress).toBe(recipient);
    expect(calls[0].amountToken).toBe(15);

    await permitService.revokePermit(ownerWallet);
    const halted = await runner.tickStrategy(strat.id);
    expect(halted.status).toBe("paused");
    expect(halted.actionTaken).toBe("paused_by_kill_switch");
  });

  it("executes multi-leg Delta-Neutral strategy entry and unwinds both legs on exit", async () => {
    const stratId = crypto.randomUUID();
    paperEngine.getFundingRate = async () => (strategiesStore.get(stratId)?.positionState === "entered" ? -0.01 : 0.06);
    const strat: Strategy = StrategySchema.parse({
      id: stratId,
      title: "Delta-Neutral SOL Funding Yield",
      description: "Spot SOL + 1x Perp Short",
      walletAddress: ownerWallet,
      isLive: false,
      triggers: [{ type: "funding_rate", targetAsset: "SOL", operator: ">=", value: 0.04, intervalHours: 1 }],
      exitTriggers: [{ type: "funding_rate", targetAsset: "SOL", operator: "<=", value: 0, intervalHours: 1 }],
      actions: [
        { type: "spot_swap", inputToken: "USDC", outputToken: "SOL", amount: 25, maxSlippageBps: 50, leverage: 1, venue: "raydium" },
        { type: "perp_short", inputToken: "USDP", outputToken: "SOL", amount: 25, maxSlippageBps: 50, leverage: 1, venue: "pacifica" },
      ],
      cronStatus: "active",
      positionState: "idle",
      riskLimits: { maxDailyBudgetUsd: 250, stopLossPercent: 5, takeProfitPercent: 15, reduceOnly: true },
      createdAt: new Date().toISOString(),
    });
    strategiesStore.set(strat.id, strat);

    const entryLog = await runner.tickStrategy(strat.id);
    expect(entryLog.status).toBe("executed");
    expect(entryLog.phase).toBe("entry");
    expect(entryLog.txResult?.legs).toHaveLength(2);
    expect(strategiesStore.get(strat.id)?.positionState).toBe("entered");

    const exitLog = await runner.tickStrategy(strat.id);
    expect(exitLog.status).toBe("executed");
    expect(exitLog.phase).toBe("exit");
    expect(exitLog.txResult?.legs).toHaveLength(2);
    expect(strategiesStore.get(strat.id)?.positionState).toBe("idle");
  });

  it("parses 'long btc using 2x leverage buy $10 every 1 mnites from now and max 3' as draft perp_long and runs cronjob", async () => {
    const parser = new StrategyLLMParser("");
    const chatRes = await parser.chat(
      "long btc using 2x leverage buy $10 every 1 mnites from now and max 3",
      [],
      ownerWallet,
      mcpTools,
      undefined,
      { executionMode: "ask" }
    );

    expect(chatRes.hasStrategy).toBe(true);
    const draft = chatRes.strategy!;
    expect(draft.cronStatus).toBe("paused");
    expect(draft.triggers[0].type).toBe("schedule");
    expect(draft.actions[0].type).toBe("perp_long");
    expect(draft.actions[0].outputToken).toBe("BTC");
    expect(draft.actions[0].amount).toBe(10);
    expect(draft.actions[0].leverage).toBe(2);
    expect(draft.intervalSeconds).toBe(60);
    expect(draft.maxExecutions).toBe(3);

    strategiesStore.set(draft.id, draft);
    const started = runner.startStrategyCron(draft.id);
    expect(started?.cronStatus).toBe("active");
    expect(started?.nextRunAt).toBeDefined();

    for (let i = 1; i <= 3; i++) {
      const s = strategiesStore.get(draft.id)!;
      if (i === 1) s.cronStartedAt = new Date(Date.now() - 61_000).toISOString();
      else s.lastExecutedAt = new Date(Date.now() - 61_000).toISOString();
      const tickLog = await runner.tickStrategy(draft.id);
      expect(tickLog.status).toBe("executed");
      expect(strategiesStore.get(draft.id)?.executionCount).toBe(i);
    }
    expect(strategiesStore.get(draft.id)?.cronStatus).toBe("completed");
  });
});
