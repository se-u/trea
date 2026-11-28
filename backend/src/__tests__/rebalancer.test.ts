import { describe, it, expect, vi } from "vitest";
import {
  PortfolioRebalancer,
  type RebalancePlan,
  type PortfolioSnapshot,
  type RebalanceTradeLeg,
} from "../services/rebalancer.js";
import type { SpotSwapParams, SpotSwapResult } from "../services/raydium-client.js";

function makeSpotResult(params: SpotSwapParams): SpotSwapResult {
  return {
    success: true,
    mode: params.executeLive ? "live" : "paper",
    side: params.side,
    asset: params.asset,
    inputToken: params.inputToken ?? (params.side === "buy" ? "dUSDC" : params.asset),
    outputToken: params.outputToken ?? (params.side === "buy" ? params.asset : "dUSDC"),
    inputAmount: params.amountToken ?? params.amountUsd,
    outputAmount: params.amountUsd,
    fillPriceUsd: params.asset === "SOL" ? 150 : params.asset === "dRAY" ? 2 : 1,
    amountUsd: params.amountUsd,
    slippageBps: params.slippageBps ?? 50,
    priceImpactPct: 0.05,
    txSignature: `mock-tx-${params.side}-${params.asset}`,
    quoteSource: "raydium_devnet",
  };
}

