import crypto from "crypto";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { TreasolDatabase } from "./sqlite-db.js";
import { DEVNET_SPL_MINTS, type WalletTransferService } from "./wallet-transfer.js";

export type CreditPaymentAsset = "SOL" | "USDC" | "dUSDC";
export const SUPPORTED_CREDIT_PAYMENT_ASSETS: readonly CreditPaymentAsset[] = [
  "SOL",
  "USDC",
  "dUSDC",
] as const;

export interface CreditPackage {
  id: string;
  name: string;
  credits: number;
  priceSol: number;
  priceUsd?: number;
}

export const LAMPORTS_PER_CREDIT = 200_000; // 0.0002 SOL per credit -> 50 cr = 0.01 SOL
export const SOL_PER_CREDIT = LAMPORTS_PER_CREDIT / LAMPORTS_PER_SOL;
export const USD_PER_CREDIT = 0.02; // $0.02 per credit -> 50 cr = 1.00 USDC/dUSDC
export const MIN_PURCHASE_CREDITS = 10;
export const MAX_PURCHASE_CREDITS = 50_000;

export const AI_CREDIT_PACKAGES: readonly (CreditPackage & { priceUsd: number })[] = [
  { id: "starter", name: "+50", credits: 50, priceSol: 0.01, priceUsd: 1 },
  { id: "trader", name: "+200", credits: 200, priceSol: 0.04, priceUsd: 4 },
  { id: "growth", name: "+500", credits: 500, priceSol: 0.1, priceUsd: 10 },
  { id: "pro", name: "+1000", credits: 1000, priceSol: 0.2, priceUsd: 20 },
] as const;

export const DAILY_FREE_CREDITS = 10;

export type CreditPaymentSource = "agent_wallet" | "main_wallet";

export interface CreditPurchaseRecord {
  txSignature: string;
  ownerAddress: string;
  packageId: string;
  credits: number;
  amountSol: number;
  paymentAsset?: CreditPaymentAsset;
  amountToken?: number;
  paymentSource: CreditPaymentSource;
  payerAddress: string;
  treasuryAddress: string;
  explorerUrl: string;
  createdAt: string;
}

export interface CreditAccountSummary {
  ownerAddress: string;
  credits: number;
  dailyGrantDate: string;
  totalSpent: number;
  treasuryAddress: string;
  packages: readonly CreditPackage[];
  recentPurchases: CreditPurchaseRecord[];
}

export interface Http402AcceptedAssetOption {
  asset: CreditPaymentAsset;
  network: "solana-devnet";
  mint: string | null;
  decimals: number;
  recipient: string;
  recipientAta: string | null;
  pricePerCredit: number;
  minAmount: number;
}

export interface Http402PaymentChallenge {
  status: 402;
  success: false;
  code: "INSUFFICIENT_CREDITS";
  error: string;
  protocol: "x402-solana-devnet";
  network: "solana-devnet";
  ownerAddress: string;
  remainingCredits: number;
  requiredCredits: number;
  deficitCredits: number;
  treasuryAddress: string;
  acceptedAssets: readonly CreditPaymentAsset[];
  pricePerCreditSol: number;
  pricePerCreditUsd: number;
  paymentOptions: Http402AcceptedAssetOption[];
  packages: readonly CreditPackage[];
  verifyEndpoint: string;
  agentPurchaseEndpoint: string;
  credits: CreditAccountSummary | { ownerAddress: string; credits: number };
}

export interface BuildHttp402ChallengeInput {
  ownerAddress: string;
  credits: CreditAccountSummary | number;
  requiredCredits: number;
  treasuryAddress?: string;
  packages?: readonly CreditPackage[];
  model?: string;
  error?: string;
}

function getDefaultTreasuryAddress(): string {
  const configured = (process.env.TREASOL_TREASURY_ADDRESS || "").trim();
  if (configured) {
    try {
      return new PublicKey(configured).toBase58();
    } catch {
      // Fall back to deterministic devnet treasury keypair
    }
  }
  const seed = crypto.createHash("sha256").update("treasol-devnet-ai-credit-treasury-v1").digest();
  return Keypair.fromSeed(seed).publicKey.toBase58();
}

