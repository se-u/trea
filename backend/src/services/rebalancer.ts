import type { Keypair } from "@solana/web3.js";
import type { SpotSwapParams, SpotSwapResult } from "./raydium-client.js";

const CANONICAL_ASSET_KEYS: Record<string, string> = {
  SOL: "SOL",
  WSOL: "SOL",
  DUSDC: "dUSDC",
  USDC: "USDC",
  DRAY: "dRAY",
};

const DEFAULT_STABLE_PRICES_USD: Record<string, number> = {
  dUSDC: 1,
  USDC: 1,
};

export interface PortfolioAssetHolding {
  asset: string;
  balance: number;
  priceUsd: number;
  valueUsd: number;
  currentWeightPct: number;
  targetWeightPct: number;
  driftPct: number;
  deltaUsd: number;
}

export interface PortfolioSnapshot {
  totalValueUsd: number;
  assets: Record<string, PortfolioAssetHolding>;
  currentWeightsPct: Record<string, number>;
  targetWeightsPct: Record<string, number>;
  driftsPct: Record<string, number>;
  maxDriftPct: number;
}

export interface RebalanceTradeLeg {
  side: "sell" | "buy";
  asset: string;
  inputToken: string;
  outputToken: string;
  amountUsd: number;
  estimatedInputAmount: number;
  estimatedOutputAmount: number;
  maxSlippageBps: number;
  currentWeightPct: number;
  targetWeightPct: number;
  driftPct: number;
}

export interface RebalancePlan {
  shouldRebalance: boolean;
  reason: string;
  quoteToken: string;
  snapshot: PortfolioSnapshot;
  driftThresholdPct: number;
  maxSlippageBps: number;
  minTradeUsd: number;
  totalTradeUsd: number;
  legs: RebalanceTradeLeg[];
}

export interface ComputeRebalancePlanInput {
  balances: Record<string, number>;
  pricesUsd: Record<string, number>;
  targetWeights: Record<string, number>;
  driftThresholdPct?: number;
  maxSlippageBps?: number;
  minTradeUsd?: number;
}

export interface PermitCheckResult {
  allowed: boolean;
  effectiveSlippageBps?: number;
  reason?: string;
}

export type RebalancePermitChecker = (
  ownerAddress: string,
  amountUsd: number,
  requestedSlippageBps?: number
) => PermitCheckResult | Promise<PermitCheckResult>;

export type RebalanceSpotTradeExecutor = (
  params: SpotSwapParams
) => Promise<SpotSwapResult>;

export interface ExecuteRebalancePlanInput {
  ownerAddress: string;
  plan: RebalancePlan;
  executeLive?: boolean;
  maxDailyBudgetUsd?: number;
  signerKeypair?: Keypair;
  checkPermit?: RebalancePermitChecker;
  executeSpotTrade: RebalanceSpotTradeExecutor;
}

export interface RebalanceLegExecutionResult {
  leg: RebalanceTradeLeg;
  success: boolean;
  trade?: SpotSwapResult;
  error?: string;
}

export interface RebalanceExecutionSummary {
  executed: boolean;
  skipped: boolean;
  blockedByPermit: boolean;
  mode: "live" | "paper";
  ownerAddress: string;
  reason: string;
  totalPlannedUsd: number;
  totalExecutedUsd: number;
  legsAttempted: number;
  legsSucceeded: number;
  legsFailed: number;
  effectiveSlippageBps: number;
  legResults: RebalanceLegExecutionResult[];
}

function normalizeAssetKey(rawKey: string): string {
  const cleaned = rawKey.trim().replace(/-PERP$/i, "");
  const upper = cleaned.toUpperCase();
  return CANONICAL_ASSET_KEYS[upper] ?? upper;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(2));
}

function roundPct(value: number): number {
  return Number(value.toFixed(4));
}

function roundToken(value: number): number {
  return Number(value.toFixed(6));
}

function clampSlippageBps(slippageBps: number): number {
  if (!Number.isFinite(slippageBps)) return 50;
  return Math.min(Math.max(Math.round(slippageBps), 5), 500);
}

