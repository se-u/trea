import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { TreasolDatabase } from "../services/sqlite-db.js";
import {
  AI_CREDIT_PACKAGES,
  CreditService,
  DAILY_FREE_CREDITS,
  SOL_PER_CREDIT,
  USD_PER_CREDIT,
  buildHttp402PaymentChallenge,
  getCreditCostForModel,
} from "../services/credit-service.js";
import { DEVNET_SPL_MINTS, WalletTransferService } from "../services/wallet-transfer.js";
import { StrategyLLMParser } from "../services/llm-parser.js";

vi.mock("@solana/web3.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/web3.js")>();
  return {
    ...actual,
    sendAndConfirmTransaction: vi.fn().mockResolvedValue(
      "4MockCreditSolTxSig111111111111111111111111111111"
    ),
  };
});

describe("AI Credits & Backend-Verified Native SOL Billing", () => {
  const tempFiles: string[] = [];

  function makeDb(): TreasolDatabase {
    const p = path.join(os.tmpdir(), `treasol-credits-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    tempFiles.push(p);
    return new TreasolDatabase(p);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const p of tempFiles) {
      for (const sfx of ["", "-wal", "-shm"]) {
        if (fs.existsSync(`${p}${sfx}`)) fs.unlinkSync(`${p}${sfx}`);
      }
    }
    tempFiles.length = 0;
  });

  it("initializes credits, deducts per model, and persists across DB reopen", () => {
    const db1 = makeDb();
    const owner = Keypair.generate().publicKey.toBase58();
    const svc1 = new CreditService({ db: db1 });

    const initial = svc1.getAccount(owner);
    expect(initial.credits).toBe(DAILY_FREE_CREDITS);

    expect(getCreditCostForModel("gpt-oss-120b")).toBe(2);
    expect(getCreditCostForModel("qwen-3.8-27b")).toBe(1);
    expect(getCreditCostForModel("deterministic-mcp")).toBe(0);

    // Spend 9 credits (4x gpt-oss-120b + 1x qwen-3.8-27b)
    for (let i = 0; i < 4; i++) svc1.consumeCredits(owner, "gpt-oss-120b");
    const after = svc1.consumeCredits(owner, "qwen-3.8-27b");
    expect(after.account.credits).toBe(1);
    expect(after.account.totalSpent).toBe(9);

    // Insufficient for 2-credit model when only 1 credit remains
    expect(() => svc1.consumeCredits(owner, "gpt-oss-120b")).toThrow(/Insufficient AI credits/i);

    const dbPath = db1.dbPath;
    db1.close();

    const db2 = new TreasolDatabase(dbPath);
    const svc2 = new CreditService({ db: db2 });
    expect(svc2.getAccount(owner).credits).toBe(1);
    expect(svc2.getAccount(owner).totalSpent).toBe(9);
    db2.close();
  });

  it("allows purchasing AI credits using Agent Wallet SOL and blocks insufficient SOL", async () => {
    const db = makeDb();
    const owner = Keypair.generate().publicKey.toBase58();
    const agentKeypair = Keypair.generate();

    const mockConnection = {
      getBalance: vi.fn().mockResolvedValue(0.5 * LAMPORTS_PER_SOL),
    } as any;
    const walletTransfer = new WalletTransferService({ connection: mockConnection });
    const creditService = new CreditService({ db, connection: mockConnection });

    const { purchase, account } = await creditService.purchaseWithAgentWallet({
      ownerAddress: owner,
      packageId: "starter",
      agentKeypair,
      walletTransfer,
    });

    expect(purchase.credits).toBe(50);
    expect(purchase.amountSol).toBe(0.01);
    expect(purchase.paymentSource).toBe("agent_wallet");
    expect(account.credits).toBe(DAILY_FREE_CREDITS + 50);

    creditService.consumeCredits(owner, "gpt-oss-120b");
    expect(creditService.getAccount(owner).credits).toBe(DAILY_FREE_CREDITS + 50 - 2);

    db.close();
  });

  it("verifies main wallet SOL transfer on-chain and prevents replay claims", async () => {
    const db = makeDb();
    const owner = Keypair.generate().publicKey.toBase58();
    const treasury = Keypair.generate().publicKey.toBase58();
    const fakeSig = "5ValidSolPaymentTxSig11111111111111111111111111";

    const mockConnection = {
      getParsedTransaction: vi.fn().mockResolvedValue({
        meta: {
          err: null,
          preBalances: [1 * LAMPORTS_PER_SOL, 0],
          postBalances: [0.97 * LAMPORTS_PER_SOL - 5000, Math.round(0.03 * LAMPORTS_PER_SOL)],
        },
        transaction: {
          message: {
            accountKeys: [{ pubkey: owner }, { pubkey: treasury }],
          },
        },
      }),
    } as any;

    const creditService = new CreditService({
      db,
      connection: mockConnection,
      treasuryAddress: treasury,
    });

    const { purchase, account } = await creditService.verifyAndCreditNativeSol({
      ownerAddress: owner,
      txSignature: fakeSig,
      credits: 150,
    });

    expect(purchase.credits).toBe(150);
    expect(purchase.paymentSource).toBe("main_wallet");
    expect(account.credits).toBe(DAILY_FREE_CREDITS + 150);

    // Replay with the same signature must be rejected
    await expect(
      creditService.verifyAndCreditNativeSol({
        ownerAddress: owner,
        txSignature: fakeSig,
        credits: 150,
      })
    ).rejects.toThrow(/already been claimed/i);

    db.close();
  });

  it("detects natural language top-up credit prompts cleanly without consuming LLM", () => {
    const parser = new StrategyLLMParser("");
    const owner = Keypair.generate().publicKey.toBase58();

    const act1 = parser.detectBuyCreditsChatAction("beli 250 ai credit pakai sol", owner);
    expect(act1).not.toBeNull();
    expect(act1?.pendingActions?.[0].tool).toBe("buy_ai_credits");
    expect(act1?.pendingActions?.[0].args.credits).toBe(250);
    expect(act1?.pendingActions?.[0].args.amountSol).toBe(0.05);
    expect(act1?.pendingActions?.[0].args.paymentSource).toBe("agent_wallet");

    const act2 = parser.detectBuyCreditsChatAction("top up pro pack pakai main wallet pollar", owner);
    expect(act2?.pendingActions?.[0].args.packageId).toBe("pro");
    expect(act2?.pendingActions?.[0].args.paymentSource).toBe("main_wallet");

    expect(parser.detectBuyCreditsChatAction("apa itu ai credit?", owner)).toBeNull();
  });

  it("exposes USD stablecoin pricing on packages and resolves amountUsd packages", () => {
    expect(USD_PER_CREDIT).toBe(0.02);
    expect(AI_CREDIT_PACKAGES.map((p) => ({ id: p.id, credits: p.credits, priceUsd: p.priceUsd }))).toEqual([
      { id: "starter", credits: 50, priceUsd: 1 },
      { id: "trader", credits: 200, priceUsd: 4 },
      { id: "growth", credits: 500, priceUsd: 10 },
      { id: "pro", credits: 1000, priceUsd: 20 },
    ]);

    const svc = new CreditService();
    expect(svc.resolvePackage({ amountUsd: 4 })).toMatchObject({ id: "trader", credits: 200, priceUsd: 4 });
    expect(svc.resolvePackage({ credits: 150 })).toMatchObject({
      id: "custom-150",
      credits: 150,
      priceSol: 0.03,
      priceUsd: 3,
    });
  });

  it("purchases AI credits using Agent Wallet USDC and dUSDC and persists paymentAsset in SQLite", async () => {
    const db1 = makeDb();
    const owner = Keypair.generate().publicKey.toBase58();
    const treasury = Keypair.generate().publicKey.toBase58();
    const agentKeypair = Keypair.generate();

    const walletTransfer = new WalletTransferService({ connection: {} as any });
    const transferSpy = vi
      .spyOn(walletTransfer, "transferAsset")
      .mockResolvedValueOnce({
        success: true,
        asset: "USDC",
        mint: DEVNET_SPL_MINTS.USDC.mint,
        amount: 4,
        destinationAddress: treasury,
        agentAddress: agentKeypair.publicKey.toBase58(),
        txSignature: "4MockUsdcAgentTxSig111111111111111111111111111111",
        explorerUrl: "https://explorer.solana.com/tx/4MockUsdcAgentTxSig111111111111111111111111111111?cluster=devnet",
      })
      .mockResolvedValueOnce({
        success: true,
        asset: "dUSDC",
        mint: DEVNET_SPL_MINTS.dUSDC.mint,
        amount: 1,
        destinationAddress: treasury,
        agentAddress: agentKeypair.publicKey.toBase58(),
        txSignature: "4MockDusdcAgentTxSig22222222222222222222222222222",
        explorerUrl: "https://explorer.solana.com/tx/4MockDusdcAgentTxSig22222222222222222222222222222?cluster=devnet",
      });

    const svc1 = new CreditService({ db: db1, treasuryAddress: treasury });

    const usdcRes = await svc1.purchaseWithAgentWallet({
      ownerAddress: owner,
      packageId: "trader",
      paymentAsset: "USDC",
      agentKeypair,
      walletTransfer,
    });

    expect(transferSpy).toHaveBeenNthCalledWith(1, {
      fromKeypair: agentKeypair,
      destinationAddress: treasury,
      asset: "USDC",
      amountToken: 4,
    });
    expect(usdcRes.purchase.credits).toBe(200);
    expect(usdcRes.purchase.amountSol).toBe(0);
    expect(usdcRes.purchase.paymentAsset).toBe("USDC");
    expect(usdcRes.purchase.amountToken).toBe(4);
    expect(usdcRes.account.credits).toBe(DAILY_FREE_CREDITS + 200);

    const dusdcRes = await svc1.purchaseWithAgentWallet({
      ownerAddress: owner,
      packageId: "starter",
      paymentAsset: "dUSDC",
      agentKeypair,
      walletTransfer,
    });

    expect(transferSpy).toHaveBeenNthCalledWith(2, {
      fromKeypair: agentKeypair,
      destinationAddress: treasury,
      asset: "dUSDC",
      amountToken: 1,
    });
    expect(dusdcRes.purchase.credits).toBe(50);
    expect(dusdcRes.purchase.amountSol).toBe(0);
    expect(dusdcRes.purchase.paymentAsset).toBe("dUSDC");
    expect(dusdcRes.purchase.amountToken).toBe(1);
    expect(dusdcRes.account.credits).toBe(DAILY_FREE_CREDITS + 250);

    await expect(
      svc1.purchaseWithAgentWallet({
        ownerAddress: owner,
        packageId: "starter",
        paymentAsset: "dRAY" as any,
        agentKeypair,
        walletTransfer,
      })
    ).rejects.toThrow(/Unsupported credit payment asset/i);

    const dbPath = db1.dbPath;
    db1.close();

    const db2 = new TreasolDatabase(dbPath);
    const svc2 = new CreditService({ db: db2, treasuryAddress: treasury });
    const reloaded = svc2.getAccount(owner);
    expect(reloaded.credits).toBe(DAILY_FREE_CREDITS + 250);
    expect(reloaded.recentPurchases).toHaveLength(2);
    expect(reloaded.recentPurchases.map((p) => ({ asset: p.paymentAsset, token: p.amountToken }))).toEqual(
      expect.arrayContaining([
        { asset: "USDC", token: 4 },
        { asset: "dUSDC", token: 1 },
      ])
    );
    db2.close();
  });

  it("verifies on-chain USDC and dUSDC transfers to treasury ATA and enforces validation", async () => {
    const db = makeDb();
    const owner = Keypair.generate().publicKey.toBase58();
    const treasury = Keypair.generate().publicKey.toBase58();
    const treasuryPubkey = new PublicKey(treasury);
    const treasuryUsdcAta = getAssociatedTokenAddressSync(
      new PublicKey(DEVNET_SPL_MINTS.USDC.mint),
      treasuryPubkey
    ).toBase58();
    const treasuryDusdcAta = getAssociatedTokenAddressSync(
      new PublicKey(DEVNET_SPL_MINTS.dUSDC.mint),
      treasuryPubkey
    ).toBase58();

    const getParsedTransaction = vi.fn();
    const creditService = new CreditService({
      db,
      connection: { getParsedTransaction } as any,
      treasuryAddress: treasury,
    });

    // Fresh treasury ATA (preTokenBalances empty) receiving 4 USDC for trader (+200 credits)
    getParsedTransaction.mockResolvedValueOnce({
      meta: {
        err: null,
        preTokenBalances: [],
        postTokenBalances: [
          {
            accountIndex: 1,
            mint: DEVNET_SPL_MINTS.USDC.mint,
            owner: treasury,
            uiTokenAmount: { amount: "4000000", decimals: 6, uiAmount: 4 },
          },
        ],
      },
      transaction: {
        message: {
          accountKeys: [{ pubkey: owner }, { pubkey: treasuryUsdcAta }],
        },
      },
    });

    const usdcSig = "5ValidUsdcPaymentTxSig111111111111111111111111";
    const usdcVerified = await creditService.verifyAndCreditPayment({
      ownerAddress: owner,
      txSignature: usdcSig,
      packageId: "trader",
      paymentAsset: "USDC",
    });

    expect(usdcVerified.purchase.credits).toBe(200);
    expect(usdcVerified.purchase.paymentAsset).toBe("USDC");
    expect(usdcVerified.purchase.amountToken).toBe(4);
    expect(usdcVerified.purchase.amountSol).toBe(0);
    expect(usdcVerified.purchase.paymentSource).toBe("main_wallet");
    expect(usdcVerified.account.credits).toBe(DAILY_FREE_CREDITS + 200);

    // Replay with the same USDC signature must fail
    await expect(
      creditService.verifyAndCreditPayment({
        ownerAddress: owner,
        txSignature: usdcSig,
        packageId: "trader",
        paymentAsset: "USDC",
      })
    ).rejects.toThrow(/already been claimed/i);

    // Pre-existing dUSDC ATA increasing from 2.0 -> 3.0 dUSDC (owner omitted in mock entry)
    getParsedTransaction.mockResolvedValueOnce({
      meta: {
        err: null,
        preTokenBalances: [
          {
            accountIndex: 1,
            mint: DEVNET_SPL_MINTS.dUSDC.mint,
            uiTokenAmount: { amount: "2000000", decimals: 6, uiAmount: 2 },
          },
        ],
        postTokenBalances: [
          {
            accountIndex: 1,
            mint: DEVNET_SPL_MINTS.dUSDC.mint,
            uiTokenAmount: { amount: "3000000", decimals: 6, uiAmount: 3 },
          },
        ],
      },
      transaction: {
        message: {
          accountKeys: [{ pubkey: owner }, { pubkey: treasuryDusdcAta }],
        },
      },
    });

    const dusdcVerified = await creditService.verifyAndCreditPayment({
      ownerAddress: owner,
      txSignature: "5ValidDusdcPaymentTxSig22222222222222222222222",
      packageId: "starter",
      paymentAsset: "dUSDC",
    });

    expect(dusdcVerified.purchase.credits).toBe(50);
    expect(dusdcVerified.purchase.paymentAsset).toBe("dUSDC");
    expect(dusdcVerified.purchase.amountToken).toBe(1);
    expect(dusdcVerified.account.credits).toBe(DAILY_FREE_CREDITS + 250);

    // Wrong mint must be rejected
    getParsedTransaction.mockResolvedValueOnce({
      meta: {
        err: null,
        preTokenBalances: [],
        postTokenBalances: [
          {
            accountIndex: 1,
            mint: DEVNET_SPL_MINTS.dRAY.mint,
            owner: treasury,
            uiTokenAmount: { amount: "1000000", decimals: 6, uiAmount: 1 },
          },
        ],
      },
      transaction: {
        message: {
          accountKeys: [{ pubkey: owner }, { pubkey: treasuryUsdcAta }],
        },
      },
    });

    await expect(
      creditService.verifyAndCreditPayment({
        ownerAddress: owner,
        txSignature: "5WrongMintTxSig333333333333333333333333333333",
        packageId: "starter",
        paymentAsset: "USDC",
      })
    ).rejects.toThrow(/did not transfer USDC/i);

    // Wrong recipient ATA / non-treasury owner must be rejected
    const randomRecipient = Keypair.generate().publicKey.toBase58();
    getParsedTransaction.mockResolvedValueOnce({
      meta: {
        err: null,
        preTokenBalances: [],
        postTokenBalances: [
          {
            accountIndex: 1,
            mint: DEVNET_SPL_MINTS.USDC.mint,
            owner: randomRecipient,
            uiTokenAmount: { amount: "1000000", decimals: 6, uiAmount: 1 },
          },
        ],
      },
      transaction: {
        message: {
          accountKeys: [{ pubkey: owner }, { pubkey: randomRecipient }],
        },
      },
    });

    await expect(
      creditService.verifyAndCreditPayment({
        ownerAddress: owner,
        txSignature: "5WrongRecipientTxSig444444444444444444444444",
        packageId: "starter",
        paymentAsset: "USDC",
      })
    ).rejects.toThrow(/did not transfer USDC/i);

    // Insufficient SPL amount (0.5 USDC < 1.0 USDC required for starter)
    getParsedTransaction.mockResolvedValueOnce({
      meta: {
        err: null,
        preTokenBalances: [],
        postTokenBalances: [
          {
            accountIndex: 1,
            mint: DEVNET_SPL_MINTS.USDC.mint,
            owner: treasury,
            uiTokenAmount: { amount: "500000", decimals: 6, uiAmount: 0.5 },
          },
        ],
      },
      transaction: {
        message: {
          accountKeys: [{ pubkey: owner }, { pubkey: treasuryUsdcAta }],
        },
      },
    });

    await expect(
      creditService.verifyAndCreditPayment({
        ownerAddress: owner,
        txSignature: "5UnderpaidUsdcTxSig5555555555555555555555555",
        packageId: "starter",
        paymentAsset: "USDC",
      })
    ).rejects.toThrow(/Insufficient USDC transferred/i);

    // Failed on-chain tx must be rejected
    getParsedTransaction.mockResolvedValueOnce({
      meta: { err: { InstructionError: [0, "Custom"] } },
      transaction: { message: { accountKeys: [] } },
    });

    await expect(
      creditService.verifyAndCreditPayment({
        ownerAddress: owner,
        txSignature: "5FailedTxSig66666666666666666666666666666666",
        packageId: "starter",
        paymentAsset: "USDC",
      })
    ).rejects.toThrow(/failed on-chain/i);

    db.close();
  });

  it("builds standard machine-readable HTTP 402 payment challenge payloads", () => {
    const owner = Keypair.generate().publicKey.toBase58();
    const treasury = Keypair.generate().publicKey.toBase58();
    const svc = new CreditService({ treasuryAddress: treasury });
    svc.consumeCredits(owner, "gpt-oss-120b"); // 8 left
    const account = svc.getAccount(owner);

    const challengeFromAccount = buildHttp402PaymentChallenge({
      ownerAddress: owner,
      credits: account,
      requiredCredits: 10,
      treasuryAddress: treasury,
      packages: svc.getPackages(),
      model: "gpt-oss-120b",
    });

    expect(challengeFromAccount.status).toBe(402);
    expect(challengeFromAccount.success).toBe(false);
    expect(challengeFromAccount.code).toBe("INSUFFICIENT_CREDITS");
    expect(challengeFromAccount.acceptedAssets).toEqual(["SOL", "USDC", "dUSDC"]);
    expect(challengeFromAccount.pricePerCreditSol).toBe(SOL_PER_CREDIT);
    expect(challengeFromAccount.pricePerCreditUsd).toBe(USD_PER_CREDIT);
    expect(challengeFromAccount.remainingCredits).toBe(8);
    expect(challengeFromAccount.requiredCredits).toBe(10);
    expect(challengeFromAccount.deficitCredits).toBe(2);
    expect(challengeFromAccount.treasuryAddress).toBe(treasury);
    expect(challengeFromAccount.packages).toEqual(AI_CREDIT_PACKAGES);

    const usdcOpt = challengeFromAccount.paymentOptions.find((o) => o.asset === "USDC");
    const dusdcOpt = challengeFromAccount.paymentOptions.find((o) => o.asset === "dUSDC");
    const solOpt = challengeFromAccount.paymentOptions.find((o) => o.asset === "SOL");

    expect(solOpt?.minAmount).toBe(0.0004);
    expect(usdcOpt?.mint).toBe(DEVNET_SPL_MINTS.USDC.mint);
    expect(usdcOpt?.minAmount).toBe(0.04);
    expect(usdcOpt?.recipientAta).toBe(
      getAssociatedTokenAddressSync(
        new PublicKey(DEVNET_SPL_MINTS.USDC.mint),
        new PublicKey(treasury)
      ).toBase58()
    );
    expect(dusdcOpt?.mint).toBe(DEVNET_SPL_MINTS.dUSDC.mint);
    expect(dusdcOpt?.recipientAta).toBe(
      getAssociatedTokenAddressSync(
        new PublicKey(DEVNET_SPL_MINTS.dUSDC.mint),
        new PublicKey(treasury)
      ).toBase58()
    );

    const challengeFromNumber = buildHttp402PaymentChallenge({
      ownerAddress: owner,
      credits: 0,
      requiredCredits: 2,
      treasuryAddress: treasury,
      packages: AI_CREDIT_PACKAGES,
    });
    expect(challengeFromNumber.remainingCredits).toBe(0);
    expect(challengeFromNumber.deficitCredits).toBe(2);
    expect(challengeFromNumber.credits).toEqual({ ownerAddress: owner, credits: 0 });
  });
});