export function getCreditCostForModel(model?: string): number {
  const clean = (model || "").trim().toLowerCase();
  if (clean === "deterministic-mcp") return 0;
  if (clean === "qwen-3.8-27b" || clean === "gemini-2.5-flash-lite") return 1;
  return 2;
}

function tryDeriveAta(mintAddress: string, ownerAddress: string): string | null {
  try {
    return getAssociatedTokenAddressSync(
      new PublicKey(mintAddress),
      new PublicKey(ownerAddress)
    ).toBase58();
  } catch {
    return null;
  }
}

export function buildHttp402PaymentChallenge(
  input: BuildHttp402ChallengeInput
): Http402PaymentChallenge {
  const resolvedTreasury = (input.treasuryAddress || "").trim() || getDefaultTreasuryAddress();
  const packages = input.packages ?? AI_CREDIT_PACKAGES;
  const remainingCredits =
    typeof input.credits === "number"
      ? Math.max(0, input.credits)
      : Math.max(0, input.credits.credits);
  const requiredCredits = Math.max(0, input.requiredCredits);
  const deficitCredits = Math.max(0, requiredCredits - remainingCredits);
  const billableCredits = Math.max(1, deficitCredits);

  const usdcAta = tryDeriveAta(DEVNET_SPL_MINTS.USDC.mint, resolvedTreasury);
  const dusdcAta = tryDeriveAta(DEVNET_SPL_MINTS.dUSDC.mint, resolvedTreasury);

  const paymentOptions: Http402AcceptedAssetOption[] = [
    {
      asset: "SOL",
      network: "solana-devnet",
      mint: null,
      decimals: 9,
      recipient: resolvedTreasury,
      recipientAta: null,
      pricePerCredit: SOL_PER_CREDIT,
      minAmount: Number((billableCredits * SOL_PER_CREDIT).toFixed(6)),
    },
    {
      asset: "USDC",
      network: "solana-devnet",
      mint: DEVNET_SPL_MINTS.USDC.mint,
      decimals: DEVNET_SPL_MINTS.USDC.decimals,
      recipient: resolvedTreasury,
      recipientAta: usdcAta,
      pricePerCredit: USD_PER_CREDIT,
      minAmount: Number((billableCredits * USD_PER_CREDIT).toFixed(2)),
    },
    {
      asset: "dUSDC",
      network: "solana-devnet",
      mint: DEVNET_SPL_MINTS.dUSDC.mint,
      decimals: DEVNET_SPL_MINTS.dUSDC.decimals,
      recipient: resolvedTreasury,
      recipientAta: dusdcAta,
      pricePerCredit: USD_PER_CREDIT,
      minAmount: Number((billableCredits * USD_PER_CREDIT).toFixed(2)),
    },
  ];

  const creditsPayload =
    typeof input.credits === "number"
      ? { ownerAddress: input.ownerAddress, credits: remainingCredits }
      : input.credits;

  return {
    status: 402,
    success: false,
    code: "INSUFFICIENT_CREDITS",
    error:
      input.error ||
      `Insufficient AI credits (${remainingCredits} remaining, ${requiredCredits} required${
        input.model ? ` for ${input.model}` : ""
      }). Top up with SOL, USDC, or dUSDC.`,
    protocol: "x402-solana-devnet",
    network: "solana-devnet",
    ownerAddress: input.ownerAddress,
    remainingCredits,
    requiredCredits,
    deficitCredits,
    treasuryAddress: resolvedTreasury,
    acceptedAssets: SUPPORTED_CREDIT_PAYMENT_ASSETS,
    pricePerCreditSol: SOL_PER_CREDIT,
    pricePerCreditUsd: USD_PER_CREDIT,
    paymentOptions,
    packages,
    verifyEndpoint: "/credits/verify-purchase",
    agentPurchaseEndpoint: "/credits/purchase-agent",
    credits: creditsPayload,
  };
}