function normalizeTargetWeights(rawWeights: Record<string, number>): Record<string, number> {
  const entries = Object.entries(rawWeights);
  if (entries.length === 0) {
    throw new Error("targetWeights must contain at least one asset");
  }

  const summedByAsset: Record<string, number> = {};
  let totalWeight = 0;

  for (const [rawKey, weight] of entries) {
    const asset = normalizeAssetKey(rawKey);
    if (!asset) {
      throw new Error("targetWeights contains an empty asset symbol");
    }
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
      throw new Error(`Invalid target weight for ${asset}: must be a finite non-negative number`);
    }
    summedByAsset[asset] = (summedByAsset[asset] ?? 0) + weight;
    totalWeight += weight;
  }

  if (totalWeight <= 0) {
    throw new Error("targetWeights must sum to a positive value greater than 0");
  }

  const normalized: Record<string, number> = {};
  for (const [asset, weight] of Object.entries(summedByAsset)) {
    normalized[asset] = (weight / totalWeight) * 100;
  }
  return normalized;
}

function resolveQuoteToken(assetKeys: string[]): string {
  if (assetKeys.includes("dUSDC")) return "dUSDC";
  if (assetKeys.includes("USDC")) return "USDC";
  if (assetKeys.includes("SOL")) return "SOL";
  return "dUSDC";
}

