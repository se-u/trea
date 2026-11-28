import { z } from "zod";

export const TriggerConditionSchema = z.object({
  type: z.enum(["funding_rate", "price_threshold", "schedule"]),
  targetAsset: z.string().default("SOL"),
  operator: z.enum(["<=", ">=", "==", "<", ">"]),
  value: z.number(), // e.g. -0.05 for funding rate or 180.5 for price
  intervalHours: z.number().optional().default(1),
});

export const ExecutionActionSchema = z.object({
  type: z.enum(["spot_swap", "perp_long", "perp_short", "rebalance", "spl_transfer"]),
  inputToken: z.string().default("USDC"),
  outputToken: z.string().default("SOL"),
  amount: z.number().nonnegative().default(0),
  maxSlippageBps: z.number().min(5).max(500).default(50), // 0.5% default
  leverage: z.number().min(1).max(2).default(1), // capped at 1-2x
  venue: z
    .preprocess(
      (val) => (val === "jupiter" ? "raydium" : val),
      z.enum(["raydium", "pacifica", "spl"]).default("raydium")
    ),
  targetWeights: z.record(z.string(), z.number().min(0).max(100)).optional(),
  driftThresholdPct: z.number().min(0.5).max(50).optional(),
  recipientAddress: z.string().optional(),
  tokenMint: z.string().optional(),
  memo: z.string().max(120).optional(),
});

export const RiskLimitsSchema = z.object({
  maxDailyBudgetUsd: z.number().positive().default(500),
  stopLossPercent: z.number().min(0.5).max(50).default(5),
  takeProfitPercent: z.number().min(1).max(100).default(10),
  reduceOnly: z.boolean().default(true),
});

export const StrategySchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(3).max(100),
  description: z.string().min(5).max(500),
  walletAddress: z.string(),
  category: z.enum(["treasol", "community"]).optional(),
  author: z.string().optional(),
  theme: z.enum(["amber", "teal", "blue", "green", "purple", "olive"]).optional(),
  isBuiltin: z.boolean().optional(),
  isLive: z.boolean().default(false), // false = paper trading, true = real execution
  triggers: z.array(TriggerConditionSchema).min(1),
  actions: z.array(ExecutionActionSchema).min(1),
  exitTriggers: z.array(TriggerConditionSchema).optional(),
  exitAction: ExecutionActionSchema.optional(),
  cronStatus: z.enum(["active", "paused", "completed", "failed"]).optional(),
  lastError: z.string().optional(),
  positionState: z.enum(["idle", "entered"]).optional(),
  intervalSeconds: z.number().min(1).max(86400).optional(),
  maxExecutions: z.number().int().min(1).optional(),
  cronStartedAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  lastCheckedAt: z.string().optional(),
  lastExecutedAt: z.string().optional(),
  executionCount: z.number().int().min(0).optional(),
  riskLimits: RiskLimitsSchema,
  createdAt: z.string().datetime(),
});

export type TriggerCondition = z.infer<typeof TriggerConditionSchema>;
export type ExecutionAction = z.infer<typeof ExecutionActionSchema>;
export type RiskLimits = z.infer<typeof RiskLimitsSchema>;
export type Strategy = z.infer<typeof StrategySchema>;
