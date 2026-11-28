import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, it, expect } from "vitest";
import { Strategy, StrategySchema } from "../schemas/strategy.js";
import { loadStrategiesFixture, seedInitialData } from "../services/seed.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { FaucetService } from "../services/faucet.js";
import type { PacificaClient } from "../services/pacifica-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STRATEGIES_FIXTURE_PATH = path.resolve(__dirname, "../../../shared/fixtures/strategies.json");
const DELTA_NEUTRAL_TITLE = "Delta-Neutral SOL Funding Yield";
const DELTA_NEUTRAL_ID = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";

describe("Delta-Neutral SOL Funding Yield Preset", () => {
  it("validates the delta-neutral fixture against StrategySchema and permit limits", () => {
    const raw = JSON.parse(fs.readFileSync(STRATEGIES_FIXTURE_PATH, "utf-8")) as Array<
      Record<string, unknown> & { id?: string; title?: string; permit?: Record<string, number> }
    >;
    const rawPreset = raw.find((item) => item.title === DELTA_NEUTRAL_TITLE);
    expect(rawPreset).toBeDefined();

    const parsed = StrategySchema.safeParse(rawPreset);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const strategy = parsed.data;
    expect(strategy.id).toBe(DELTA_NEUTRAL_ID);
    expect(strategy.category).toBe("treasol");
    expect(strategy.isBuiltin).toBe(true);

    expect(strategy.triggers).toHaveLength(1);
    expect(strategy.triggers[0]).toMatchObject({
      type: "funding_rate",
      targetAsset: "SOL",
      operator: ">=",
      value: 0.04,
    });

    expect(strategy.exitTriggers).toBeDefined();
    expect(strategy.exitTriggers).toHaveLength(1);
    expect(strategy.exitTriggers?.[0]).toMatchObject({
      type: "funding_rate",
      targetAsset: "SOL",
      operator: "<=",
      value: 0,
    });

    expect(strategy.actions).toHaveLength(2);
    const [spotLeg, perpLeg] = strategy.actions;
    expect(spotLeg).toMatchObject({
      type: "spot_swap",
      inputToken: "USDC",
      outputToken: "SOL",
      venue: "raydium",
      leverage: 1,
    });
    expect(perpLeg).toMatchObject({
      type: "perp_short",
      inputToken: "USDP",
      outputToken: "SOL",
      venue: "pacifica",
      leverage: 1,
    });
    expect(spotLeg.amount).toBeGreaterThan(0);
    expect(perpLeg.amount).toBe(spotLeg.amount);

    expect(strategy.riskLimits).toMatchObject({
      maxDailyBudgetUsd: 250,
      stopLossPercent: 5,
      takeProfitPercent: 15,
      reduceOnly: true,
    });

    const permit = rawPreset?.permit;
    expect(permit).toBeDefined();
    expect(permit?.maxSpendPerTradeMicroUsdc).toBe(spotLeg.amount * 1_000_000);
    expect(permit?.maxSlippageBps).toBe(spotLeg.maxSlippageBps);
    expect(permit?.maxDailyBudgetMicroUsdc).toBeGreaterThanOrEqual(
      permit?.maxSpendPerTradeMicroUsdc ?? 0
    );
  });

  it("loads via loadStrategiesFixture and seedInitialData with both legs intact", () => {
    const fixtures = loadStrategiesFixture();
    const preset = fixtures.find((s) => s.id === DELTA_NEUTRAL_ID);
    expect(preset).toBeDefined();
    expect(preset?.actions).toHaveLength(2);

    const store = new Map<string, Strategy>();
    const paperEngine = new PaperTradingEngine();
    const faucet = new FaucetService();

    const seedResult = seedInitialData(store, paperEngine, faucet);
    expect(seedResult.seededCount).toBe(fixtures.length);
    expect(seedResult.treasolCount).toBeGreaterThanOrEqual(4);

    const seeded = store.get(DELTA_NEUTRAL_ID);
    expect(seeded).toBeDefined();
    expect(seeded?.title).toBe(DELTA_NEUTRAL_TITLE);
    expect(seeded?.actions[0].venue).toBe("raydium");
    expect(seeded?.actions[1].venue).toBe("pacifica");
    expect(seeded?.actions[1].leverage).toBe(1);

    const trades = paperEngine.getPaperHistory(DELTA_NEUTRAL_ID);
    expect(trades).toHaveLength(1);
    expect(trades[0].status).toBe("OPEN");
  });

  it("preserves active execution state and avoids duplicate seed trades on re-seed", () => {
    const store = new Map<string, Strategy>();
    const paperEngine = new PaperTradingEngine();
    const customOwner = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

    seedInitialData(store, paperEngine);
    const activePreset = store.get(DELTA_NEUTRAL_ID);
    expect(activePreset).toBeDefined();
    if (!activePreset) return;

    activePreset.cronStatus = "active";
    activePreset.executionCount = 2;
    activePreset.positionState = "entered";
    store.set(DELTA_NEUTRAL_ID, activePreset);

    const reseedResult = seedInitialData(store, paperEngine, undefined, {
      ownerAddress: customOwner,
      preserveActiveState: true,
    });

    expect(reseedResult.seededTradesCount).toBe(0);
    const preserved = store.get(DELTA_NEUTRAL_ID);
    expect(preserved?.cronStatus).toBe("active");
    expect(preserved?.executionCount).toBe(2);
    expect(preserved?.positionState).toBe("entered");
    expect(preserved?.walletAddress).toBe(customOwner);
    expect(paperEngine.getPaperHistory(DELTA_NEUTRAL_ID)).toHaveLength(1);
  });

  it("evaluates funding_rate trigger thresholds and handles Pacifica feed fallback", async () => {
    const preset = loadStrategiesFixture().find((s) => s.id === DELTA_NEUTRAL_ID);
    expect(preset).toBeDefined();
    if (!preset) return;

    const highFundingClient = {
      getPrice: async () => ({ mark: "180.0", funding: "0.0005" }),
    } as unknown as PacificaClient;
    const highEngine = new PaperTradingEngine(highFundingClient);
    const triggeredRes = await highEngine.evaluateAndSimulate(preset);
    expect(triggeredRes.triggered).toBe(true);
    expect(triggeredRes.trade).toBeDefined();

    const lowFundingClient = {
      getPrice: async () => ({ mark: "180.0", funding: "0.0001" }),
    } as unknown as PacificaClient;
    const lowEngine = new PaperTradingEngine(lowFundingClient);
    const waitingRes = await lowEngine.evaluateAndSimulate(preset);
    expect(waitingRes.triggered).toBe(false);
    expect(waitingRes.trade).toBeUndefined();

    const offlineClient = {
      getPrice: async () => {
        throw new Error("network unreachable");
      },
    } as unknown as PacificaClient;
    const fallbackEngine = new PaperTradingEngine(offlineClient);
    const fallbackRes = await fallbackEngine.evaluateAndSimulate(preset);
    expect(fallbackRes.triggered).toBe(false);
  });
});