export class PortfolioRebalancer {
  computePlan(input: ComputeRebalancePlanInput): RebalancePlan {
    const driftThresholdPct =
      input.driftThresholdPct !== undefined && Number.isFinite(input.driftThresholdPct)
        ? Math.max(0, input.driftThresholdPct)
        : 5;
    const maxSlippageBps = clampSlippageBps(input.maxSlippageBps ?? 50);
    const minTradeUsd =
      input.minTradeUsd !== undefined && Number.isFinite(input.minTradeUsd)
        ? Math.max(0, input.minTradeUsd)
        : 1;

    const targetWeightsPctRaw = normalizeTargetWeights(input.targetWeights);

    const normalizedBalances: Record<string, number> = {};
    for (const [rawKey, amount] of Object.entries(input.balances || {})) {
      const asset = normalizeAssetKey(rawKey);
      if (!asset || typeof amount !== "number" || !Number.isFinite(amount)) continue;
      normalizedBalances[asset] = (normalizedBalances[asset] ?? 0) + Math.max(0, amount);
    }

    const normalizedPrices: Record<string, number> = { ...DEFAULT_STABLE_PRICES_USD };
    for (const [rawKey, price] of Object.entries(input.pricesUsd || {})) {
      const asset = normalizeAssetKey(rawKey);
      if (!asset || typeof price !== "number" || !Number.isFinite(price) || price <= 0) continue;
      normalizedPrices[asset] = price;
    }

    const assetKeys = Array.from(
      new Set([...Object.keys(targetWeightsPctRaw), ...Object.keys(normalizedBalances)])
    ).sort();
    const quoteToken = resolveQuoteToken(assetKeys);

    let totalValueUsd = 0;
    const rawValues: Record<string, number> = {};
    for (const asset of assetKeys) {
      const balance = normalizedBalances[asset] ?? 0;
      const priceUsd = normalizedPrices[asset] ?? 0;
      const valueUsd = balance * priceUsd;
      rawValues[asset] = valueUsd;
      totalValueUsd += valueUsd;
    }

    const assets: Record<string, PortfolioAssetHolding> = {};
    const currentWeightsPct: Record<string, number> = {};
    const targetWeightsPct: Record<string, number> = {};
    const driftsPct: Record<string, number> = {};

    if (totalValueUsd <= 0) {
      for (const asset of assetKeys) {
        const targetPct = roundPct(targetWeightsPctRaw[asset] ?? 0);
        assets[asset] = {
          asset,
          balance: normalizedBalances[asset] ?? 0,
          priceUsd: normalizedPrices[asset] ?? 0,
          valueUsd: 0,
          currentWeightPct: 0,
          targetWeightPct: targetPct,
          driftPct: roundPct(-targetPct),
          deltaUsd: 0,
        };
        currentWeightsPct[asset] = 0;
        targetWeightsPct[asset] = targetPct;
        driftsPct[asset] = roundPct(-targetPct);
      }

      return {
        shouldRebalance: false,
        reason: "Portfolio total value is <= 0; nothing to rebalance",
        quoteToken,
        snapshot: {
          totalValueUsd: 0,
          assets,
          currentWeightsPct,
          targetWeightsPct,
          driftsPct,
          maxDriftPct: 0,
        },
        driftThresholdPct,
        maxSlippageBps,
        minTradeUsd,
        totalTradeUsd: 0,
        legs: [],
      };
    }

    for (const asset of assetKeys) {
      const targetWeight = targetWeightsPctRaw[asset] ?? 0;
      const balance = normalizedBalances[asset] ?? 0;
      const priceUsd = normalizedPrices[asset] ?? 0;
      if ((targetWeight > 0 || balance > 0) && priceUsd <= 0) {
        throw new Error(`Missing or non-positive USD price for asset ${asset}`);
      }
    }

    let rawMaxDriftPct = 0;
    for (const asset of assetKeys) {
      const balance = normalizedBalances[asset] ?? 0;
      const priceUsd = normalizedPrices[asset] ?? 0;
      const valueUsd = rawValues[asset] ?? 0;
      const currentWeight = (valueUsd / totalValueUsd) * 100;
      const targetWeight = targetWeightsPctRaw[asset] ?? 0;
      const drift = currentWeight - targetWeight;
      const targetValueUsd = (targetWeight / 100) * totalValueUsd;
      const deltaUsd = targetValueUsd - valueUsd;

      rawMaxDriftPct = Math.max(rawMaxDriftPct, Math.abs(drift));

      const roundedCurrent = roundPct(currentWeight);
      const roundedTarget = roundPct(targetWeight);
      const roundedDrift = roundPct(drift);

      assets[asset] = {
        asset,
        balance: roundToken(balance),
        priceUsd,
        valueUsd: roundUsd(valueUsd),
        currentWeightPct: roundedCurrent,
        targetWeightPct: roundedTarget,
        driftPct: roundedDrift,
        deltaUsd: roundUsd(deltaUsd),
      };
      currentWeightsPct[asset] = roundedCurrent;
      targetWeightsPct[asset] = roundedTarget;
      driftsPct[asset] = roundedDrift;
    }

    const snapshot: PortfolioSnapshot = {
      totalValueUsd: roundUsd(totalValueUsd),
      assets,
      currentWeightsPct,
      targetWeightsPct,
      driftsPct,
      maxDriftPct: roundPct(rawMaxDriftPct),
    };

    if (rawMaxDriftPct < driftThresholdPct) {
      return {
        shouldRebalance: false,
        reason: `Max portfolio drift ${snapshot.maxDriftPct.toFixed(2)}% is below threshold ${driftThresholdPct.toFixed(2)}%`,
        quoteToken,
        snapshot,
        driftThresholdPct,
        maxSlippageBps,
        minTradeUsd,
        totalTradeUsd: 0,
        legs: [],
      };
    }

    const quotePriceUsd = normalizedPrices[quoteToken] ?? 1;
    const sellLegs: RebalanceTradeLeg[] = [];

    for (const asset of assetKeys) {
      if (asset === quoteToken) continue;
      const holding = assets[asset];
      const rawDeltaUsd = ((targetWeightsPctRaw[asset] ?? 0) / 100) * totalValueUsd - (rawValues[asset] ?? 0);
      if (rawDeltaUsd >= 0) continue;

      const maxSellableUsd = rawValues[asset] ?? 0;
      const sellUsd = roundUsd(Math.min(Math.abs(rawDeltaUsd), maxSellableUsd));
      if (sellUsd < minTradeUsd || sellUsd <= 0) continue;

      const rawBalance = normalizedBalances[asset] ?? 0;
      const inputTokens = roundToken(Math.min(rawBalance, sellUsd / holding.priceUsd));
      if (inputTokens <= 0) continue;

      sellLegs.push({
        side: "sell",
        asset,
        inputToken: asset,
        outputToken: quoteToken,
        amountUsd: sellUsd,
        estimatedInputAmount: inputTokens,
        estimatedOutputAmount: roundToken(sellUsd / quotePriceUsd),
        maxSlippageBps,
        currentWeightPct: holding.currentWeightPct,
        targetWeightPct: holding.targetWeightPct,
        driftPct: holding.driftPct,
      });
    }

    sellLegs.sort((a, b) => b.amountUsd - a.amountUsd || a.asset.localeCompare(b.asset));

    const totalSellUsd = sellLegs.reduce((sum, leg) => sum + leg.amountUsd, 0);
    const currentQuoteUsd = rawValues[quoteToken] ?? 0;
    const targetQuoteUsd = ((targetWeightsPctRaw[quoteToken] ?? 0) / 100) * totalValueUsd;
    const availableQuoteAfterSells = currentQuoteUsd + totalSellUsd;
    // Keep target quote reserve intact while capping buys to physical quote proceeds.
    let spendableQuoteUsd = Math.max(
      0,
      Math.min(availableQuoteAfterSells, availableQuoteAfterSells - targetQuoteUsd)
    );

    const buyCandidates: Array<{ asset: string; desiredUsd: number; holding: PortfolioAssetHolding }> = [];
    let totalDesiredBuyUsd = 0;

    for (const asset of assetKeys) {
      if (asset === quoteToken) continue;
      const holding = assets[asset];
      const rawDeltaUsd = ((targetWeightsPctRaw[asset] ?? 0) / 100) * totalValueUsd - (rawValues[asset] ?? 0);
      if (rawDeltaUsd <= 0) continue;
      buyCandidates.push({ asset, desiredUsd: rawDeltaUsd, holding });
      totalDesiredBuyUsd += rawDeltaUsd;
    }

    const buyLegs: RebalanceTradeLeg[] = [];
    if (totalDesiredBuyUsd > 0 && spendableQuoteUsd >= minTradeUsd) {
      const scale = totalDesiredBuyUsd > spendableQuoteUsd ? spendableQuoteUsd / totalDesiredBuyUsd : 1;

      for (const candidate of buyCandidates) {
        const scaledUsd = Math.min(candidate.desiredUsd * scale, spendableQuoteUsd);
        const buyUsd = roundUsd(scaledUsd);
        if (buyUsd < minTradeUsd || buyUsd <= 0) continue;

        spendableQuoteUsd = Math.max(0, roundUsd(spendableQuoteUsd - buyUsd));

        buyLegs.push({
          side: "buy",
          asset: candidate.asset,
          inputToken: quoteToken,
          outputToken: candidate.asset,
          amountUsd: buyUsd,
          estimatedInputAmount: roundToken(buyUsd / quotePriceUsd),
          estimatedOutputAmount: roundToken(buyUsd / candidate.holding.priceUsd),
          maxSlippageBps,
          currentWeightPct: candidate.holding.currentWeightPct,
          targetWeightPct: candidate.holding.targetWeightPct,
          driftPct: candidate.holding.driftPct,
        });
      }
    }

    buyLegs.sort((a, b) => b.amountUsd - a.amountUsd || a.asset.localeCompare(b.asset));

    const legs = [...sellLegs, ...buyLegs];
    const totalTradeUsd = roundUsd(legs.reduce((sum, leg) => sum + leg.amountUsd, 0));

    if (legs.length === 0) {
      return {
        shouldRebalance: false,
        reason: `Drift ${snapshot.maxDriftPct.toFixed(2)}% >= ${driftThresholdPct.toFixed(2)}%, but all rebalance legs are below minimum trade size ($${minTradeUsd.toFixed(2)})`,
        quoteToken,
        snapshot,
        driftThresholdPct,
        maxSlippageBps,
        minTradeUsd,
        totalTradeUsd: 0,
        legs: [],
      };
    }

    return {
      shouldRebalance: true,
      reason: `Max drift ${snapshot.maxDriftPct.toFixed(2)}% meets/exceeds threshold ${driftThresholdPct.toFixed(2)}% (${legs.length} leg${legs.length === 1 ? "" : "s"})`,
      quoteToken,
      snapshot,
      driftThresholdPct,
      maxSlippageBps,
      minTradeUsd,
      totalTradeUsd,
      legs,
    };
  }