function parseTokenAtomicAmount(uiTokenAmount: any, decimals: number): bigint {
  if (!uiTokenAmount) return 0n;
  if (typeof uiTokenAmount.amount === "string" && /^\d+$/.test(uiTokenAmount.amount)) {
    return BigInt(uiTokenAmount.amount);
  }
  if (typeof uiTokenAmount.uiAmount === "number" && Number.isFinite(uiTokenAmount.uiAmount)) {
    return BigInt(Math.round(uiTokenAmount.uiAmount * Math.pow(10, decimals)));
  }
  if (typeof uiTokenAmount.uiAmountString === "string") {
    const parsed = Number(uiTokenAmount.uiAmountString);
    if (Number.isFinite(parsed)) {
      return BigInt(Math.round(parsed * Math.pow(10, decimals)));
    }
  }
  return 0n;
}

export class CreditService {
  private db?: TreasolDatabase;
  private connection: Connection;
  private treasuryAddress: string;
  private memoryAccounts = new Map<
    string,
    {
      ownerAddress: string;
      credits: number;
      dailyGrantDate: string;
      totalSpent: number;
      updatedAt: string;
    }
  >();
  private memoryPurchases = new Map<string, CreditPurchaseRecord>();

  constructor(opts?: {
    db?: TreasolDatabase;
    connection?: Connection;
    rpcUrl?: string;
    treasuryAddress?: string;
  }) {
    this.db = opts?.db;
    if (this.db) {
      this.ensureCreditPurchaseColumns(this.db);
    }
    this.connection =
      opts?.connection ||
      new Connection(
        opts?.rpcUrl || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
        { commitment: "confirmed", disableRetryOnRateLimit: true }
      );
    this.treasuryAddress = opts?.treasuryAddress
      ? new PublicKey(opts.treasuryAddress).toBase58()
      : getDefaultTreasuryAddress();
  }

  private ensureCreditPurchaseColumns(db: TreasolDatabase): void {
    const rawDb = (db as unknown as { db?: { exec?: (sql: string) => void } }).db;
    if (!rawDb || typeof rawDb.exec !== "function") return;
    try {
      rawDb.exec("ALTER TABLE ai_credit_purchases ADD COLUMN payment_asset TEXT NOT NULL DEFAULT 'SOL'");
    } catch {
      // Column already exists
    }
    try {
      rawDb.exec("ALTER TABLE ai_credit_purchases ADD COLUMN amount_token REAL");
    } catch {
      // Column already exists
    }
  }

  private normalizePaymentAsset(asset?: string): CreditPaymentAsset {
    const clean = (asset || "SOL").trim().toLowerCase();
    if (clean === "sol") return "SOL";
    if (clean === "usdc") return "USDC";
    if (clean === "dusdc") return "dUSDC";
    throw new Error(`Unsupported credit payment asset: "${asset}". Supported assets: SOL, USDC, dUSDC`);
  }

  getTreasuryAddress(): string {
    return this.treasuryAddress;
  }

  getPackages(): readonly (CreditPackage & { priceUsd: number })[] {
    return AI_CREDIT_PACKAGES;
  }

