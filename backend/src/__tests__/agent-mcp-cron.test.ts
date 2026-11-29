import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Keypair } from "@solana/web3.js";
import { AgentWalletService } from "../services/agent-wallet.js";
import { PacificaClient } from "../services/pacifica-client.js";
import { RaydiumClient } from "../services/raydium-client.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { FaucetService } from "../services/faucet.js";
import { PermitService } from "../services/permit-service.js";
import { McpToolService } from "../services/mcp-tools.js";
import { StrategyRunner } from "../services/strategy-runner.js";
import { StrategyLLMParser } from "../services/llm-parser.js";
import { Strategy } from "../schemas/strategy.js";
import app from "../index.js";

function createTempWalletFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "treasol-wallet-test-"));
  return { dir, filePath: path.join(dir, "agent-wallets.json") };
}

describe("AgentWalletService - Embedded Wallet Per User Login", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it("generates a distinct persistent agent wallet per owner wallet and hides secret keys", () => {
    const { dir, filePath } = createTempWalletFile();
    tempDirs.push(dir);
    const owner = Keypair.generate().publicKey.toBase58();

    const service1 = new AgentWalletService(filePath);
    const created = service1.getOrCreateAgentWallet(owner);

    expect(created.isNew).toBe(true);
    expect(created.ownerAddress).toBe(owner);
    expect(created.agentAddress).not.toBe(owner);
    expect((created as any).secretKeyBase58).toBeUndefined();

    // Reload from disk in a fresh instance
    const service2 = new AgentWalletService(filePath);
    const loaded = service2.getOrCreateAgentWallet(owner);
    expect(loaded.isNew).toBe(false);
    expect(loaded.agentAddress).toBe(created.agentAddress);
    expect(service2.getAgentKeypair(owner)?.publicKey.toBase58()).toBe(created.agentAddress);
  });

  it("initializes and funds the embedded Agent Wallet via REST endpoints", async () => {
    const owner = Keypair.generate().publicKey.toBase58();
    const initRes = await app.request("/agent-wallet/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerAddress: owner }),
    });
    expect(initRes.status).toBe(200);
    const initBody = await initRes.json();
    expect(initBody.success).toBe(true);
    expect(initBody.agentAddress).toBeDefined();
    expect(initBody.agentAddress).not.toBe(owner);
    expect(initBody.secretKeyBase58).toBeUndefined();

    const faucetRes = await app.request(`/agent-wallet/${owner}/faucet`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ solAmount: 2, usdcAmount: 500 }),
    });
    expect(faucetRes.status).toBe(200);
    const faucetBody = await faucetRes.json();
    expect(faucetBody.success).toBe(true);
    expect(faucetBody.agentAddress).toBe(initBody.agentAddress);
    expect(faucetBody.usdcBalance).toBe(500);

    // Multi-wallet: create Wallet 2 (W2) and switch back to Wallet 1 (W1)
    const createRes = await app.request(`/agent-wallet/${owner}/create`, { method: "POST" });
    expect(createRes.status).toBe(200);
    const createBody = await createRes.json();
    expect(createBody.wallet.shortTag).toBe("W2");
    expect(createBody.wallet.label).toBe("Wallet 2");
    expect(createBody.wallet.isActive).toBe(true);

    const listRes = await app.request(`/agent-wallet/${owner}/list`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.wallets.length).toBe(2);

    const selectRes = await app.request(`/agent-wallet/${owner}/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentAddress: initBody.agentAddress }),
    });
    expect(selectRes.status).toBe(200);
    const selectBody = await selectRes.json();
    expect(selectBody.shortTag).toBe("W1");
    expect(selectBody.isActive).toBe(true);
  });
});

describe("MCP Tools, Chat Tool-Calling & Execution (Buy/Long/Sell)", () => {
  let tempDir: string;
  let agentWalletService: AgentWalletService;
  let pacificaClient: PacificaClient;
  let raydiumClient: RaydiumClient;
  let paperEngine: PaperTradingEngine;
  let faucetService: FaucetService;
  let permitService: PermitService;
  let strategiesStore: Map<string, Strategy>;
  let mcpTools: McpToolService;
  let strategyRunner: StrategyRunner;
  const ownerWallet = Keypair.generate().publicKey.toBase58();

  beforeEach(() => {
    const tmp = createTempWalletFile();
    tempDir = tmp.dir;
    agentWalletService = new AgentWalletService(tmp.filePath);
    pacificaClient = new PacificaClient();
    vi.spyOn(pacificaClient, "getPrices").mockResolvedValue([
      {
        symbol: "SOL",
        mark: "190.00",
        mid: "190.05",
        oracle: "189.95",
        funding: "-0.0006",
        next_funding: "-0.0005",
        open_interest: "1200000",
        volume_24h: "5000000",
        yesterday_price: "182.00",
        timestamp: Date.now(),
      },
      {
        symbol: "BTC",
        mark: "95000.00",
        mid: "95010.00",
        oracle: "94990.00",
        funding: "0.0002",
        next_funding: "0.0002",
        open_interest: "9000000",
        volume_24h: "25000000",
        yesterday_price: "94000.00",
        timestamp: Date.now(),
      },
    ]);
    vi.spyOn(pacificaClient, "getPrice").mockImplementation(async (sym: string) => {
      const prices = await pacificaClient.getPrices();
      return prices.find((p) => p.symbol === sym.toUpperCase());
    });

    raydiumClient = new RaydiumClient("https://api.devnet.solana.com", pacificaClient);
    vi.spyOn(raydiumClient, "getRaydiumQuote").mockRejectedValue(new Error("Offline test uses Pacifica oracle fallback"));

    paperEngine = new PaperTradingEngine(pacificaClient);
    faucetService = new FaucetService();
    permitService = new PermitService();
    strategiesStore = new Map();
    mcpTools = new McpToolService({
      agentWalletService,
      pacificaClient,
      raydiumClient,
      paperEngine,
      faucetService,
      permitService,
      strategiesStore,
    });
    strategyRunner = new StrategyRunner({
      strategiesStore,
      mcpTools,
      paperEngine,
      permitService,
    });
  });

  afterEach(() => {
    strategyRunner.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("executes chat market query, spot buy, perp long, and close via MCP tools using Agent Wallet", async () => {
    const parser = new StrategyLLMParser(""); // Force deterministic MCP router
    const agentSummary = agentWalletService.getOrCreateAgentWallet(ownerWallet);
    await faucetService.requestFaucet(agentSummary.agentAddress, 2, 1000);

    // 1. Read MCP telemetry
    const mktRes = await parser.chat("cek harga dan funding rate SOL sekarang", [], ownerWallet, mcpTools);
    expect(mktRes.toolCalls?.length).toBe(1);
    expect(mktRes.toolCalls?.[0].tool).toBe("get_market_telemetry");
    expect(mktRes.reply).toContain("SOL");

    // 2. Direct Spot Buy via chat
    const buyRes = await parser.chat("beli 100 USDC SOL sekarang", [], ownerWallet, mcpTools);
    expect(buyRes.toolCalls?.[0].tool).toBe("execute_spot_trade");
    expect(buyRes.toolCalls?.[0].result.side).toBe("buy");
    expect(buyRes.toolCalls?.[0].result.updatedBalance.usdcBalance).toBe(900);

    // 3. Direct Perp Long via chat
    const longRes = await parser.chat("long SOL 2x 50 USDC sekarang", [], ownerWallet, mcpTools);
    expect(longRes.toolCalls?.[0].tool).toBe("execute_perp_order");
    expect(longRes.toolCalls?.[0].result.side).toBe("long");
    expect(longRes.toolCalls?.[0].result.leverage).toBe(2);
    expect(longRes.toolCalls?.[0].result.updatedBalance.usdcBalance).toBe(850);
    expect(mcpTools.getPositionsForOwner(ownerWallet).length).toBe(2);

    // 4. Close Perp Position via chat
    const closeRes = await parser.chat("close posisi SOL sekarang", [], ownerWallet, mcpTools);
    expect(closeRes.toolCalls?.[0].tool).toBe("execute_perp_order");
    expect(closeRes.toolCalls?.[0].result.side).toBe("close");
    expect(mcpTools.getPositionsForOwner(ownerWallet).filter((p) => p.venue === "pacifica").length).toBe(0);
  });

  it("supports Gemini native function-calling roundtrip to execute MCP transaction", async () => {
    const parser = new StrategyLLMParser("fake-gemini-key");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "execute_perp_order",
                        args: { ownerAddress: ownerWallet, side: "long", asset: "SOL", amountUsd: 50, leverage: 2 },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "Order LONG SOL 2x $50 telah dieksekusi melalui Agent Wallet." }],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const res = await parser.chat("tolong long SOL 2x 50 USDC", [], ownerWallet, mcpTools);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.toolCalls?.length).toBe(1);
    expect(res.toolCalls?.[0].tool).toBe("execute_perp_order");
    expect(res.reply).toContain("Agent Wallet");
  });

  it("runs StrategyRunner cronjob lifecycle: entry on low funding rate, hold, then exit on high funding rate", async () => {
    const fundingSpy = vi.spyOn(paperEngine, "getFundingRate");
    const created = await mcpTools.executeTool(
      "create_automated_strategy",
      {
        ownerAddress: ownerWallet,
        title: "SOL Funding Arbitrage Cron",
        targetAsset: "SOL",
        entryTriggerType: "funding_rate",
        entryOperator: "<=",
        entryValue: -0.05,
        entryActionType: "perp_long",
        amountUsd: 100,
        leverage: 2,
        exitTriggerType: "funding_rate",
        exitOperator: ">=",
        exitValue: 0.02,
        activateCron: true,
      },
      ownerWallet
    );

    const stratId = created.result.strategy.id;
    expect(created.result.strategy.cronStatus).toBe("active");
    expect(created.result.strategy.exitTriggers?.length).toBe(1);

    // Tick 1: Funding rate hits -0.08% <= -0.05% -> enters LONG
    fundingSpy.mockResolvedValueOnce(-0.08);
    const tick1 = await strategyRunner.tickStrategy(stratId);
    expect(tick1.triggered).toBe(true);
    expect(tick1.phase).toBe("entry");
    expect(strategiesStore.get(stratId)?.positionState).toBe("entered");
    expect(mcpTools.getPositionsForOwner(ownerWallet).length).toBe(1);

    // Tick 2: Funding rate 0.00% -> waits for exit >= 0.02%
    fundingSpy.mockResolvedValueOnce(0.0);
    const tick2 = await strategyRunner.tickStrategy(stratId);
    expect(tick2.triggered).toBe(false);
    expect(tick2.phase).toBe("exit");
    expect(strategiesStore.get(stratId)?.positionState).toBe("entered");

    // Tick 3: Funding rate hits +0.03% >= 0.02% -> exits/closes position
    fundingSpy.mockResolvedValueOnce(0.03);
    const tick3 = await strategyRunner.tickStrategy(stratId);
    expect(tick3.triggered).toBe(true);
    expect(tick3.phase).toBe("exit");
    expect(strategiesStore.get(stratId)?.positionState).toBe("idle");
    expect(strategiesStore.get(stratId)?.executionCount).toBe(2);
    expect(mcpTools.getPositionsForOwner(ownerWallet).length).toBe(0);
  });

  it("exposes /chat, /mcp/tools, and /cron/status REST endpoints cleanly", async () => {
    const toolsRes = await app.request("/mcp/tools");
    expect(toolsRes.status).toBe(200);
    const toolsBody = await toolsRes.json();
    expect(toolsBody.tools.some((t: any) => t.name === "execute_perp_order")).toBe(true);

    const chatRes = await app.request("/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "beli SOL 50 USDC ketika funding rate <= -0.05% dan sell ketika funding rate >= 0.02%",
        walletAddress: ownerWallet,
        model: "deterministic-mcp",
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatBody = await chatRes.json();
    expect(chatBody.success).toBe(true);
    expect(chatBody.hasStrategy).toBe(true);
    expect(chatBody.strategy.exitTriggers?.length).toBe(1);

    // Draft strategy from chat is not persisted until confirmed
    const beforeConfirmRes = await app.request(`/strategy/${chatBody.strategy.id}`);
    expect(beforeConfirmRes.status).toBe(404);

    // Confirming persists and activates cronjob
    const confirmRes = await app.request("/strategy/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: chatBody.strategy, activateCron: true }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmBody = await confirmRes.json();
    expect(confirmBody.success).toBe(true);
    expect(confirmBody.strategy.cronStatus).toBe("active");

    const cronRes = await app.request("/cron/status");
    expect(cronRes.status).toBe(200);
    const cronBody = await cronRes.json();
    expect(cronBody.activeCount).toBeGreaterThanOrEqual(1);

    const mcpCallRes = await app.request("/mcp/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "execute_spot_trade",
        walletAddress: ownerWallet,
        arguments: {
          ownerAddress: ownerWallet,
          side: "buy",
          asset: "SOL",
          inputToken: "USDC",
          outputToken: "SOL",
          amountUsd: 10,
          executeLive: false,
        },
      }),
    });
    expect(mcpCallRes.status).toBe(200);
    const mcpCallBody = await mcpCallRes.json();
    expect(mcpCallBody.success).toBe(true);
    expect(typeof mcpCallBody.reply).toBe("string");
    expect(mcpCallBody.reply).toContain("executed via");
    expect(mcpCallBody.reply).toContain("SOL");

    // Mint Testnet USDP via MCP tool and swap-to-USDP guidance
    const mintSpy = vi.spyOn(pacificaClient, "mintAndDepositTestUsdp").mockResolvedValue({
      txSignature: "5MockMintUsdpSig1111111111111111111111111111111",
      amount: 500,
      explorerUrl: "https://explorer.solana.com/tx/5MockMintUsdpSig1111111111111111111111111111111?cluster=devnet",
    });
    vi.spyOn(pacificaClient, "getAccountInfo").mockResolvedValue({
      balance: "500",
      account_equity: "500",
      available_to_spend: "500",
      available_to_withdraw: "500",
      total_margin_used: "0",
      positions_count: 0,
      orders_count: 0,
    });

    const parser = new StrategyLLMParser("");
    const swapToUsdpRes = await parser.chat("swap 1 SOL ke USDP", [], ownerWallet, mcpTools, undefined, {
      executionMode: "auto",
    });
    expect(swapToUsdpRes.reply).toMatch(/testnet/i);
    expect(swapToUsdpRes.reply).toMatch(/mint/i);
    expect(swapToUsdpRes.pendingActions?.[0]?.tool).toBe("mint_testnet_usdp");

    await expect(
      mcpTools.executeTool(
        "execute_spot_trade",
        { ownerAddress: ownerWallet, inputToken: "SOL", outputToken: "USDP", amountToken: 1 },
        ownerWallet
      )
    ).rejects.toThrow(/mint_testnet_usdp/i);

    const mintRes = await mcpTools.executeTool(
      "mint_testnet_usdp",
      { ownerAddress: ownerWallet, amountUsdp: 500 },
      ownerWallet
    );
    expect(mintSpy).toHaveBeenCalledTimes(1);
    expect(mintRes.result.amount).toBe(500);
    expect(mcpTools.formatExecutionReply(mintRes)).toContain("Minted & deposited **+500 Testnet USDP**");
  });

  it("routes dRAY spot buy through RaydiumClient / Raydium Devnet and returns Explorer URL", async () => {
    const devnetRay = new RaydiumClient("https://api.devnet.solana.com", pacificaClient);
    const executeSpotSpy = vi.spyOn(devnetRay, "executeSpotTrade").mockResolvedValue({
      success: true,
      mode: "live",
      side: "buy",
      asset: "dRAY",
      inputToken: "USDC",
      outputToken: "dRAY",
      inputAmount: 25,
      outputAmount: 10,
      fillPriceUsd: 2.5,
      amountUsd: 25,
      slippageBps: 50,
      priceImpactPct: 0.08,
      txSignature: "5MockRaydiumDevnetTxSignature11111111111111111111",
      explorerUrl: "https://explorer.solana.com/tx/5MockRaydiumDevnetTxSignature11111111111111111111?cluster=devnet",
      agentAddress: ownerWallet,
      quoteSource: "raydium_devnet",
    });
    const mockWalletTransfer = {
      getSplBalances: vi.fn().mockResolvedValue({ dUSDC: 100, usdc: 475, dRAY: 10 }),
    } as any;

    const devnetMcp = new McpToolService({
      agentWalletService,
      pacificaClient,
      raydiumClient: devnetRay,
      paperEngine,
      faucetService,
      permitService,
      walletTransfer: mockWalletTransfer,
      strategiesStore,
    });

    const parser = new StrategyLLMParser("");
    const chatRes = await parser.chat("beli 25 USDC dRAY sekarang", [], ownerWallet, devnetMcp);

    expect(executeSpotSpy).toHaveBeenCalledTimes(1);
    expect(chatRes.toolCalls?.[0].result.mode).toBe("live");
    expect(chatRes.toolCalls?.[0].result.outputToken).toBe("dRAY");
    expect(chatRes.toolCalls?.[0].result.explorerUrl).toContain("cluster=devnet");
    expect(chatRes.reply).toContain("dRAY");
    expect(chatRes.reply).toContain("explorer.solana.com");
  });

  it("parses and executes one-shot 2-minute scheduled BTC buy: 'beli 1 dollar btc tiap 2 menit sekali tetapi hanya sekali saja'", async () => {
    const parser = new StrategyLLMParser("");
    const chatRes = await parser.chat(
      "beli 1 dollar btc tiap 2 menit sekali tetapi hanya sekali saja",
      [],
      ownerWallet,
      mcpTools
    );

    expect(chatRes.hasStrategy).toBe(true);
    const draft = chatRes.strategy!;
    expect(draft.triggers[0].type).toBe("schedule");
    expect(draft.triggers[0].targetAsset).toBe("BTC");
    expect(draft.actions[0].type).toBe("spot_swap");
    expect(draft.actions[0].amount).toBe(1);
    expect(draft.intervalSeconds).toBe(120);
    expect(draft.maxExecutions).toBe(1);

    // Simulate confirm & activate cronjob
    draft.cronStartedAt = new Date().toISOString();
    strategiesStore.set(draft.id, draft);
    strategyRunner.startStrategyCron(draft.id);

    // Tick 1 immediately (< 2 minutes elapsed): should wait
    const tickEarly = await strategyRunner.tickStrategy(draft.id);
    expect(tickEarly.triggered).toBe(false);
    expect(tickEarly.actionTaken).toBe("waiting_for_schedule");
    expect(strategiesStore.get(draft.id)?.executionCount).toBe(0);

    // Advance clock simulation past 2 minutes (121s ago)
    draft.cronStartedAt = new Date(Date.now() - 121_000).toISOString();
    const tickDue = await strategyRunner.tickStrategy(draft.id);
    expect(tickDue.triggered).toBe(true);
    expect(strategiesStore.get(draft.id)?.executionCount).toBe(1);
    expect(strategiesStore.get(draft.id)?.cronStatus).toBe("completed");

    // Tick 3 after completion: must not execute again
    const tickAfterDone = await strategyRunner.tickStrategy(draft.id);
    expect(tickAfterDone.triggered).toBe(false);
    expect(tickAfterDone.actionTaken).toBe("completed_max_executions");
    expect(strategiesStore.get(draft.id)?.executionCount).toBe(1);
  });

  it("supports 'swap 5 dollar dari sol ke dusdc' and 'swap sol ke dray 2 sol saja'", async () => {
    const devnetRay = new RaydiumClient("https://api.devnet.solana.com", pacificaClient);
    const executeSpotSpy = vi
      .spyOn(devnetRay, "executeSpotTrade")
      .mockResolvedValueOnce({
        success: true,
        mode: "live",
        side: "sell",
        asset: "SOL",
        inputToken: "SOL",
        outputToken: "dUSDC",
        inputAmount: 0.025,
        outputAmount: 5,
        fillPriceUsd: 200,
        amountUsd: 5,
        slippageBps: 50,
        priceImpactPct: 0.1,
        txSignature: "5MockSolToDUsdcSig11111111111111111111111",
        explorerUrl: "https://explorer.solana.com/tx/5MockSolToDUsdcSig11111111111111111111111?cluster=devnet",
        agentAddress: ownerWallet,
        quoteSource: "raydium_devnet",
      })
      .mockResolvedValueOnce({
        success: true,
        mode: "live",
        side: "buy",
        asset: "dRAY",
        inputToken: "SOL",
        outputToken: "dRAY",
        inputAmount: 2,
        outputAmount: 152,
        fillPriceUsd: 2.5,
        amountUsd: 380,
        slippageBps: 50,
        priceImpactPct: 0.12,
        txSignature: "5MockSolToDRaySig222222222222222222222222",
        explorerUrl: "https://explorer.solana.com/tx/5MockSolToDRaySig222222222222222222222222?cluster=devnet",
        agentAddress: ownerWallet,
        quoteSource: "raydium_devnet",
      });

    const mockWalletTransfer = {
      getSplBalances: vi.fn().mockResolvedValue({ dUSDC: 5, usdc: 0, dRAY: 152 }),
    } as any;

    const devnetMcp = new McpToolService({
      agentWalletService,
      pacificaClient,
      raydiumClient: devnetRay,
      paperEngine,
      faucetService,
      permitService,
      walletTransfer: mockWalletTransfer,
      strategiesStore,
    });

    const parser = new StrategyLLMParser("");

    const swapUsdcRes = await parser.chat("swap 5 dollar dari sol ke dusdc", [], ownerWallet, devnetMcp);
    expect(executeSpotSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        inputToken: "SOL",
        outputToken: "dUSDC",
        amountUsd: 5,
      })
    );
    expect(swapUsdcRes.toolCalls?.[0].result.inputToken).toBe("SOL");
    expect(swapUsdcRes.toolCalls?.[0].result.outputToken).toBe("dUSDC");
    expect(swapUsdcRes.reply).toContain("5 dUSDC");

    const swapRayRes = await parser.chat("swap sol ke dray 2 sol saja", [], ownerWallet, devnetMcp);
    expect(executeSpotSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        inputToken: "SOL",
        outputToken: "dRAY",
        amountToken: 2,
      })
    );
    expect(swapRayRes.toolCalls?.[0].result.inputToken).toBe("SOL");
    expect(swapRayRes.toolCalls?.[0].result.outputToken).toBe("dRAY");
    expect(swapRayRes.reply).toContain("2 SOL -> 152 dRAY");

    // Multi-call in a single chat message
    const multiRes = await parser.chat("cek harga SOL lalu cek saldo wallet", [], ownerWallet, devnetMcp);
    expect(multiRes.toolCalls?.length).toBe(2);
    expect(multiRes.toolCalls?.map((t) => t.tool)).toEqual(["get_market_telemetry", "get_agent_wallet_info"]);

    // Swap all dRAY -> native Devnet SOL via swapAll
    executeSpotSpy.mockResolvedValueOnce({
      success: true,
      mode: "live",
      side: "sell",
      asset: "SOL",
      inputToken: "dRAY",
      outputToken: "SOL",
      inputAmount: 152,
      outputAmount: 2,
      fillPriceUsd: 190,
      amountUsd: 380,
      slippageBps: 50,
      priceImpactPct: 0.1,
      txSignature: "5MockDRayToSolSig333333333333333333333333",
      explorerUrl: "https://explorer.solana.com/tx/5MockDRayToSolSig333333333333333333333333?cluster=devnet",
      agentAddress: ownerWallet,
      quoteSource: "raydium_devnet",
    });
    const unwrapRes = await devnetMcp.executeTool(
      "execute_spot_trade",
      { ownerAddress: ownerWallet, side: "sell", asset: "SOL", inputToken: "dRAY", outputToken: "SOL", swapAll: true },
      ownerWallet
    );
    expect(executeSpotSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        inputToken: "dRAY",
        outputToken: "SOL",
        swapAll: true,
      })
    );
    expect(unwrapRes.result.outputToken).toBe("SOL");
  });

  it("logs detailed failure reason when cron strategy execution fails due to insufficient balance", async () => {
    const emptyWalletOwner = Keypair.generate().publicKey.toBase58();
    const failRay = new RaydiumClient("https://api.devnet.solana.com", pacificaClient);
    vi.spyOn(failRay, "executeSpotTrade").mockRejectedValue(
      new Error("Insufficient Devnet SOL balance: 0.0000 SOL available, need 0.0054 SOL")
    );
    const failMcp = new McpToolService({
      agentWalletService,
      pacificaClient,
      raydiumClient: failRay,
      paperEngine,
      faucetService,
      permitService,
      strategiesStore,
    });
    const failRunner = new StrategyRunner({
      strategiesStore,
      mcpTools: failMcp,
      paperEngine,
      permitService,
    });

    const parser = new StrategyLLMParser("");
    const chatRes = await parser.chat(
      "beli 1 dollar btc tiap 1 menit sekali tetapi hanya sekali saja",
      [],
      emptyWalletOwner,
      failMcp
    );
    const draft = chatRes.strategy!;
    draft.cronStartedAt = new Date(Date.now() - 65_000).toISOString();
    draft.cronStatus = "active";
    strategiesStore.set(draft.id, draft);

    const tickFail = await failRunner.tickStrategy(draft.id);
    expect(tickFail.status).toBe("failed");
    expect(tickFail.triggered).toBe(true);
    expect(tickFail.error).toContain("Insufficient Devnet SOL balance");
    expect(strategiesStore.get(draft.id)?.cronStatus).toBe("failed");
    expect(strategiesStore.get(draft.id)?.lastError).toContain("Insufficient Devnet SOL balance");
    expect(failRunner.getLogsForStrategy(draft.id)[0].status).toBe("failed");
  });

  it("parses Indonesian scheduled swap with 'tolong' and 'dalam 2x tiap dengan gap 2 menit' as SPOT_SWAP schedule (not PERP_LONG)", async () => {
    const parser = new StrategyLLMParser("");
    const chatRes = await parser.chat(
      "tolong swap BTC dalam 2x tiap dengan gap 2 menit dari jam sekarang",
      [],
      ownerWallet,
      mcpTools
    );

    expect(chatRes.hasStrategy).toBe(true);
    const strat = chatRes.strategy!;
    expect(strat.triggers[0].type).toBe("schedule");
    expect(strat.triggers[0].targetAsset).toBe("BTC");
    expect(strat.intervalSeconds).toBe(120);
    expect(strat.maxExecutions).toBe(2);
    expect(strat.actions[0].type).toBe("spot_swap");
    expect(strat.actions[0].venue).toBe("raydium");
    expect(chatRes.reply).not.toContain("PERP_LONG");
  });
});
