import { PublicKey } from "@solana/web3.js";
import {
  DEVNET_SPL_MINTS,
  SupportedSplAsset,
  SupportedTransferAsset,
} from "./wallet-transfer.js";

export interface SolanaPayUriParams {
  recipient: string;
  amount: number;
  asset?: SupportedTransferAsset;
  splTokenMint?: string;
  reference?: string | string[];
  label?: string;
  message?: string;
  memo?: string;
}

export interface ParsedSolanaPayUri {
  recipient: string;
  amount?: number;
  splTokenMint?: string;
  reference?: string[];
  label?: string;
  message?: string;
  memo?: string;
}

export interface PermitCheckContext {
  ownerAddress: string;
  recipientAddress: string;
  asset: SupportedTransferAsset;
  amount: number;
}

export interface PermitCheckOutcome {
  allowed: boolean;
  reason?: string;
}

export interface PayoutTransferInput {
  ownerAddress: string;
  recipientAddress: string;
  asset: SupportedTransferAsset;
  amount: number;
  memo?: string;
}

export interface PayoutTransferOutcome {
  success?: boolean;
  txSignature: string;
  explorerUrl?: string;
  mint?: string;
  agentAddress?: string;
  destinationAddress?: string;
  amount?: number;
}

export interface ExecuteScheduledSplPayoutParams {
  ownerAddress: string;
  recipientAddress: string;
  asset: SupportedTransferAsset;
  amount: number;
  label?: string;
  message?: string;
  memo?: string;
  reference?: string | string[];
  includeReceiptUri?: boolean;
  checkPermit?: (
    ctx: PermitCheckContext
  ) => Promise<PermitCheckOutcome> | PermitCheckOutcome;
  transferAsset: (
    input: PayoutTransferInput
  ) => Promise<PayoutTransferOutcome> | PayoutTransferOutcome;
}

export interface ScheduledSplPayoutResult {
  success: boolean;
  ownerAddress: string;
  recipientAddress: string;
  asset: SupportedTransferAsset;
  mint?: string;
  amount: number;
  txSignature: string;
  explorerUrl: string;
  executedAt: string;
  solanaPayReceiptUri?: string;
}

const SUPPORTED_ASSETS = new Map<string, SupportedTransferAsset>([
  ["sol", "SOL"],
  ["usdc", "USDC"],
  ["dusdc", "dUSDC"],
  ["dray", "dRAY"],
  ["usdp", "USDP"],
]);

function parsePublicKey(raw: string, fieldName: string): PublicKey {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new Error(`Invalid ${fieldName}: empty address`);
  }
  try {
    return new PublicKey(trimmed);
  } catch {
    throw new Error(`Invalid ${fieldName}: "${raw}"`);
  }
}

function normalizeAsset(raw: string): SupportedTransferAsset {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const resolved = SUPPORTED_ASSETS.get(key);
  if (!resolved) {
    throw new Error(`Unsupported asset: "${raw}"`);
  }
  return resolved;
}