  resolvePackage(input: {
    packageId?: string;
    credits?: number;
    amountSol?: number;
    amountUsd?: number;
  }): CreditPackage & { priceUsd: number } {
    if (typeof input.credits === "number" && Number.isFinite(input.credits) && input.credits > 0) {
      const clamped = Math.min(
        MAX_PURCHASE_CREDITS,
        Math.max(MIN_PURCHASE_CREDITS, Math.round(input.credits))
      );
      const exactPreset = AI_CREDIT_PACKAGES.find((p) => p.credits === clamped);
      if (exactPreset) return exactPreset;
      const priceSol = Number(((clamped * LAMPORTS_PER_CREDIT) / LAMPORTS_PER_SOL).toFixed(6));
      const priceUsd = Number((clamped * USD_PER_CREDIT).toFixed(2));
      return {
        id: `custom-${clamped}`,
        name: `+${clamped}`,
        credits: clamped,
        priceSol,
        priceUsd,
      };
    }
    if (input.packageId) {
      const byId = AI_CREDIT_PACKAGES.find(
        (p) => p.id === input.packageId!.trim().toLowerCase()
      );
      if (byId) return byId;
    }
    if (typeof input.amountSol === "number" && Number.isFinite(input.amountSol) && input.amountSol > 0) {
      const computedCredits = Math.min(
        MAX_PURCHASE_CREDITS,
        Math.max(MIN_PURCHASE_CREDITS, Math.floor((input.amountSol * LAMPORTS_PER_SOL) / LAMPORTS_PER_CREDIT))
      );
      const priceSol = Number(((computedCredits * LAMPORTS_PER_CREDIT) / LAMPORTS_PER_SOL).toFixed(6));
      const priceUsd = Number((computedCredits * USD_PER_CREDIT).toFixed(2));
      return {
        id: `custom-${computedCredits}`,
        name: `+${computedCredits}`,
        credits: computedCredits,
        priceSol,
        priceUsd,
      };
    }
    if (typeof input.amountUsd === "number" && Number.isFinite(input.amountUsd) && input.amountUsd > 0) {
      const computedCredits = Math.min(
        MAX_PURCHASE_CREDITS,
        Math.max(MIN_PURCHASE_CREDITS, Math.floor((input.amountUsd + 1e-9) / USD_PER_CREDIT))
      );
      const exactPreset = AI_CREDIT_PACKAGES.find((p) => p.credits === computedCredits);
      if (exactPreset) return exactPreset;
      const priceSol = Number(((computedCredits * LAMPORTS_PER_CREDIT) / LAMPORTS_PER_SOL).toFixed(6));
      const priceUsd = Number((computedCredits * USD_PER_CREDIT).toFixed(2));
      return {
        id: `custom-${computedCredits}`,
        name: `+${computedCredits}`,
        credits: computedCredits,
        priceSol,
        priceUsd,
      };
    }
    return AI_CREDIT_PACKAGES[0];
  }

  private normalizeOwner(ownerAddress: string): string {
    const clean = (ownerAddress || "").trim();
    if (!clean) return "anon";
    try {
      return new PublicKey(clean).toBase58();
    } catch {
      return clean;
    }
  }

  private todayKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private loadOrInitAccount(ownerAddress: string) {
    const owner = this.normalizeOwner(ownerAddress);
    const today = this.todayKey();
    const now = new Date().toISOString();

    let row = this.db
      ? this.db.getAiCredits(owner)
      : this.memoryAccounts.get(owner) ?? null;

    if (!row) {
      row = {
        ownerAddress: owner,
        credits: DAILY_FREE_CREDITS,
        dailyGrantDate: today,
        totalSpent: 0,
        updatedAt: now,
      };
      this.saveAccount(row);
      return row;
    }

    if (row.dailyGrantDate !== today) {
      row = {
        ...row,
        credits: Math.max(row.credits, DAILY_FREE_CREDITS),
        dailyGrantDate: today,
        updatedAt: now,
      };
      this.saveAccount(row);
    }

    return row;
  }

  private saveAccount(row: {
    ownerAddress: string;
    credits: number;
    dailyGrantDate: string;
    totalSpent: number;
    updatedAt: string;
  }) {
    if (this.db) {
      this.db.upsertAiCredits(row);
    } else {
      this.memoryAccounts.set(row.ownerAddress, row);
    }
  }

