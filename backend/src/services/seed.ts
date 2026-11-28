import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Strategy, StrategySchema } from "../schemas/strategy.js";
import { PaperTradingEngine, PaperTradeRecord } from "./paper-engine.js";
import { FaucetService } from "./faucet.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../../../shared/fixtures");

// Legacy fixture IDs from earlier mock versions (stocks/options/unsupported venues) to prune cleanly on sync
const LEGACY_UNSUPPORTED_FIXTURE_IDS = [
  "8c183867-9e75-4e69-bf80-5fee74f746e2",
  "ae305089-1f97-4f81-bf02-7eff96f968f4",
];

const REFERENCE_PRICES: Record<string, number> = {
  BTC: 60850,
  ETH: 1705,
  SOL: 71.2,
  DRAY: 2.5,
  DUSDC: 1.0,
  USDC: 1.0,
};

export function loadStrategiesFixture(): Strategy[] {
  const filePath = path.join(FIXTURES_DIR, "strategies.json");
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, "utf-8");
  const parsed = JSON.parse(raw);
  return parsed.map((item: any) => StrategySchema.parse(item));
}

export function seedInitialData(
  strategiesStore: Map<string, Strategy>,
  paperEngine: PaperTradingEngine,
  faucetService?: FaucetService,
  opts?: { ownerAddress?: string; preserveActiveState?: boolean }
) {
  for (const legacyId of LEGACY_UNSUPPORTED_FIXTURE_IDS) {
    strategiesStore.delete(legacyId);
  }

  const strategies = loadStrategiesFixture();
  let tradesAdded = 0;
  let treasolCount = 0;
  let communityCount = 0;
  const uniqueWallets = new Set<string>();

  for (const rawStrat of strategies) {
    const strat: Strategy = {
      ...rawStrat,
      category: rawStrat.category || "treasol",
      walletAddress: opts?.ownerAddress || rawStrat.walletAddress,
    };

    if (opts?.preserveActiveState) {
      const existing = strategiesStore.get(strat.id);
      if (existing && (existing.cronStatus === "active" || (existing.executionCount || 0) > 0)) {
        strat.cronStatus = existing.cronStatus;
        strat.executionCount = existing.executionCount;
        strat.lastExecutedAt = existing.lastExecutedAt;
        strat.nextRunAt = existing.nextRunAt;
        strat.positionState = existing.positionState;
        strat.walletAddress = opts.ownerAddress || existing.walletAddress;
      }
    }

    strategiesStore.set(strat.id, strat);
    uniqueWallets.add(strat.walletAddress);
    if (strat.category === "community") {
      communityCount += 1;
    } else {
      treasolCount += 1;
    }

    const history = paperEngine.getPaperHistory(strat.id);
    if (history.length === 0) {
      const act = strat.actions[0];
      const actionType = act?.type || "perp_long";
      const asset = (act?.outputToken || strat.triggers[0]?.targetAsset || "SOL").toUpperCase();
      const refPrice = REFERENCE_PRICES[asset] ?? 71.2;
      const venue = act?.venue === "pacifica" ? "pacifica" : "raydium";
      const amount = act?.amount || 10;

      const initialTrade: PaperTradeRecord = {
        id: `seed-${strat.id.slice(0, 8)}`,
        strategyId: strat.id,
        timestamp: new Date().toISOString(),
        type: actionType === "spot_swap" ? "spot_buy" : actionType,
        asset,
        entryPrice: refPrice,
        currentPrice: refPrice,
        amount,
        venue,
        pnlUsd: 0,
        pnlPercent: 0,
        status: "OPEN",
        liveExecution: false,
        inputToken: act?.inputToken,
        outputToken: act?.outputToken,
        leverage: act?.leverage,
      };
      paperEngine.addTrade(initialTrade);
      tradesAdded++;
    }
  }

  if (faucetService && uniqueWallets.size > 0) {
    faucetService.seedWallets(Array.from(uniqueWallets)).catch(() => {});
  }

  return {
    seededCount: strategies.length,
    seededStrategiesCount: strategies.length,
    seededTradesCount: tradesAdded,
    treasolCount,
    communityCount,
  };
}