function assertPositiveFiniteAmount(amount: number, context: string): number {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${context} amount must be a positive finite number`);
  }
  return amount;
}

function formatDecimalAmount(amount: number): string {
  const raw = String(amount);
  if (!/[eE]/.test(raw)) {
    return raw;
  }
  const match = raw.match(/^(\d+(?:\.(\d+))?)[eE]([+-]?\d+)$/);
  if (!match) {
    return raw;
  }
  const fracLen = match[2]?.length ?? 0;
  const exp = Number(match[3]);
  if (exp < 0) {
    const decimals = Math.min(20, Math.abs(exp) + fracLen);
    return amount.toFixed(decimals).replace(/\.?0+$/, "");
  }
  return amount.toLocaleString("en-US", {
    useGrouping: false,
    maximumFractionDigits: 20,
  });
}

function resolveSplTokenMint(
  asset?: SupportedTransferAsset,
  splTokenMint?: string
): string | undefined {
  if (splTokenMint !== undefined) {
    return parsePublicKey(splTokenMint, "Solana Pay splTokenMint").toBase58();
  }
  if (asset === undefined) {
    return undefined;
  }
  const normalized = normalizeAsset(asset);
  if (normalized === "SOL") {
    return undefined;
  }
  return DEVNET_SPL_MINTS[normalized as SupportedSplAsset].mint;
}

/**
 * Builds a Solana Pay Transfer Request URI (`solana:<recipient>?...`).
 */
export function buildSolanaPayUri(params: SolanaPayUriParams): string {
  const recipient = parsePublicKey(
    params.recipient,
    "Solana Pay recipient"
  ).toBase58();
  const amount = assertPositiveFiniteAmount(params.amount, "Solana Pay");
  const splTokenMint = resolveSplTokenMint(params.asset, params.splTokenMint);

  const queryParts: string[] = [`amount=${formatDecimalAmount(amount)}`];

  if (splTokenMint) {
    queryParts.push(`spl-token=${splTokenMint}`);
  }

  if (params.reference !== undefined) {
    const refs = Array.isArray(params.reference)
      ? params.reference
      : [params.reference];
    for (const ref of refs) {
      const refKey = parsePublicKey(ref, "Solana Pay reference").toBase58();
      queryParts.push(`reference=${refKey}`);
    }
  }

  if (params.label !== undefined && params.label.length > 0) {
    queryParts.push(`label=${encodeURIComponent(params.label)}`);
  }
  if (params.message !== undefined && params.message.length > 0) {
    queryParts.push(`message=${encodeURIComponent(params.message)}`);
  }
  if (params.memo !== undefined && params.memo.length > 0) {
    queryParts.push(`memo=${encodeURIComponent(params.memo)}`);
  }

  return `solana:${recipient}?${queryParts.join("&")}`;
}

/**
 * Parses and validates a Solana Pay Transfer Request URI (`solana:<recipient>?...`).
 */
export function parseSolanaPayUri(uri: string): ParsedSolanaPayUri {
  const trimmed = typeof uri === "string" ? uri.trim() : "";
  if (!trimmed) {
    throw new Error("Invalid Solana Pay URI: empty URI");
  }
  if (!/^solana:/i.test(trimmed)) {
    throw new Error("Invalid Solana Pay URI: must start with 'solana:'");
  }
  if (/^solana:\/\//i.test(trimmed)) {
    throw new Error(
      "Invalid Solana Pay URI: authority '//' is not permitted in transfer requests"
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Solana Pay URI: malformed URL "${uri}"`);
  }

  if (parsedUrl.hash) {
    throw new Error("Invalid Solana Pay URI: fragments are not permitted");
  }

  const recipient = parsePublicKey(
    parsedUrl.pathname,
    "Solana Pay recipient"
  ).toBase58();

  const { searchParams } = parsedUrl;

  if (searchParams.getAll("amount").length > 1) {
    throw new Error("Invalid Solana Pay URI: duplicate amount parameter");
  }
  if (searchParams.getAll("spl-token").length > 1) {
    throw new Error("Invalid Solana Pay URI: duplicate spl-token parameter");
  }

  const result: ParsedSolanaPayUri = { recipient };

  if (searchParams.has("amount")) {
    const rawAmount = searchParams.get("amount") ?? "";
    if (!/^\d+(\.\d+)?$/.test(rawAmount)) {
      throw new Error(`Invalid Solana Pay URI amount: "${rawAmount}"`);
    }
    const parsedAmount = Number(rawAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new Error(
        `Invalid Solana Pay URI amount: must be positive, got "${rawAmount}"`
      );
    }
    result.amount = parsedAmount;
  }

  if (searchParams.has("spl-token")) {
    const rawMint = searchParams.get("spl-token") ?? "";
    result.splTokenMint = parsePublicKey(
      rawMint,
      "Solana Pay spl-token mint"
    ).toBase58();
  }

  const rawReferences = searchParams.getAll("reference");
  if (rawReferences.length > 0) {
    result.reference = rawReferences.map((ref) =>
      parsePublicKey(ref, "Solana Pay reference").toBase58()
    );
  }

  const label = searchParams.get("label");
  if (label !== null && label.length > 0) {
    result.label = label;
  }
  const message = searchParams.get("message");
  if (message !== null && message.length > 0) {
    result.message = message;
  }
  const memo = searchParams.get("memo");
  if (memo !== null && memo.length > 0) {
    result.memo = memo;
  }

  return result;
}

/**
 * Executes a scheduled SOL or SPL payout after enforcing optional permit checks
 * and returns payout metadata along with an optional Solana Pay receipt URI.
 */
export async function executeScheduledSplPayout(
  params: ExecuteScheduledSplPayoutParams
): Promise<ScheduledSplPayoutResult> {
  const ownerAddress = parsePublicKey(
    params.ownerAddress,
    "payout ownerAddress"
  ).toBase58();
  const recipientAddress = parsePublicKey(
    params.recipientAddress,
    "payout recipientAddress"
  ).toBase58();
  const asset = normalizeAsset(params.asset);
  const amount = assertPositiveFiniteAmount(params.amount, "Scheduled payout");

  if (typeof params.transferAsset !== "function") {
    throw new Error("Scheduled payout requires a transferAsset executor");
  }

  if (params.checkPermit) {
    const permitOutcome = await params.checkPermit({
      ownerAddress,
      recipientAddress,
      asset,
      amount,
    });
    if (!permitOutcome || !permitOutcome.allowed) {
      throw new Error(
        permitOutcome?.reason || "Scheduled SPL payout blocked by permit policy"
      );
    }
  }

  const transferOutcome = await params.transferAsset({
    ownerAddress,
    recipientAddress,
    asset,
    amount,
    memo: params.memo,
  });

  if (!transferOutcome || transferOutcome.success === false || !transferOutcome.txSignature) {
    throw new Error("Scheduled SPL payout transfer failed without signature");
  }

  const resolvedMint =
    transferOutcome.mint ??
    (asset !== "SOL" ? DEVNET_SPL_MINTS[asset as SupportedSplAsset].mint : undefined);
  const resolvedAmount = transferOutcome.amount ?? amount;
  const explorerUrl =
    transferOutcome.explorerUrl ??
    `https://explorer.solana.com/tx/${transferOutcome.txSignature}?cluster=devnet`;

  const result: ScheduledSplPayoutResult = {
    success: true,
    ownerAddress,
    recipientAddress,
    asset,
    mint: resolvedMint,
    amount: resolvedAmount,
    txSignature: transferOutcome.txSignature,
    explorerUrl,
    executedAt: new Date().toISOString(),
  };

  if (params.includeReceiptUri !== false) {
    result.solanaPayReceiptUri = buildSolanaPayUri({
      recipient: recipientAddress,
      amount: resolvedAmount,
      asset,
      splTokenMint: resolvedMint,
      reference: params.reference,
      label: params.label ?? "Treasol Scheduled Payout",
      message: params.message,
      memo: params.memo ?? `tx:${transferOutcome.txSignature}`,
    });
  }

  return result;
}