  private listRecentPurchases(ownerAddress: string): CreditPurchaseRecord[] {
    const owner = this.normalizeOwner(ownerAddress);
    if (this.db) {
      const base = this.db.listCreditPurchases(owner, 15);
      const extraBySig = new Map<string, { paymentAsset?: CreditPaymentAsset; amountToken?: number }>();
      const rawDb = (this.db as unknown as {
        db?: { prepare?: (sql: string) => { all: (...args: unknown[]) => any[] } };
      }).db;
      if (rawDb && typeof rawDb.prepare === "function") {
        try {
          const rows = rawDb
            .prepare(
              `SELECT tx_signature, payment_asset, amount_token
               FROM ai_credit_purchases
               WHERE owner_address = ?
               ORDER BY created_at DESC
               LIMIT 15`
            )
            .all(owner);
          for (const r of rows) {
            const asset: CreditPaymentAsset =
              r.payment_asset === "USDC" || r.payment_asset === "dUSDC" ? r.payment_asset : "SOL";
            extraBySig.set(r.tx_signature, {
              paymentAsset: asset,
              amountToken:
                typeof r.amount_token === "number" && Number.isFinite(r.amount_token)
                  ? r.amount_token
                  : undefined,
            });
          }
        } catch {
          // Ignore if DB mock lacks extended columns
        }
      }
      return base.map((p) => {
        const extra = extraBySig.get(p.txSignature);
        return {
          ...p,
          paymentSource: p.paymentSource === "main_wallet" ? "main_wallet" : "agent_wallet",
          paymentAsset: extra?.paymentAsset ?? "SOL",
          amountToken: extra?.amountToken ?? p.amountSol,
        };
      });
    }
    return Array.from(this.memoryPurchases.values())
      .filter((p) => p.ownerAddress === owner)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 15);
  }

  getAccount(ownerAddress: string): CreditAccountSummary {
    const row = this.loadOrInitAccount(ownerAddress);
    return {
      ownerAddress: row.ownerAddress,
      credits: row.credits,
      dailyGrantDate: row.dailyGrantDate,
      totalSpent: row.totalSpent,
      treasuryAddress: this.treasuryAddress,
      packages: AI_CREDIT_PACKAGES,
      recentPurchases: this.listRecentPurchases(row.ownerAddress),
    };
  }

  consumeCredits(
    ownerAddress: string,
    model?: string
  ): { charged: number; account: CreditAccountSummary } {
    const cost = getCreditCostForModel(model);
    const row = this.loadOrInitAccount(ownerAddress);
    if (cost <= 0) {
      return { charged: 0, account: this.getAccount(row.ownerAddress) };
    }

    if (row.credits < cost) {
      throw new Error(
        `Insufficient AI credits (${row.credits} remaining, ${cost} required for ${model || "default"})`
      );
    }

    const nextRow = {
      ...row,
      credits: row.credits - cost,
      totalSpent: row.totalSpent + cost,
      updatedAt: new Date().toISOString(),
    };
    this.saveAccount(nextRow);
    return { charged: cost, account: this.getAccount(row.ownerAddress) };
  }

  private recordPurchase(record: CreditPurchaseRecord): CreditAccountSummary {
    if (this.db) {
      if (this.db.hasCreditPurchaseSignature(record.txSignature)) {
        throw new Error("Transaction signature has already been claimed for AI credits");
      }
      this.db.recordCreditPurchase(record);
      const rawDb = (this.db as unknown as {
        db?: { prepare?: (sql: string) => { run: (...args: unknown[]) => void } };
      }).db;
      if (rawDb && typeof rawDb.prepare === "function") {
        try {
          rawDb
            .prepare(
              "UPDATE ai_credit_purchases SET payment_asset = ?, amount_token = ? WHERE tx_signature = ?"
            )
            .run(
              record.paymentAsset ?? "SOL",
              record.amountToken ?? record.amountSol,
              record.txSignature
            );
        } catch {
          // Ignore if DB mock lacks extended columns
        }
      }
    } else {
      if (this.memoryPurchases.has(record.txSignature)) {
        throw new Error("Transaction signature has already been claimed for AI credits");
      }
      this.memoryPurchases.set(record.txSignature, record);
    }

    const row = this.loadOrInitAccount(record.ownerAddress);
    this.saveAccount({
      ...row,
      credits: row.credits + record.credits,
      updatedAt: new Date().toISOString(),
    });
    return this.getAccount(record.ownerAddress);
  }

  async purchaseWithAgentWallet(params: {
    ownerAddress: string;
    packageId?: string;
    credits?: number;
    amountSol?: number;
    amountUsd?: number;
    paymentAsset?: CreditPaymentAsset;
    agentKeypair: Keypair;
    walletTransfer: WalletTransferService;
  }): Promise<{ purchase: CreditPurchaseRecord; account: CreditAccountSummary }> {
    const paymentAsset = this.normalizePaymentAsset(params.paymentAsset);
    const pkg = this.resolvePackage({
      packageId: params.packageId,
      credits: params.credits,
      amountSol: params.amountSol,
      amountUsd: params.amountUsd,
    });
    const owner = this.normalizeOwner(params.ownerAddress);
    const transferAmount = paymentAsset === "SOL" ? pkg.priceSol : pkg.priceUsd;

    const transferRes = await params.walletTransfer.transferAsset({
      fromKeypair: params.agentKeypair,
      destinationAddress: this.treasuryAddress,
      asset: paymentAsset,
      amountToken: transferAmount,
    });

    const purchase: CreditPurchaseRecord = {
      txSignature: transferRes.txSignature,
      ownerAddress: owner,
      packageId: pkg.id,
      credits: pkg.credits,
      amountSol: paymentAsset === "SOL" ? pkg.priceSol : 0,
      paymentAsset,
      amountToken: transferAmount,
      paymentSource: "agent_wallet",
      payerAddress: params.agentKeypair.publicKey.toBase58(),
      treasuryAddress: this.treasuryAddress,
      explorerUrl: transferRes.explorerUrl,
      createdAt: new Date().toISOString(),
    };

    const account = this.recordPurchase(purchase);
    return { purchase, account };
  }

  async verifyAndCreditPayment(params: {
    ownerAddress: string;
    txSignature: string;
    packageId?: string;
    credits?: number;
    amountSol?: number;
    amountUsd?: number;
    paymentAsset?: CreditPaymentAsset;
  }): Promise<{ purchase: CreditPurchaseRecord; account: CreditAccountSummary }> {
    const sig = String(params.txSignature || "").trim();
    if (!sig) {
      throw new Error("Missing transaction signature");
    }

    const paymentAsset = this.normalizePaymentAsset(params.paymentAsset);

    const alreadyClaimed = this.db
      ? this.db.hasCreditPurchaseSignature(sig)
      : this.memoryPurchases.has(sig);
    if (alreadyClaimed) {
      throw new Error("Transaction signature has already been claimed for AI credits");
    }

    const pkg = this.resolvePackage({
      packageId: params.packageId,
      credits: params.credits,
      amountSol: params.amountSol,
      amountUsd: params.amountUsd,
    });
    const owner = this.normalizeOwner(params.ownerAddress);

    const tx = await this.connection.getParsedTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });

    if (!tx || !tx.meta) {
      throw new Error(
        `${paymentAsset} payment transaction not found or not confirmed yet on Solana Devnet`
      );
    }
    if (tx.meta.err) {
      throw new Error(`${paymentAsset} payment transaction failed on-chain`);
    }

    const keys = tx.transaction.message.accountKeys.map((k: any) =>
      typeof k?.pubkey?.toBase58 === "function"
        ? k.pubkey.toBase58()
        : String(k?.pubkey || k)
    );
    const payerAddress = keys[0] || owner;

    if (paymentAsset === "SOL") {
      const expectedLamports = Math.round(pkg.priceSol * LAMPORTS_PER_SOL);
      const treasuryIdx = keys.findIndex((k) => k === this.treasuryAddress);
      if (treasuryIdx === -1) {
        throw new Error("Payment transaction did not transfer SOL to the Treasol Treasury address");
      }

      const pre = tx.meta.preBalances?.[treasuryIdx] ?? 0;
      const post = tx.meta.postBalances?.[treasuryIdx] ?? 0;
      const receivedLamports = post - pre;

      if (receivedLamports < expectedLamports) {
        throw new Error(
          `Insufficient SOL transferred to treasury: received ${(receivedLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL, need ${pkg.priceSol} SOL for ${pkg.name}`
        );
      }

      const receivedSol = Number((receivedLamports / LAMPORTS_PER_SOL).toFixed(6));
      const purchase: CreditPurchaseRecord = {
        txSignature: sig,
        ownerAddress: owner,
        packageId: pkg.id,
        credits: pkg.credits,
        amountSol: receivedSol,
        paymentAsset: "SOL",
        amountToken: receivedSol,
        paymentSource: "main_wallet",
        payerAddress,
        treasuryAddress: this.treasuryAddress,
        explorerUrl: `https://explorer.solana.com/tx/${sig}?cluster=devnet`,
        createdAt: new Date().toISOString(),
      };

      const account = this.recordPurchase(purchase);
      return { purchase, account };
    }

    const spec = DEVNET_SPL_MINTS[paymentAsset];
    const treasuryAta = getAssociatedTokenAddressSync(
      new PublicKey(spec.mint),
      new PublicKey(this.treasuryAddress)
    ).toBase58();
    const expectedAtomic = BigInt(Math.round(pkg.priceUsd * Math.pow(10, spec.decimals)));

    const isTreasuryTokenEntry = (entry: any): boolean => {
      if (!entry || entry.mint !== spec.mint) return false;
      if (entry.owner && entry.owner !== this.treasuryAddress) return false;
      const accountKey = typeof entry.accountIndex === "number" ? keys[entry.accountIndex] : undefined;
      return accountKey === treasuryAta || entry.owner === this.treasuryAddress;
    };

    const preAtomic = (tx.meta.preTokenBalances ?? [])
      .filter(isTreasuryTokenEntry)
      .reduce((sum, entry) => sum + parseTokenAtomicAmount(entry.uiTokenAmount, spec.decimals), 0n);

    const postAtomic = (tx.meta.postTokenBalances ?? [])
      .filter(isTreasuryTokenEntry)
      .reduce((sum, entry) => sum + parseTokenAtomicAmount(entry.uiTokenAmount, spec.decimals), 0n);

    const receivedAtomic = postAtomic - preAtomic;
    if (receivedAtomic <= 0n) {
      throw new Error(
        `Payment transaction did not transfer ${paymentAsset} to the Treasol Treasury ATA (${treasuryAta})`
      );
    }

    const receivedUi = Number((Number(receivedAtomic) / Math.pow(10, spec.decimals)).toFixed(6));
    if (receivedAtomic < expectedAtomic) {
      throw new Error(
        `Insufficient ${paymentAsset} transferred to treasury: received ${receivedUi} ${paymentAsset}, need ${pkg.priceUsd} ${paymentAsset} for ${pkg.name}`
      );
    }

    const purchase: CreditPurchaseRecord = {
      txSignature: sig,
      ownerAddress: owner,
      packageId: pkg.id,
      credits: pkg.credits,
      amountSol: 0,
      paymentAsset,
      amountToken: receivedUi,
      paymentSource: "main_wallet",
      payerAddress,
      treasuryAddress: this.treasuryAddress,
      explorerUrl: `https://explorer.solana.com/tx/${sig}?cluster=devnet`,
      createdAt: new Date().toISOString(),
    };

    const account = this.recordPurchase(purchase);
    return { purchase, account };
  }

  async verifyAndCreditNativeSol(params: {
    ownerAddress: string;
    txSignature: string;
    packageId?: string;
    credits?: number;
    amountSol?: number;
  }): Promise<{ purchase: CreditPurchaseRecord; account: CreditAccountSummary }> {
    return this.verifyAndCreditPayment({
      ...params,
      paymentAsset: "SOL",
    });
  }
}
