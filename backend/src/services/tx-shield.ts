import { Connection, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { DEVNET_SPL_MINTS } from "./wallet-transfer.js";

export type TxRiskSeverity = "info" | "warning" | "high";
export type TxRiskLevel = "low" | "medium" | "high";

export interface TxRiskWarning {
  code: string;
  severity: TxRiskSeverity;
  title: string;
  message: string;
}

export interface TxSimulationSummary {
  simulated: boolean;
  summary: string;
  balanceChanges: string[];
  unitsConsumed?: number | null;
  logs?: string[];
  err?: string | null;
}

export interface TxShieldReport {
  riskLevel: TxRiskLevel;
  warnings: TxRiskWarning[];
  simulationSummary: TxSimulationSummary;
}

export interface TxSolanaSimulationResult {
  simulated: boolean;
  unitsConsumed: number | null;
  logs: string[];
  err: string | null;
}

export interface AssessPendingActionInput {
  tool: string;
  args: Record<string, any>;
  ownerAddress?: string;
  agentAddress?: string;
  priceImpactPct?: number;
  estimatedBalanceChanges?: string[];
}

const KNOWN_ASSET_SYMBOLS = new Set([
  "SOL",
  "BTC",
  "ETH",
  "USDC",
  "DUSDC",
  "DRAY",
  "USDP",
]);

const KNOWN_MINTS = new Set<string>([
  DEVNET_SPL_MINTS.USDC.mint,
  DEVNET_SPL_MINTS.dUSDC.mint,
  DEVNET_SPL_MINTS.dRAY.mint,
  DEVNET_SPL_MINTS.USDP.mint,
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
]);

const ASSET_ARG_KEYS = [
  "asset",
  "targetAsset",
  "inputToken",
  "outputToken",
  "mint",
  "inputMint",
  "outputMint",
  "tokenMint",
] as const;

const CREDIT_PACKAGE_SOL: Record<string, { credits: number; sol: number }> = {
  starter: { credits: 50, sol: 0.01 },
  trader: { credits: 200, sol: 0.03 },
  pro: { credits: 1000, sol: 0.1 },
};

function parseFiniteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isBase58MintLike(value: string): boolean {
  return value.length >= 32 && value.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(value);
}

function tryParsePublicKey(value: string): PublicKey | null {
  if (!value) return null;
  try {
    return new PublicKey(value);
  } catch {
    return null;
  }
}

function formatSimulationError(err: unknown): string | null {
  if (err === undefined || err === null) return null;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Evaluates pending agent actions for transaction risk and runs pre-sign RPC simulations.
 */
export class TxShieldService {
  private connection: Connection;

  constructor(opts?: { connection?: Connection; rpcUrl?: string }) {
    this.connection =
      opts?.connection ||
      new Connection(
        opts?.rpcUrl || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
        {
          commitment: "confirmed",
          disableRetryOnRateLimit: true,
        }
      );
  }

  assessPendingAction(input: AssessPendingActionInput): TxShieldReport {
    const args = input.args ?? {};
    const warnings: TxRiskWarning[] = [];

    this.checkAssetsAndMints(args, warnings);
    this.checkSlippage(args, warnings);
    this.checkPriceImpact(input.priceImpactPct ?? args.priceImpactPct, warnings);
    this.checkTransferDestination(input.tool, args, input.ownerAddress, warnings);
    this.checkPerpLeverage(input.tool, args, warnings);

    const riskLevel = this.computeRiskLevel(warnings);
    const ownerAddress =
      input.ownerAddress ?? (typeof args.ownerAddress === "string" ? args.ownerAddress : undefined);

    const balanceChanges =
      input.estimatedBalanceChanges && input.estimatedBalanceChanges.length > 0
        ? [...input.estimatedBalanceChanges]
        : this.estimateBalanceChanges(input.tool, args, ownerAddress, input.agentAddress);

    return {
      riskLevel,
      warnings,
      simulationSummary: {
        simulated: false,
        summary: this.buildReadableSummary(input.tool, args, ownerAddress),
        balanceChanges,
      },
    };
  }

  async simulateSolanaTransaction(
    tx: Transaction | VersionedTransaction
  ): Promise<TxSolanaSimulationResult> {
    try {
      const response =
        tx instanceof VersionedTransaction
          ? await this.connection.simulateTransaction(tx, { sigVerify: false })
          : await this.connection.simulateTransaction(tx);

      const value = response?.value;
      return {
        simulated: true,
        unitsConsumed: typeof value?.unitsConsumed === "number" ? value.unitsConsumed : null,
        logs: Array.isArray(value?.logs) ? value.logs : [],
        err: formatSimulationError(value?.err),
      };
    } catch (err) {
      return {
        simulated: false,
        unitsConsumed: null,
        logs: [],
        err: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private checkAssetsAndMints(args: Record<string, any>, warnings: TxRiskWarning[]): void {
    const seenUnknown = new Set<string>();

    for (const key of ASSET_ARG_KEYS) {
      const raw = args[key];
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;

      if (KNOWN_ASSET_SYMBOLS.has(trimmed.toUpperCase()) || KNOWN_MINTS.has(trimmed)) {
        continue;
      }

      const dedupeKey = isBase58MintLike(trimmed) ? trimmed : trimmed.toUpperCase();
      if (seenUnknown.has(dedupeKey)) continue;
      seenUnknown.add(dedupeKey);

      const mintLike = isBase58MintLike(trimmed);
      warnings.push({
        code: "UNVERIFIED_ASSET",
        severity: mintLike ? "high" : "warning",
        title: "Unverified Asset or Mint",
        message: `Asset "${trimmed}" is not in the verified Devnet/Solana allowlist (SOL, BTC, ETH, USDC, dUSDC, dRAY, USDP). Verify the mint address before signing.`,
      });
    }
  }

  private checkSlippage(args: Record<string, any>, warnings: TxRiskWarning[]): void {
    const slippageBps = parseFiniteNumber(args.slippageBps ?? args.maxSlippageBps);
    if (slippageBps === undefined) return;

    if (slippageBps > 300) {
      warnings.push({
        code: "EXTREME_SLIPPAGE",
        severity: "high",
        title: "Extreme Slippage Tolerance",
        message: `Slippage tolerance is ${slippageBps} bps (${(slippageBps / 100).toFixed(2)}%), exceeding the 300 bps (3.00%) safety limit.`,
      });
    } else if (slippageBps > 100) {
      warnings.push({
        code: "HIGH_SLIPPAGE",
        severity: "warning",
        title: "High Slippage Tolerance",
        message: `Slippage tolerance is ${slippageBps} bps (${(slippageBps / 100).toFixed(2)}%), above the 100 bps (1.00%) threshold.`,
      });
    }
  }

  private checkPriceImpact(rawImpact: unknown, warnings: TxRiskWarning[]): void {
    const priceImpactPct = parseFiniteNumber(rawImpact);
    if (priceImpactPct === undefined) return;

    if (priceImpactPct > 3) {
      warnings.push({
        code: "HIGH_PRICE_IMPACT",
        severity: "high",
        title: "Severe Price Impact",
        message: `Estimated price impact is ${priceImpactPct.toFixed(2)}%, exceeding 3.00% and risking substantial execution loss.`,
      });
    } else if (priceImpactPct > 1) {
      warnings.push({
        code: "HIGH_PRICE_IMPACT",
        severity: "warning",
        title: "Elevated Price Impact",
        message: `Estimated price impact is ${priceImpactPct.toFixed(2)}%, above the 1.00% liquidity threshold.`,
      });
    }
  }

  private checkTransferDestination(
    tool: string,
    args: Record<string, any>,
    ownerInput: string | undefined,
    warnings: TxRiskWarning[]
  ): void {
    if (tool !== "transfer_token") return;

    const rawOwner =
      ownerInput ?? (typeof args.ownerAddress === "string" ? args.ownerAddress : undefined);
    const ownerAddress = rawOwner?.trim();
    const rawDest =
      typeof args.destinationAddress === "string" ? args.destinationAddress.trim() : "";

    if (!rawDest) {
      warnings.push({
        code: "INVALID_DESTINATION",
        severity: "high",
        title: "Missing Destination Address",
        message: "Destination Solana public key is required for transfer_token.",
      });
      return;
    }

    if (rawDest.toUpperCase() === "MAIN_WALLET") {
      if (!ownerAddress || !tryParsePublicKey(ownerAddress)) {
        warnings.push({
          code: "INVALID_DESTINATION",
          severity: "high",
          title: "Invalid Main Wallet Address",
          message: "MAIN_WALLET withdrawal requires a valid base58 ownerAddress.",
        });
      }
      return;
    }

    const destPubkey = tryParsePublicKey(rawDest);
    if (!destPubkey) {
      warnings.push({
        code: "INVALID_DESTINATION",
        severity: "high",
        title: "Invalid Destination Public Key",
        message: `Destination "${rawDest}" is not a valid base58 Solana public key.`,
      });
      return;
    }

    const normalizedDest = destPubkey.toBase58();
    const normalizedOwner = ownerAddress ? tryParsePublicKey(ownerAddress)?.toBase58() ?? ownerAddress : undefined;

    if (!normalizedOwner || normalizedDest !== normalizedOwner) {
      warnings.push({
        code: "EXTERNAL_TRANSFER",
        severity: "warning",
        title: "External Wallet Transfer",
        message: `Destination ${normalizedDest} differs from your connected main wallet${normalizedOwner ? ` (${normalizedOwner})` : ""}. Funds will leave your main/agent custody and cannot be reversed once confirmed.`,
      });
    }
  }

  private checkPerpLeverage(
    tool: string,
    args: Record<string, any>,
    warnings: TxRiskWarning[]
  ): void {
    const actionType = String(args.entryActionType ?? args.actionType ?? "");
    const isPerpTool = tool === "execute_perp_order" || actionType.startsWith("perp");
    const leverage = parseFiniteNumber(args.leverage);
    if (leverage === undefined || (!isPerpTool && args.leverage === undefined)) return;

    if (leverage > 2) {
      warnings.push({
        code: "MAX_LEVERAGE_2X",
        severity: "warning",
        title: "Leverage Exceeds 2x Cap",
        message: `Requested ${leverage}x leverage exceeds the 2x safety cap and will be clamped to 2x.`,
      });
    } else if (leverage >= 2) {
      warnings.push({
        code: "MAX_LEVERAGE_2X",
        severity: "info",
        title: "Maximum 2x Leverage Active",
        message: `Perpetual order uses ${leverage}x leverage (maximum allowed safety cap on Pacifica Testnet).`,
      });
    }
  }

  private computeRiskLevel(warnings: TxRiskWarning[]): TxRiskLevel {
    if (warnings.some((w) => w.severity === "high")) return "high";
    if (warnings.some((w) => w.severity === "warning")) return "medium";
    return "low";
  }

  private buildReadableSummary(
    tool: string,
    args: Record<string, any>,
    ownerAddress?: string
  ): string {
    if (tool === "execute_spot_trade") {
      const side = String(args.side || "buy").toUpperCase();
      const asset = String(args.asset || args.outputToken || "SOL");
      const inputToken = String(args.inputToken || (side === "SELL" ? asset : "USDC"));
      const outputToken = String(args.outputToken || (side === "SELL" ? "USDC" : asset));
      const sizeLabel = args.swapAll
        ? `ALL ${inputToken}`
        : args.amountToken != null
          ? `${args.amountToken} ${inputToken}`
          : `$${args.amountUsd ?? 50} ${inputToken}`;
      const slippageBps = parseFiniteNumber(args.slippageBps) ?? 50;
      return `Spot swap ${sizeLabel} -> ${outputToken} (max slippage ${slippageBps} bps)`;
    }

    if (tool === "execute_perp_order") {
      const side = String(args.side || "long").toUpperCase();
      const asset = String(args.asset || "SOL");
      const amountUsd = args.amountUsd ?? 50;
      const leverage = parseFiniteNumber(args.leverage) ?? 2;
      if (side === "CLOSE") {
        return `Close ${asset} perpetual position on Pacifica Testnet`;
      }
      return `Perp ${side} $${amountUsd} USDP ${asset} at ${leverage}x leverage`;
    }

    if (tool === "transfer_token") {
      const asset = String(args.asset || "SOL");
      const rawDest = String(args.destinationAddress || "");
      const destLabel =
        rawDest.toUpperCase() === "MAIN_WALLET"
          ? ownerAddress || "MAIN_WALLET"
          : rawDest || "unknown";
      const amountLabel = args.sendAll ? `ALL ${asset}` : `${args.amountToken ?? 0} ${asset}`;
      return `Transfer ${amountLabel} to ${destLabel}`;
    }

    if (tool === "buy_ai_credits") {
      const pkg = CREDIT_PACKAGE_SOL[String(args.packageId || "starter")] ?? CREDIT_PACKAGE_SOL.starter;
      const credits = args.credits ?? pkg.credits;
      return `Purchase ${credits} AI Credits for ${pkg.sol} SOL`;
    }

    if (tool === "mint_testnet_usdp") {
      const amountUsdp = Math.min(5000, Math.max(1, Number(args.amountUsdp) || 500));
      return `Mint & deposit +${amountUsdp} Testnet USDP to Pacifica margin`;
    }

    return `Execute pending action: ${tool}`;
  }

  private estimateBalanceChanges(
    tool: string,
    args: Record<string, any>,
    ownerAddress?: string,
    agentAddress?: string
  ): string[] {
    if (tool === "execute_spot_trade") {
      const side = String(args.side || "buy").toUpperCase();
      const asset = String(args.asset || args.outputToken || "SOL");
      const inputToken = String(args.inputToken || (side === "SELL" ? asset : "USDC"));
      const outputToken = String(args.outputToken || (side === "SELL" ? "USDC" : asset));
      const spent = args.swapAll
        ? `ALL ${inputToken}`
        : args.amountToken != null
          ? `${args.amountToken} ${inputToken}`
          : `$${args.amountUsd ?? 50} ${inputToken}`;
      return [`-${spent}`, `+estimated ${outputToken}`];
    }

    if (tool === "execute_perp_order") {
      const side = String(args.side || "long").toUpperCase();
      const asset = String(args.asset || "SOL");
      if (side === "CLOSE") {
        return [`Close ${asset}-PERP position`, "+/- realized PnL in USDP"];
      }
      const amountUsd = args.amountUsd ?? 50;
      const leverage = parseFiniteNumber(args.leverage) ?? 2;
      return [`-${amountUsd} USDP margin (${leverage}x ${side} ${asset})`];
    }

    if (tool === "transfer_token") {
      const asset = String(args.asset || "SOL");
      const amount = args.sendAll ? `ALL ${asset}` : `${args.amountToken ?? 0} ${asset}`;
      const fromLabel = agentAddress ? `agent ${agentAddress.slice(0, 6)}...` : "agent wallet";
      const rawDest = String(args.destinationAddress || "");
      const toLabel =
        rawDest.toUpperCase() === "MAIN_WALLET"
          ? ownerAddress
            ? `main wallet ${ownerAddress.slice(0, 6)}...`
            : "main wallet"
          : rawDest || "unknown destination";
      return [`-${amount} (${fromLabel} -> ${toLabel})`];
    }

    if (tool === "buy_ai_credits") {
      const pkg = CREDIT_PACKAGE_SOL[String(args.packageId || "starter")] ?? CREDIT_PACKAGE_SOL.starter;
      const credits = args.credits ?? pkg.credits;
      return [`-${pkg.sol} SOL`, `+${credits} AI Credits`];
    }

    if (tool === "mint_testnet_usdp") {
      const amountUsdp = Math.min(5000, Math.max(1, Number(args.amountUsdp) || 500));
      return [`+${amountUsdp} Testnet USDP (Pacifica Testnet Margin)`, "~0.00001 SOL network gas"];
    }

    return [];
  }
}
