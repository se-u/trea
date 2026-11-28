import { describe, it, expect, beforeEach } from "vitest";
import {
  StrategySchema,
  TriggerConditionSchema,
  ExecutionActionSchema,
  RiskLimitsSchema,
} from "../schemas/strategy.js";
import { StrategyLLMParser } from "../services/llm-parser.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { loadStrategiesFixture, seedInitialData } from "../services/seed.js";
import app from "../index.js";

describe("Trading Strategy - Schema Validation", () => {
  it("accepts a well-formed trading strategy", () => {
    const valid = {
      id: "a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d",
      title: "SOL Dip Buyer",
      description: "Buy SOL when funding is deeply negative",
      walletAddress: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      isLive: false,
      triggers: [
        {
          type: "funding_rate",
          targetAsset: "SOL",
          operator: "<=",
          value: -0.05,
          intervalHours: 1,
        },
      ],
      actions: [
        {
          type: "spot_swap",
          inputToken: "USDC",
          outputToken: "SOL",
          amount: 50,
          maxSlippageBps: 50,
          leverage: 1,
          venue: "raydium",
        },
      ],
      riskLimits: {
        maxDailyBudgetUsd: 500,
        stopLossPercent: 5,
        takeProfitPercent: 10,
        reduceOnly: true,
      },
      createdAt: new Date().toISOString(),
    };

    const result = StrategySchema.safeParse(valid);
    expect(result.success).toBe(true);
  });

  it("rejects leverage exceeding safety cap of 2x", () => {
    const invalidAction = {
      type: "perp_long",
      inputToken: "USDC",
      outputToken: "SOL",
      amount: 100,
      maxSlippageBps: 50,
      leverage: 5,
      venue: "pacifica",
    };

    const result = ExecutionActionSchema.safeParse(invalidAction);
    expect(result.success).toBe(false);
  });

  it("rejects slippage higher than safety limit of 500 bps (5%)", () => {
    const invalidAction = {
      type: "spot_swap",
      inputToken: "USDC",
      outputToken: "SOL",
      amount: 50,
      maxSlippageBps: 1000,
      leverage: 1,
      venue: "jupiter",
    };

    const result = ExecutionActionSchema.safeParse(invalidAction);
    expect(result.success).toBe(false);
  });
});

describe("Trading Strategy - Dummy Fixtures & Seed Service", () => {
  it("loads and validates all unified strategies fixtures against StrategySchema", () => {
    const fixtures = loadStrategiesFixture();
    expect(fixtures.length).toBeGreaterThanOrEqual(4);

    for (const strat of fixtures) {
      expect(StrategySchema.safeParse(strat).success).toBe(true);
      expect(strat.triggers.length).toBeGreaterThan(0);
      expect(strat.actions.length).toBeGreaterThan(0);
      expect(strat.riskLimits.maxDailyBudgetUsd).toBeGreaterThan(0);
      expect(["pacifica", "raydium"]).toContain(strat.actions[0].venue);
      if (strat.actions[0].venue === "pacifica") {
        expect(["perp_long", "perp_short"]).toContain(strat.actions[0].type);
      } else {
        expect(strat.actions[0].type).toBe("spot_swap");
      }
    }
    expect(fixtures.some((s) => s.category === "treasol")).toBe(true);
    expect(fixtures.some((s) => s.category === "community")).toBe(true);
  });

  it("seeds initial data and paper trades", () => {
    const store = new Map();
    const engine = new PaperTradingEngine();
    const result = seedInitialData(store, engine);

    expect(result.seededCount).toBeGreaterThanOrEqual(4);
    const firstStrat = Array.from(store.values())[0];
    const history = engine.getPaperHistory(firstStrat.id);
    expect(history.length).toBeGreaterThanOrEqual(1);
  });

  it("GET /strategy/list starts clean and returns seeded strategies after POST /strategy/seed", async () => {
    const initialRes = await app.request("/strategy/list");
    expect(initialRes.status).toBe(200);
    const initialList = await initialRes.json();
    expect(Array.isArray(initialList)).toBe(true);
    expect(initialList.length).toBe(0);

    const seedRes = await app.request("/strategy/seed", { method: "POST" });
    expect(seedRes.status).toBe(200);

    const res = await app.request("/strategy/list");
    expect(res.status).toBe(200);
    const list = await res.json();
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBeGreaterThanOrEqual(4);
  });
});