describe("PortfolioRebalancer", () => {
  const rebalancer = new PortfolioRebalancer();

  it("returns no-op plan when max drift is below driftThresholdPct and skips execution cleanly", async () => {
    const plan: RebalancePlan = rebalancer.computePlan({
      balances: { SOL: 4.1, dUSDC: 385 },
      pricesUsd: { SOL: 150, dUSDC: 1 },
      targetWeights: { SOL: 60, dUSDC: 40 },
      driftThresholdPct: 5,
    });

    const snapshot: PortfolioSnapshot = plan.snapshot;
    expect(snapshot.totalValueUsd).toBe(1000);
    expect(snapshot.currentWeightsPct.SOL).toBeCloseTo(61.5, 2);
    expect(snapshot.currentWeightsPct.dUSDC).toBeCloseTo(38.5, 2);
    expect(snapshot.maxDriftPct).toBeCloseTo(1.5, 2);
    expect(plan.shouldRebalance).toBe(false);
    expect(plan.legs).toEqual([]);
    expect(plan.reason).toMatch(/below threshold/i);

    const checkPermit = vi.fn();
    const executeSpotTrade = vi.fn();

    const summary = await rebalancer.executePlan({
      ownerAddress: "Owner1111111111111111111111111111111111111",
      plan,
      executeLive: false,
      checkPermit,
      executeSpotTrade,
    });

    expect(summary.executed).toBe(false);
    expect(summary.skipped).toBe(true);
    expect(summary.blockedByPermit).toBe(false);
    expect(summary.legsAttempted).toBe(0);
    expect(summary.totalExecutedUsd).toBe(0);
    expect(checkPermit).not.toHaveBeenCalled();
    expect(executeSpotTrade).not.toHaveBeenCalled();
  });

  it("returns no-op plan when total portfolio value is <= 0", () => {
    const plan = rebalancer.computePlan({
      balances: { SOL: 0, dUSDC: 0 },
      pricesUsd: { SOL: 150, dUSDC: 1 },
      targetWeights: { SOL: 60, dUSDC: 40 },
    });

    expect(plan.shouldRebalance).toBe(false);
    expect(plan.snapshot.totalValueUsd).toBe(0);
    expect(plan.legs).toEqual([]);
    expect(plan.reason).toMatch(/<= 0/);
  });

  it("computes 60/40 SOL/dUSDC rebalance sell leg when SOL is overweight", () => {
    const plan = rebalancer.computePlan({
      balances: { sol: 5, dusdc: 250 },
      pricesUsd: { sol: 150, dusdc: 1 },
      targetWeights: { sol: 60, dusdc: 40 },
      driftThresholdPct: 5,
      maxSlippageBps: 50,
    });

    expect(plan.shouldRebalance).toBe(true);
    expect(plan.snapshot.totalValueUsd).toBe(1000);
    expect(plan.snapshot.currentWeightsPct.SOL).toBe(75);
    expect(plan.snapshot.currentWeightsPct.dUSDC).toBe(25);
    expect(plan.snapshot.maxDriftPct).toBe(15);
    expect(plan.totalTradeUsd).toBe(150);
    expect(plan.legs).toHaveLength(1);

    const leg: RebalanceTradeLeg = plan.legs[0];
    expect(leg).toMatchObject({
      side: "sell",
      asset: "SOL",
      inputToken: "SOL",
      outputToken: "dUSDC",
      amountUsd: 150,
      estimatedInputAmount: 1,
      estimatedOutputAmount: 150,
      maxSlippageBps: 50,
    });
  });

  it("computes 60/40 SOL/dUSDC rebalance buy leg when SOL is underweight", () => {
    const plan = rebalancer.computePlan({
      balances: { SOL: 2, dUSDC: 700 },
      pricesUsd: { SOL: 150 },
      targetWeights: { SOL: 60, dUSDC: 40 },
      driftThresholdPct: 5,
    });

    expect(plan.shouldRebalance).toBe(true);
    expect(plan.snapshot.totalValueUsd).toBe(1000);
    expect(plan.snapshot.currentWeightsPct.SOL).toBe(30);
    expect(plan.snapshot.currentWeightsPct.dUSDC).toBe(70);
    expect(plan.snapshot.maxDriftPct).toBe(30);
    expect(plan.totalTradeUsd).toBe(300);
    expect(plan.legs).toHaveLength(1);

    expect(plan.legs[0]).toMatchObject({
      side: "buy",
      asset: "SOL",
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountUsd: 300,
      estimatedInputAmount: 300,
      estimatedOutputAmount: 2,
    });
  });

  it("normalizes asset keys and auto-normalizes positive target weights while rejecting zero/negative weights", () => {
    const normalizedPlan = rebalancer.computePlan({
      balances: { sol: 2, usdc: 400, dray: 200 },
      pricesUsd: { SOL: 150, USDC: 1, dRAY: 1.5 },
      targetWeights: { SOL: 0.5, usdc: 0.3, DRAY: 0.2 },
      driftThresholdPct: 5,
    });

    expect(normalizedPlan.snapshot.targetWeightsPct.SOL).toBeCloseTo(50, 4);
    expect(normalizedPlan.snapshot.targetWeightsPct.USDC).toBeCloseTo(30, 4);
    expect(normalizedPlan.snapshot.targetWeightsPct.dRAY).toBeCloseTo(20, 4);
    expect(normalizedPlan.shouldRebalance).toBe(true);
    expect(normalizedPlan.legs[0].side).toBe("sell");
    expect(normalizedPlan.legs[0].asset).toBe("dRAY");
    expect(normalizedPlan.legs[0].outputToken).toBe("USDC");
    expect(normalizedPlan.legs[1].side).toBe("buy");
    expect(normalizedPlan.legs[1].asset).toBe("SOL");
    expect(normalizedPlan.legs[1].inputToken).toBe("USDC");

    expect(() =>
      rebalancer.computePlan({
        balances: { SOL: 1, dUSDC: 100 },
        pricesUsd: { SOL: 150, dUSDC: 1 },
        targetWeights: { SOL: 0, dUSDC: 0 },
      })
    ).toThrow(/positive/i);

    expect(() =>
      rebalancer.computePlan({
        balances: { SOL: 1, dUSDC: 100 },
        pricesUsd: { SOL: 150, dUSDC: 1 },
        targetWeights: { SOL: -10, dUSDC: 110 },
      })
    ).toThrow(/non-negative/i);

    expect(() =>
      rebalancer.computePlan({
        balances: { SOL: 1, dUSDC: 100 },
        pricesUsd: { SOL: 150, dUSDC: 1 },
        targetWeights: {},
      })
    ).toThrow(/at least one/i);
  });

  it("filters legs below minTradeUsd and caps buy legs to available quote proceeds", () => {
    const belowMinPlan = rebalancer.computePlan({
      balances: { SOL: 0.01, dUSDC: 1.5 },
      pricesUsd: { SOL: 150, dUSDC: 1 },
      targetWeights: { SOL: 60, dUSDC: 40 },
      driftThresholdPct: 5,
      minTradeUsd: 5,
    });

    expect(belowMinPlan.shouldRebalance).toBe(false);
    expect(belowMinPlan.legs).toEqual([]);
    expect(belowMinPlan.reason).toMatch(/minimum trade size/i);

    const cappedPlan = rebalancer.computePlan({
      balances: { SOL: 0, dUSDC: 300, dRAY: 200 },
      pricesUsd: { SOL: 100, dUSDC: 1, dRAY: 1 },
      targetWeights: { SOL: 50, dUSDC: 30, dRAY: 20 },
      driftThresholdPct: 5,
      minTradeUsd: 1,
    });

    expect(cappedPlan.shouldRebalance).toBe(true);
    const sellLegs = cappedPlan.legs.filter((l) => l.side === "sell");
    const buyLegs = cappedPlan.legs.filter((l) => l.side === "buy");
    expect(sellLegs).toHaveLength(1);
    expect(sellLegs[0].asset).toBe("dRAY");
    expect(sellLegs[0].amountUsd).toBe(100);
    expect(buyLegs).toHaveLength(1);
    expect(buyLegs[0].asset).toBe("SOL");
    expect(buyLegs[0].amountUsd).toBe(250);
  });

  it("blocks execution when checkPermit denies or maxDailyBudgetUsd is exceeded", async () => {
    const plan = rebalancer.computePlan({
      balances: { SOL: 5, dUSDC: 250 },
      pricesUsd: { SOL: 150, dUSDC: 1 },
      targetWeights: { SOL: 60, dUSDC: 40 },
    });

    const checkPermit = vi.fn().mockResolvedValue({
      allowed: false,
      effectiveSlippageBps: 50,
      reason: "Blocked by Security settings: $150.00 trade exceeds daily limit",
    });
    const executeSpotTrade = vi.fn();

    const blockedSummary = await rebalancer.executePlan({
      ownerAddress: "Owner1111111111111111111111111111111111111",
      plan,
      executeLive: true,
      checkPermit,
      executeSpotTrade,
    });

    expect(checkPermit).toHaveBeenCalledWith(
      "Owner1111111111111111111111111111111111111",
      150,
      50
    );
    expect(blockedSummary.executed).toBe(false);
    expect(blockedSummary.skipped).toBe(true);
    expect(blockedSummary.blockedByPermit).toBe(true);
    expect(blockedSummary.reason).toMatch(/exceeds daily limit/i);
    expect(executeSpotTrade).not.toHaveBeenCalled();

    const budgetBlockedSummary = await rebalancer.executePlan({
      ownerAddress: "Owner1111111111111111111111111111111111111",
      plan,
      executeLive: false,
      maxDailyBudgetUsd: 100,
      executeSpotTrade,
    });

    expect(budgetBlockedSummary.executed).toBe(false);
    expect(budgetBlockedSummary.skipped).toBe(true);
    expect(budgetBlockedSummary.reason).toMatch(/maxDailyBudgetUsd/i);
    expect(executeSpotTrade).not.toHaveBeenCalled();
  });

  it("executes all legs in order and returns structured execution summary", async () => {
    const plan = rebalancer.computePlan({
      balances: { SOL: 2, dUSDC: 300, dRAY: 200 },
      pricesUsd: { SOL: 150, dUSDC: 1, dRAY: 2 },
      targetWeights: { SOL: 50, dUSDC: 30, dRAY: 20 },
      driftThresholdPct: 5,
      maxSlippageBps: 100,
    });

    expect(plan.shouldRebalance).toBe(true);
    expect(plan.legs).toHaveLength(2);

    const checkPermit = vi.fn().mockReturnValue({
      allowed: true,
      effectiveSlippageBps: 50,
    });
    const executeSpotTrade = vi.fn(async (params: SpotSwapParams) => makeSpotResult(params));

    const summary = await rebalancer.executePlan({
      ownerAddress: "Owner1111111111111111111111111111111111111",
      plan,
      executeLive: true,
      maxDailyBudgetUsd: 500,
      checkPermit,
      executeSpotTrade,
    });

    expect(summary.executed).toBe(true);
    expect(summary.skipped).toBe(false);
    expect(summary.blockedByPermit).toBe(false);
    expect(summary.mode).toBe("live");
    expect(summary.effectiveSlippageBps).toBe(50);
    expect(summary.legsAttempted).toBe(2);
    expect(summary.legsSucceeded).toBe(2);
    expect(summary.legsFailed).toBe(0);
    expect(summary.totalPlannedUsd).toBe(400);
    expect(summary.totalExecutedUsd).toBe(400);
    expect(summary.legResults).toHaveLength(2);
    expect(summary.legResults[0].success).toBe(true);
    expect(summary.legResults[1].success).toBe(true);

    expect(executeSpotTrade).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        side: "sell",
        asset: "dRAY",
        inputToken: "dRAY",
        outputToken: "dUSDC",
        amountUsd: 200,
        slippageBps: 50,
        executeLive: true,
      })
    );
    expect(executeSpotTrade).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        side: "buy",
        asset: "SOL",
        inputToken: "dUSDC",
        outputToken: "SOL",
        amountUsd: 200,
        slippageBps: 50,
        executeLive: true,
      })
    );
  });

  it("halts remaining legs cleanly if a sell leg fails during execution", async () => {
    const plan = rebalancer.computePlan({
      balances: { SOL: 2, dUSDC: 300, dRAY: 200 },
      pricesUsd: { SOL: 150, dUSDC: 1, dRAY: 2 },
      targetWeights: { SOL: 50, dUSDC: 30, dRAY: 20 },
      driftThresholdPct: 5,
    });

    const executeSpotTrade = vi.fn().mockRejectedValueOnce(new Error("RPC timeout"));

    const summary = await rebalancer.executePlan({
      ownerAddress: "Owner1111111111111111111111111111111111111",
      plan,
      executeLive: false,
      executeSpotTrade,
    });

    expect(executeSpotTrade).toHaveBeenCalledTimes(1);
    expect(summary.executed).toBe(false);
    expect(summary.legsAttempted).toBe(1);
    expect(summary.legsSucceeded).toBe(0);
    expect(summary.legsFailed).toBe(1);
    expect(summary.totalExecutedUsd).toBe(0);
    expect(summary.legResults[0].error).toBe("RPC timeout");
    expect(summary.reason).toMatch(/RPC timeout/);
  });
});