  async executePlan(input: ExecuteRebalancePlanInput): Promise<RebalanceExecutionSummary> {
    const mode: "live" | "paper" = input.executeLive ? "live" : "paper";
    const { ownerAddress, plan } = input;

    if (!plan.shouldRebalance || plan.legs.length === 0) {
      return {
        executed: false,
        skipped: true,
        blockedByPermit: false,
        mode,
        ownerAddress,
        reason: plan.reason || "Rebalance not required",
        totalPlannedUsd: plan.totalTradeUsd,
        totalExecutedUsd: 0,
        legsAttempted: 0,
        legsSucceeded: 0,
        legsFailed: 0,
        effectiveSlippageBps: plan.maxSlippageBps,
        legResults: [],
      };
    }

    let effectiveSlippageBps = plan.maxSlippageBps;

    if (input.checkPermit) {
      const permitResult = await input.checkPermit(
        ownerAddress,
        plan.totalTradeUsd,
        plan.maxSlippageBps
      );
      if (permitResult.effectiveSlippageBps !== undefined) {
        effectiveSlippageBps = clampSlippageBps(permitResult.effectiveSlippageBps);
      }
      if (!permitResult.allowed) {
        return {
          executed: false,
          skipped: true,
          blockedByPermit: true,
          mode,
          ownerAddress,
          reason: permitResult.reason || "Blocked by permit spending or slippage limits",
          totalPlannedUsd: plan.totalTradeUsd,
          totalExecutedUsd: 0,
          legsAttempted: 0,
          legsSucceeded: 0,
          legsFailed: 0,
          effectiveSlippageBps,
          legResults: [],
        };
      }
    }

    if (
      input.maxDailyBudgetUsd !== undefined &&
      Number.isFinite(input.maxDailyBudgetUsd) &&
      plan.totalTradeUsd > input.maxDailyBudgetUsd
    ) {
      return {
        executed: false,
        skipped: true,
        blockedByPermit: false,
        mode,
        ownerAddress,
        reason: `Rebalance total $${plan.totalTradeUsd.toFixed(2)} exceeds maxDailyBudgetUsd ($${input.maxDailyBudgetUsd.toFixed(2)})`,
        totalPlannedUsd: plan.totalTradeUsd,
        totalExecutedUsd: 0,
        legsAttempted: 0,
        legsSucceeded: 0,
        legsFailed: 0,
        effectiveSlippageBps,
        legResults: [],
      };
    }

    const legResults: RebalanceLegExecutionResult[] = [];
    let totalExecutedUsd = 0;
    let legsSucceeded = 0;
    let legsFailed = 0;

    for (const leg of plan.legs) {
      try {
        const trade = await input.executeSpotTrade({
          side: leg.side,
          asset: leg.asset,
          amountUsd: leg.amountUsd,
          amountToken: leg.estimatedInputAmount,
          inputToken: leg.inputToken,
          outputToken: leg.outputToken,
          slippageBps: effectiveSlippageBps,
          executeLive: Boolean(input.executeLive),
          ...(input.signerKeypair ? { signerKeypair: input.signerKeypair } : {}),
        });

        if (!trade.success) {
          legsFailed += 1;
          legResults.push({
            leg,
            success: false,
            trade,
            error: trade.note || "Spot swap returned success=false",
          });
          break;
        }

        legsSucceeded += 1;
        totalExecutedUsd = roundUsd(totalExecutedUsd + (Number.isFinite(trade.amountUsd) ? trade.amountUsd : leg.amountUsd));
        legResults.push({
          leg,
          success: true,
          trade,
        });
      } catch (err) {
        legsFailed += 1;
        legResults.push({
          leg,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        });
        break;
      }
    }

    const legsAttempted = legResults.length;
    const executed = legsSucceeded > 0;
    let reason: string;
    if (legsFailed === 0) {
      reason = `Rebalance completed (${legsSucceeded}/${plan.legs.length} legs executed, $${totalExecutedUsd.toFixed(2)})`;
    } else {
      const lastError = legResults[legResults.length - 1]?.error || "Leg execution failed";
      reason = `Rebalance stopped after leg failure (${legsSucceeded}/${plan.legs.length} succeeded): ${lastError}`;
    }

    return {
      executed,
      skipped: false,
      blockedByPermit: false,
      mode,
      ownerAddress,
      reason,
      totalPlannedUsd: plan.totalTradeUsd,
      totalExecutedUsd,
      legsAttempted,
      legsSucceeded,
      legsFailed,
      effectiveSlippageBps,
      legResults,
    };
  }
}