describe("Trading Strategy - LLM Parser", () => {
  const parser = new StrategyLLMParser();
  const testWallet = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

  it("parses funding-rate prompt in English correctly", async () => {
    const prompt = "buy 50 USDC of SOL whenever SOL funding rate is <= -0.05% with 0.5% max slippage";
    const result = await parser.parsePrompt(prompt, testWallet);

    expect(result.success).toBe(true);
    expect(result.strategy).toBeDefined();
    expect(result.strategy?.triggers[0].type).toBe("funding_rate");
    expect(result.strategy?.triggers[0].value).toBe(-0.05);
    expect(result.strategy?.actions[0].amount).toBe(50);
    expect(result.strategy?.actions[0].outputToken).toBe("SOL");
    expect(result.previewSummary).toContain("funding rate");
  });

  it("parses price-threshold prompt in Indonesian correctly", async () => {
    const prompt = "beli 100 USDC SOL jika harga di bawah $175";
    const result = await parser.parsePrompt(prompt, testWallet);

    expect(result.success).toBe(true);
    expect(result.strategy?.triggers[0].type).toBe("price_threshold");
    expect(result.strategy?.triggers[0].value).toBe(175);
    expect(result.strategy?.actions[0].amount).toBe(100);
  });

  it("parses perp short strategy and binds to Pacifica venue", async () => {
    const prompt = "perp short SOL with 50 usdc when funding rate > 0.08%";
    const result = await parser.parsePrompt(prompt, testWallet);

    expect(result.success).toBe(true);
    expect(result.strategy?.actions[0].type).toBe("perp_short");
    expect(result.strategy?.actions[0].venue).toBe("pacifica");
    expect(result.strategy?.actions[0].leverage).toBeLessThanOrEqual(2);
  });
});

describe("Trading Strategy - Paper Engine & Live Simulation", () => {
  let engine: PaperTradingEngine;

  beforeEach(() => {
    engine = new PaperTradingEngine();
  });

  it("provides live simulated SOL price and funding rate", async () => {
    const price = await engine.getLatestPrice("SOL");
    expect(price).toBeGreaterThan(10);
    expect(price).toBeLessThan(500);

    const funding = await engine.getFundingRate("SOL");
    expect(typeof funding).toBe("number");
  });

  it("evaluates strategy and logs paper trade if triggered", async () => {
    const strategy = {
      id: "strat-test-1",
      title: "High price buy",
      description: "Buy if SOL > $10",
      walletAddress: "test-wallet",
      isLive: false,
      triggers: [
        {
          type: "price_threshold" as const,
          targetAsset: "SOL",
          operator: ">=" as const,
          value: 10,
          intervalHours: 1,
        },
      ],
      actions: [
        {
          type: "spot_swap" as const,
          inputToken: "USDC",
          outputToken: "SOL",
          amount: 50,
          maxSlippageBps: 50,
          leverage: 1,
          venue: "raydium" as const,
        },
      ],
      riskLimits: {
        maxDailyBudgetUsd: 500,
        stopLossPercent: 5,
        takeProfitPercent: 10,
        reduceOnly: true,
      },
      createdAt: new Date().toISOString(),
    };

    const res = await engine.evaluateAndSimulate(strategy);
    expect(res.triggered).toBe(true);
    expect(res.trade).toBeDefined();
    expect(res.trade?.strategyId).toBe("strat-test-1");
    expect(res.trade?.status).toBe("OPEN");

    const history = engine.getPaperHistory("strat-test-1");
    expect(history.length).toBe(1);
  });

  it("does not trigger when condition is not met", async () => {
    const strategy = {
      id: "strat-test-2",
      title: "Impossible price buy",
      description: "Buy if SOL < $1",
      walletAddress: "test-wallet",
      isLive: false,
      triggers: [
        {
          type: "price_threshold" as const,
          targetAsset: "SOL",
          operator: "<=" as const,
          value: 1,
          intervalHours: 1,
        },
      ],
      actions: [
        {
          type: "spot_swap" as const,
          inputToken: "USDC",
          outputToken: "SOL",
          amount: 50,
          maxSlippageBps: 50,
          leverage: 1,
          venue: "raydium" as const,
        },
      ],
      riskLimits: {
        maxDailyBudgetUsd: 500,
        stopLossPercent: 5,
        takeProfitPercent: 10,
        reduceOnly: true,
      },
      createdAt: new Date().toISOString(),
    };

    const res = await engine.evaluateAndSimulate(strategy);
    expect(res.triggered).toBe(false);
    expect(res.trade).toBeUndefined();
  });
});

describe("Trading Strategy - Hono REST API Routes", () => {
  it("GET /health returns ok", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
  });

  it("POST /strategy/parse rejects request without walletAddress", async () => {
    const res = await app.request("/strategy/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "buy SOL" }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /strategy/parse creates strategy and returns preview", async () => {
    const res = await app.request("/strategy/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "buy 25 USDC SOL when funding <= -0.05%",
        walletAddress: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.strategy?.id).toBeDefined();

    const stratRes = await app.request(`/strategy/${body.strategy.id}`);
    expect(stratRes.status).toBe(200);
    const stratBody = await stratRes.json();
    expect(stratBody.walletAddress).toBe("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU");
  });

  it("POST /strategy/:id/simulate triggers paper evaluation", async () => {
    const parseRes = await app.request("/strategy/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "buy 50 USDC SOL if price >= $10",
        walletAddress: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      }),
    });
    const parsed = await parseRes.json();

    const simRes = await app.request(`/strategy/${parsed.strategy.id}/simulate`, {
      method: "POST",
    });
    expect(simRes.status).toBe(200);
    const simBody = await simRes.json();
    expect(typeof simBody.triggered).toBe("boolean");
    expect(Array.isArray(simBody.history)).toBe(true);
  });
});
