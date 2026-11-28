import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  WalletTransferService,
  DEVNET_SPL_MINTS,
  SOL_TRANSFER_FEE_BUFFER_LAMPORTS,
} from "../services/wallet-transfer.js";
import { AgentWalletService } from "../services/agent-wallet.js";
import { PacificaClient } from "../services/pacifica-client.js";
import { RaydiumClient } from "../services/raydium-client.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { FaucetService } from "../services/faucet.js";
import { PermitService } from "../services/permit-service.js";
import { McpToolService } from "../services/mcp-tools.js";
import { StrategyLLMParser } from "../services/llm-parser.js";
import { Strategy } from "../schemas/strategy.js";

vi.mock("@solana/web3.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/web3.js")>();
  return {
    ...actual,
    sendAndConfirmTransaction: vi.fn().mockResolvedValue(
      "5MockTransferSig111111111111111111111111111111111"
    ),
  };
});

vi.mock("@solana/spl-token", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/spl-token")>();
  return {
    ...actual,
    getAccount: vi.fn(),
  };
});

describe("transferAsset, transfer_token MCP tool & mandatory approval gating", () => {
  const tempDirs: string[] = [];
  const mockSendAndConfirm = vi.mocked(sendAndConfirmTransaction);
  const mockGetAccount = vi.mocked(getAccount);

  function setupTransferService(opts?: { balanceLamports?: number }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "treasol-transfer-test-"));
    tempDirs.push(dir);

    const getBalance = vi.fn().mockResolvedValue(opts?.balanceLamports ?? 2 * LAMPORTS_PER_SOL);
    const mockConnection = {
      getBalance,
      getAccountInfo: vi.fn().mockResolvedValue({ data: Buffer.alloc(82) }),
    } as any;

    const walletTransfer = new WalletTransferService({
      connection: mockConnection,
    });

    return {
      dir,
      walletTransfer,
      mockConnection,
      getBalance,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendAndConfirm.mockResolvedValue(
      "5MockTransferSig111111111111111111111111111111111"
    );
  });

  afterEach(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it("rejects invalid base58 destination addresses, self-transfers, non-positive amounts, and unsupported assets", async () => {
    const { walletTransfer } = setupTransferService();
    const fromKeypair = Keypair.generate();

    await expect(
      walletTransfer.transferAsset({
        fromKeypair,
        destinationAddress: "not-a-valid-pubkey",
        asset: "SOL",
        amountToken: 0.5,
      })
    ).rejects.toThrow(/Invalid destination Solana address/i);

    await expect(
      walletTransfer.transferAsset({
        fromKeypair,
        destinationAddress: "",
        asset: "SOL",
        amountToken: 0.5,
      })
    ).rejects.toThrow(/Invalid destination Solana address/i);

    await expect(
      walletTransfer.transferAsset({
        fromKeypair,
        destinationAddress: fromKeypair.publicKey.toBase58(),
        asset: "SOL",
        amountToken: 0.5,
      })
    ).rejects.toThrow(/self-transfer/i);

    const recipient = Keypair.generate().publicKey.toBase58();
    await expect(
      walletTransfer.transferAsset({
        fromKeypair,
        destinationAddress: recipient,
        asset: "SOL",
        amountToken: 0,
      })
    ).rejects.toThrow(/positive number/i);

    await expect(
      walletTransfer.transferAsset({
        fromKeypair,
        destinationAddress: recipient,
        asset: "FAKE_TOKEN",
        amountToken: 1,
      })
    ).rejects.toThrow(/Unsupported asset for transfer/i);
  });

  it("rejects insufficient SOL balance and computes sendAll fee buffer accurately", async () => {
    const fromKeypair = Keypair.generate();
    const recipient = Keypair.generate().publicKey;

    // 1. Insufficient balance for explicit amount + fee buffer
    const { walletTransfer: lowTransfer } = setupTransferService({
      balanceLamports: Math.round(0.5 * LAMPORTS_PER_SOL),
    });
    await expect(
      lowTransfer.transferAsset({
        fromKeypair,
        destinationAddress: recipient.toBase58(),
        asset: "SOL",
        amountToken: 0.5,
      })
    ).rejects.toThrow(/Insufficient Devnet SOL balance/i);

    // 2. sendAll rejects when balance <= fee buffer
    const { walletTransfer: dustTransfer } = setupTransferService({
      balanceLamports: SOL_TRANSFER_FEE_BUFFER_LAMPORTS,
    });
    await expect(
      dustTransfer.transferAsset({
        fromKeypair,
        destinationAddress: recipient.toBase58(),
        asset: "SOL",
        sendAll: true,
      })
    ).rejects.toThrow(/Insufficient Devnet SOL balance/i);

    // 3. sendAll subtracts SOL_TRANSFER_FEE_BUFFER_LAMPORTS cleanly
    const initialLamports = 1_500_000_000; // 1.5 SOL
    const { walletTransfer: okTransfer } = setupTransferService({ balanceLamports: initialLamports });
    const res = await okTransfer.transferAsset({
      fromKeypair,
      destinationAddress: recipient.toBase58(),
      asset: "SOL",
      sendAll: true,
    });

    const expectedLamports = initialLamports - SOL_TRANSFER_FEE_BUFFER_LAMPORTS;
    expect(res.success).toBe(true);
    expect(res.asset).toBe("SOL");
    expect(res.mint).toBeUndefined();
    expect(res.amount).toBeCloseTo(expectedLamports / LAMPORTS_PER_SOL, 9);
    expect(res.destinationAddress).toBe(recipient.toBase58());
    expect(res.agentAddress).toBe(fromKeypair.publicKey.toBase58());
    expect(res.explorerUrl).toContain("cluster=devnet");

    expect(mockSendAndConfirm).toHaveBeenCalledTimes(1);
    const sentTx = mockSendAndConfirm.mock.calls[0][1] as Transaction;
    expect(sentTx.feePayer?.toBase58()).toBe(fromKeypair.publicKey.toBase58());
    expect(sentTx.instructions).toHaveLength(1);
    expect(sentTx.instructions[0].programId.equals(SystemProgram.programId)).toBe(true);
    const decoded = SystemInstruction.decodeTransfer(sentTx.instructions[0]);
    expect(decoded.fromPubkey.toBase58()).toBe(fromKeypair.publicKey.toBase58());
    expect(decoded.toPubkey.toBase58()).toBe(recipient.toBase58());
    expect(Number(decoded.lamports)).toBe(expectedLamports);
  });

  it("validates and constructs SPL token transfers (USDC/dUSDC/dRAY) including sendAll, getSplBalances, and SOL fee check", async () => {
    const fromKeypair = Keypair.generate();
    const recipient = Keypair.generate().publicKey;
    const { walletTransfer, getBalance } = setupTransferService({
      balanceLamports: 100_000_000, // 0.1 SOL for fees
    });

    // getSplBalances reads dUSDC, USDC, dRAY, USDP
    mockGetAccount
      .mockResolvedValueOnce({ amount: 12_500_000n } as any) // 12.5 dUSDC
      .mockResolvedValueOnce({ amount: 30_000_000n } as any) // 30 USDC
      .mockResolvedValueOnce({ amount: 5_250_000n } as any) // 5.25 dRAY
      .mockResolvedValueOnce({ amount: 25_000_000n } as any); // 25 USDP
    const splBals = await walletTransfer.getSplBalances(fromKeypair.publicKey.toBase58());
    expect(splBals).toEqual({ dUSDC: 12.5, usdc: 30, dRAY: 5.25, usdp: 25 });

    // Insufficient SPL balance
    mockGetAccount.mockResolvedValueOnce({ amount: 5_000_000n } as any); // 5 dUSDC
    await expect(
      walletTransfer.transferAsset({
        fromKeypair,
        destinationAddress: recipient.toBase58(),
        asset: "dUSDC",
        amountToken: 10,
      })
    ).rejects.toThrow(/Insufficient dUSDC balance/i);

    // Insufficient SOL fee for SPL transfer
    mockGetAccount.mockResolvedValueOnce({ amount: 50_000_000n } as any); // 50 dUSDC
    getBalance.mockResolvedValueOnce(5_000); // below 10,000 buffer
    await expect(
      walletTransfer.transferAsset({
        fromKeypair,
        destinationAddress: recipient.toBase58(),
        asset: "dUSDC",
        amountToken: 10,
      })
    ).rejects.toThrow(/Insufficient SOL balance for transaction fee/i);

    // Valid SPL sendAll transfer (dUSDC)
    mockGetAccount.mockResolvedValueOnce({ amount: 25_500_000n } as any); // 25.5 dUSDC
    getBalance.mockResolvedValueOnce(100_000_000);
    const splRes = await walletTransfer.transferAsset({
      fromKeypair,
      destinationAddress: recipient.toBase58(),
      asset: "dUSDC",
      sendAll: true,
    });

    expect(splRes.success).toBe(true);
    expect(splRes.asset).toBe("dUSDC");
    expect(splRes.mint).toBe(DEVNET_SPL_MINTS.dUSDC.mint);
    expect(splRes.amount).toBe(25.5);
    expect(splRes.destinationAddress).toBe(recipient.toBase58());

    const sentTx = mockSendAndConfirm.mock.calls[0][1] as Transaction;
    expect(sentTx.instructions).toHaveLength(2);
    expect(sentTx.instructions[0].programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
    expect(sentTx.instructions[1].programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    const mintPubkey = new PublicKey(DEVNET_SPL_MINTS.dUSDC.mint);
    const expectedFromAta = getAssociatedTokenAddressSync(mintPubkey, fromKeypair.publicKey);
    const expectedToAta = getAssociatedTokenAddressSync(mintPubkey, recipient);
    expect(sentTx.instructions[1].keys[0].pubkey.toBase58()).toBe(expectedFromAta.toBase58());
    expect(sentTx.instructions[1].keys[1].pubkey.toBase58()).toBe(expectedToAta.toBase58());

    // Valid dRAY explicit transfer
    mockGetAccount.mockResolvedValueOnce({ amount: 10_000_000n } as any); // 10 dRAY
    getBalance.mockResolvedValueOnce(100_000_000);
    const rayRes = await walletTransfer.transferAsset({
      fromKeypair,
      destinationAddress: recipient.toBase58(),
      asset: "dRAY",
      amountToken: 4,
    });
    expect(rayRes.success).toBe(true);
    expect(rayRes.asset).toBe("dRAY");
    expect(rayRes.mint).toBe(DEVNET_SPL_MINTS.dRAY.mint);
    expect(rayRes.amount).toBe(4);
  });

  it("executes transfer_token MCP tool for explicit base58 destination and MAIN_WALLET alias", async () => {
    const { dir, walletTransfer } = setupTransferService({ balanceLamports: 2 * LAMPORTS_PER_SOL });
    const ownerWallet = Keypair.generate().publicKey.toBase58();
    const externalRecipient = Keypair.generate().publicKey.toBase58();
    const agentWalletService = new AgentWalletService(path.join(dir, "wallets.json"));
    const pacificaClient = new PacificaClient();
    const raydiumClient = new RaydiumClient("https://api.devnet.solana.com", pacificaClient);
    const paperEngine = new PaperTradingEngine(pacificaClient);
    const faucetService = new FaucetService();
    const permitService = new PermitService();
    const strategiesStore = new Map<string, Strategy>();

    const mcpTools = new McpToolService({
      agentWalletService,
      pacificaClient,
      raydiumClient,
      paperEngine,
      faucetService,
      permitService,
      walletTransfer,
      strategiesStore,
    });

    const def = mcpTools.getToolDefinitions().find((t) => t.name === "transfer_token");
    expect(def).toBeDefined();
    expect(def?.category).toBe("tx");

    // 1. Explicit external recipient
    const extCall = await mcpTools.executeTool(
      "transfer_token",
      {
        ownerAddress: ownerWallet,
        destinationAddress: externalRecipient,
        asset: "SOL",
        amountToken: 0.25,
      },
      ownerWallet
    );
    expect(extCall.tool).toBe("transfer_token");
    expect(extCall.result.destinationAddress).toBe(externalRecipient);
    expect(extCall.result.amount).toBe(0.25);

    // 2. MAIN_WALLET alias resolves safely to ownerWallet
    mockGetAccount.mockResolvedValueOnce({ amount: 10_000_000n } as any);
    const mainCall = await mcpTools.executeTool(
      "transfer_token",
      {
        ownerAddress: ownerWallet,
        destinationAddress: "MAIN_WALLET",
        asset: "USDC",
        amountToken: 10,
      },
      ownerWallet
    );
    expect(mainCall.result.destinationAddress).toBe(ownerWallet);
    expect(mainCall.result.asset).toBe("USDC");
    expect(mainCall.result.amount).toBe(10);

    // 3. Invalid destination string does NOT fall back to ownerWallet
    await expect(
      mcpTools.executeTool(
        "transfer_token",
        {
          ownerAddress: ownerWallet,
          destinationAddress: "invalid-address-xyz",
          asset: "SOL",
          amountToken: 0.1,
        },
        ownerWallet
      )
    ).rejects.toThrow(/Invalid destination Solana address/i);
  });

  it("routes outbound transfer/withdraw prompts to transfer_token as PendingTradeAction even in auto mode", async () => {
    const { dir, walletTransfer } = setupTransferService({ balanceLamports: 2 * LAMPORTS_PER_SOL });
    const ownerWallet = Keypair.generate().publicKey.toBase58();
    const recipient = Keypair.generate().publicKey.toBase58();
    const agentWalletService = new AgentWalletService(path.join(dir, "wallets.json"));
    const pacificaClient = new PacificaClient();
    const raydiumClient = new RaydiumClient(
      "https://api.devnet.solana.com",
      pacificaClient
    );
    const swapSpy = vi.spyOn(raydiumClient, "executeSpotTrade").mockResolvedValue({
      success: true,
      mode: "live",
      side: "sell",
      asset: "SOL",
      inputToken: "SOL",
      outputToken: "dUSDC",
      inputAmount: 2,
      outputAmount: 380,
      fillPriceUsd: 190,
      amountUsd: 380,
      slippageBps: 50,
      priceImpactPct: 0.1,
      txSignature: "5MockSwapSig11111111111111111111111111111111",
      explorerUrl: "https://explorer.solana.com/tx/5MockSwapSig11111111111111111111111111111111?cluster=devnet",
      agentAddress: ownerWallet,
      quoteSource: "raydium_devnet",
    });

    const mcpTools = new McpToolService({
      agentWalletService,
      pacificaClient,
      raydiumClient,
      paperEngine: new PaperTradingEngine(pacificaClient),
      faucetService: new FaucetService(),
      permitService: new PermitService(),
      walletTransfer,
      strategiesStore: new Map(),
    });
    const executeSpy = vi.spyOn(mcpTools, "executeTool");

    // 1. Deterministic fallback in AUTO mode: explicit external pubkey
    const parser = new StrategyLLMParser("");
    const extRes = await parser.chat(
      `kirim 0.5 SOL ke ${recipient}`,
      [],
      ownerWallet,
      mcpTools,
      undefined,
      { executionMode: "auto" }
    );
    expect(executeSpy).not.toHaveBeenCalled();
    expect(mockSendAndConfirm).not.toHaveBeenCalled();
    expect(extRes.pendingActions).toHaveLength(1);
    expect(extRes.pendingActions?.[0].tool).toBe("transfer_token");
    expect(extRes.pendingActions?.[0].args).toMatchObject({
      ownerAddress: ownerWallet,
      destinationAddress: recipient,
      asset: "SOL",
      amountToken: 0.5,
    });

    // 2. Deterministic fallback in AUTO mode: withdraw to main wallet
    const withdrawRes = await parser.chat(
      "withdraw 10 USDC ke wallet utama",
      [],
      ownerWallet,
      mcpTools,
      undefined,
      { executionMode: "auto" }
    );
    expect(executeSpy).not.toHaveBeenCalled();
    expect(withdrawRes.pendingActions).toHaveLength(1);
    expect(withdrawRes.pendingActions?.[0].tool).toBe("transfer_token");
    expect(withdrawRes.pendingActions?.[0].args).toMatchObject({
      ownerAddress: ownerWallet,
      destinationAddress: ownerWallet,
      asset: "USDC",
      amountToken: 10,
    });

    // 3. Deterministic fallback in AUTO mode: withdraw all dUSDC
    const withdrawAllRes = await parser.chat(
      "withdraw all dUSDC to my main wallet",
      [],
      ownerWallet,
      mcpTools,
      undefined,
      { executionMode: "auto" }
    );
    expect(executeSpy).not.toHaveBeenCalled();
    expect(withdrawAllRes.pendingActions).toHaveLength(1);
    expect(withdrawAllRes.pendingActions?.[0].tool).toBe("transfer_token");
    expect(withdrawAllRes.pendingActions?.[0].args).toMatchObject({
      destinationAddress: ownerWallet,
      asset: "dUSDC",
      sendAll: true,
    });

    // 4. LLM tool-calling mode (Gemini) in AUTO mode MUST STILL gate transfer_token
    const llmParser = new StrategyLLMParser("fake-gemini-key");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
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
                        name: "transfer_token",
                        args: {
                          ownerAddress: ownerWallet,
                          destinationAddress: recipient,
                          asset: "SOL",
                          amountToken: 0.5,
                        },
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
                  parts: [
                    { text: "Silakan konfirmasi transfer 0.5 SOL pada kartu persetujuan." },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const llmRes = await llmParser.chat(
      `transfer 0.5 SOL to ${recipient}`,
      [],
      ownerWallet,
      mcpTools,
      undefined,
      { executionMode: "auto" }
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(llmRes.pendingActions).toHaveLength(1);
    expect(llmRes.pendingActions?.[0].tool).toBe("transfer_token");
    expect(llmRes.pendingActions?.[0].args.destinationAddress).toBe(recipient);
    fetchMock.mockRestore();

    // 5. Internal swap phrasing ("swap sol ke dusdc 2 sol saja") still routes to execute_spot_trade
    const swapRes = await parser.chat(
      "swap sol ke dusdc 2 sol saja",
      [],
      ownerWallet,
      mcpTools,
      undefined,
      { executionMode: "auto" }
    );
    expect(swapRes.pendingActions).toBeUndefined();
    expect(swapRes.toolCalls?.[0].tool).toBe("execute_spot_trade");
    expect(swapSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        inputToken: "SOL",
        outputToken: "dUSDC",
        amountToken: 2,
      })
    );
  });
});

describe("POST /agent-wallet/:ownerAddress/transfer HTTP endpoint", () => {
  const mockSendAndConfirm = vi.mocked(sendAndConfirmTransaction);

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendAndConfirm.mockResolvedValue(
      "5MockRouteTransferSig11111111111111111111111111111"
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns HTTP 400 on missing fields, invalid addresses, invalid amounts, and insufficient balance", async () => {
    const { Connection } = await import("@solana/web3.js");
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(5_000);
    const { default: app } = await import("../index.js");

    const owner = Keypair.generate().publicKey.toBase58();
    const recipient = Keypair.generate().publicKey.toBase58();

    const missingDestRes = await app.request(`/agent-wallet/${owner}/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asset: "SOL", amountToken: 0.1 }),
    });
    expect(missingDestRes.status).toBe(400);
    expect(await missingDestRes.json()).toMatchObject({
      success: false,
      error: expect.stringMatching(/destinationAddress/i),
    });

    const missingAssetRes = await app.request(`/agent-wallet/${owner}/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationAddress: recipient, amountToken: 0.1 }),
    });
    expect(missingAssetRes.status).toBe(400);
    expect(await missingAssetRes.json()).toMatchObject({
      success: false,
      error: expect.stringMatching(/asset/i),
    });

    const invalidOwnerRes = await app.request(`/agent-wallet/not-a-valid-owner/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationAddress: recipient, asset: "SOL", amountToken: 0.1 }),
    });
    expect(invalidOwnerRes.status).toBe(400);
    expect((await invalidOwnerRes.json()).success).toBe(false);

    const invalidDestRes = await app.request(`/agent-wallet/${owner}/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationAddress: "bad-dest", asset: "SOL", amountToken: 0.1 }),
    });
    expect(invalidDestRes.status).toBe(400);
    expect(await invalidDestRes.json()).toMatchObject({
      success: false,
      error: expect.stringMatching(/Invalid destination Solana address/i),
    });

    const invalidAmtRes = await app.request(`/agent-wallet/${owner}/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationAddress: recipient, asset: "SOL", amountToken: -1 }),
    });
    expect(invalidAmtRes.status).toBe(400);
    expect(await invalidAmtRes.json()).toMatchObject({
      success: false,
      error: expect.stringMatching(/positive number/i),
    });

    const insufficientRes = await app.request(`/agent-wallet/${owner}/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationAddress: recipient, asset: "SOL", amountToken: 0.5 }),
    });
    expect(insufficientRes.status).toBe(400);
    expect(await insufficientRes.json()).toMatchObject({
      success: false,
      error: expect.stringMatching(/Insufficient Devnet SOL balance/i),
    });
  });

  it("transfers SOL and returns txSignature, explorerUrl, and refreshed balances", async () => {
    const { Connection } = await import("@solana/web3.js");
    vi.spyOn(Connection.prototype, "getBalance")
      .mockResolvedValueOnce(2 * LAMPORTS_PER_SOL)
      .mockResolvedValueOnce(Math.round(1.5 * LAMPORTS_PER_SOL));
    const { default: app } = await import("../index.js");

    const owner = Keypair.generate().publicKey.toBase58();
    const res = await app.request(`/agent-wallet/${owner}/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationAddress: owner,
        asset: "SOL",
        amountToken: 0.5,
      }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      success: true,
      asset: "SOL",
      amount: 0.5,
      destinationAddress: owner,
      txSignature: "5MockRouteTransferSig11111111111111111111111111111",
    });
    expect(data.explorerUrl).toContain("cluster=devnet");
    expect(data.balance).toMatchObject({
      walletAddress: data.agentAddress,
      solBalance: 1.5,
    });
    expect(data.splBalances).toBeDefined();
  });

  it("resolves multi-wallet aliases ('wallet 2', 'W2', renamed label) and typo 'trasnfer' in deterministic chat & transfer_token", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "treasol-multiwallet-xfer-"));
    try {
      const owner = Keypair.generate().publicKey.toBase58();

      const agentWalletService = new AgentWalletService(path.join(dir, "wallets.json"));
      const w1 = agentWalletService.getOrCreateAgentWallet(owner);
      const w2 = agentWalletService.createAdditionalWallet(owner);
      const w3Raw = agentWalletService.createAdditionalWallet(owner);
      const w3 = agentWalletService.renameWallet(owner, w3Raw.agentAddress, "Scalping Desk");
      agentWalletService.selectActiveWallet(owner, w1.agentAddress);

      const mockConnection = {
        getBalance: vi.fn().mockResolvedValue(2 * LAMPORTS_PER_SOL),
        getAccountInfo: vi.fn().mockResolvedValue({ data: Buffer.alloc(82) }),
      } as unknown as import("@solana/web3.js").Connection;
      const walletTransfer = new WalletTransferService({ connection: mockConnection });
      const faucetService = new FaucetService();
      const permitService = new PermitService();
      const pacificaClient = new PacificaClient();
      const raydiumClient = new RaydiumClient("https://api.devnet.solana.com", pacificaClient);
      const paperEngine = new PaperTradingEngine(pacificaClient);

      const mcpTools = new McpToolService({
        agentWalletService,
        pacificaClient,
        raydiumClient,
        paperEngine,
        faucetService,
        permitService,
        walletTransfer,
        strategiesStore: new Map<string, Strategy>(),
      });

      const parser = new StrategyLLMParser("");

      const chatRes = await parser.chat("trasnfer 0.5 sol ke wallet 2", [], owner, mcpTools, "auto");
      expect(chatRes.pendingActions).toBeDefined();
      expect(chatRes.pendingActions).toHaveLength(1);
      expect(chatRes.pendingActions![0].tool).toBe("transfer_token");
      expect(chatRes.pendingActions![0].args.destinationAddress).toBe(w2.agentAddress);
      expect(chatRes.pendingActions![0].args.amountToken).toBe(0.5);
      expect(chatRes.pendingActions![0].outputToken).toContain("Wallet 2");

      const customRes = await parser.chat("kirim 0.2 SOL ke Scalping Desk", [], owner, mcpTools, "ask");
      expect(customRes.pendingActions).toBeDefined();
      expect(customRes.pendingActions![0].args.destinationAddress).toBe(w3.agentAddress);
      expect(customRes.pendingActions![0].outputToken).toContain("Scalping Desk");

      const execRec = await mcpTools.executeTool(
        "transfer_token",
        {
          ownerAddress: owner,
          destinationAddress: "W2",
          asset: "SOL",
          amountToken: 0.25,
        },
        owner
      );
      expect(execRec.result.destinationAddress).toBe(w2.agentAddress);
      expect(execRec.result.amount).toBe(0.25);

      const infoRec = await mcpTools.executeTool("get_agent_wallet_info", { ownerAddress: owner }, owner);
      expect(infoRec.result.agentAddress).toBe(w1.agentAddress);
      expect(infoRec.result.wallets).toHaveLength(3);
      expect(infoRec.result.wallets.map((w: { label: string }) => w.label)).toEqual([
        "Wallet 1",
        "Wallet 2",
        "Scalping Desk",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
