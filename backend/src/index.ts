import "dotenv/config";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { StrategyLLMParser } from "./services/llm-parser.js";
import { PaperTradingEngine } from "./services/paper-engine.js";
import { FaucetService } from "./services/faucet.js";
import { PermitService } from "./services/permit-service.js";
import { PacificaClient } from "./services/pacifica-client.js";
import { RaydiumClient } from "./services/raydium-client.js";
import { AgentWalletService } from "./services/agent-wallet.js";
import { WalletTransferService } from "./services/wallet-transfer.js";
import { McpToolService } from "./services/mcp-tools.js";
import { StrategyRunner } from "./services/strategy-runner.js";
import { StrategySchema } from "./schemas/strategy.js";
import { PersistentStrategyStore, getSharedDatabase } from "./services/sqlite-db.js";
import { seedInitialData } from "./services/seed.js";
import { PollarServerClient } from "./services/pollar-client.js";
import {
  CreditService,
  getCreditCostForModel,
  AI_CREDIT_PACKAGES,
  buildHttp402PaymentChallenge,
  type CreditPaymentAsset,
} from "./services/credit-service.js";
import { AiProvenanceService } from "./services/provenance-service.js";
import { TxShieldService } from "./services/tx-shield.js";
import { PortfolioRebalancer } from "./services/rebalancer.js";
import { QuoteComparisonService } from "./services/quote-router.js";
import { buildSolanaPayUri } from "./services/solana-pay.js";

const app = new Hono();
app.use("/*", cors());

const db = getSharedDatabase();
const parser = new StrategyLLMParser();
const paperEngine = new PaperTradingEngine(undefined, db);
const faucetService = new FaucetService(undefined, db);
const permitService = new PermitService(undefined, db);
const pacificaClient = new PacificaClient();
const walletTransfer = new WalletTransferService();
const raydiumClient = new RaydiumClient(undefined, pacificaClient);
const agentWalletService = new AgentWalletService(db);
const strategiesStore = new PersistentStrategyStore(db);
const pollarServerClient = new PollarServerClient();
const creditService = new CreditService({ db });
const provenanceService = new AiProvenanceService({ db });
const txShieldService = new TxShieldService();
const rebalancer = new PortfolioRebalancer();
const quoteComparisonService = new QuoteComparisonService({
  raydiumClient,
  pacificaClient,
});

const mcpTools = new McpToolService({
  agentWalletService,
  pacificaClient,
  raydiumClient,
  paperEngine,
  faucetService,
  permitService,
  walletTransfer,
  creditService,
  provenanceService,
  rebalancer,
  strategiesStore,
  db,
});

const strategyRunner = new StrategyRunner({
  strategiesStore,
  mcpTools,
  paperEngine,
  permitService,
  db,
});

app.get("/health", (c) => c.json({ status: "ok", timestamp: new Date().toISOString() }));

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchPacificaAccountSummary(agentAddress: string) {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return null;
  const info = await withTimeout(pacificaClient.getAccountInfo(agentAddress).catch(() => null), 2500, null);
  if (!info) return null;
  return {
    balance: Number(info.balance || 0),
    accountEquity: Number(info.account_equity || info.balance || 0),
    availableToSpend: Number(info.available_to_spend || 0),
    availableToWithdraw: Number(info.available_to_withdraw || 0),
    totalMarginUsed: Number(info.total_margin_used || 0),
    positionsCount: Number(info.positions_count || 0),
    ordersCount: Number(info.orders_count || 0),
  };
}

interface WalletTelemetrySnapshot {
  balance: Awaited<ReturnType<typeof faucetService.getBalance>>;
  splBalances: Awaited<ReturnType<typeof walletTransfer.getSplBalances>> | null;
  pacificaAccount: Awaited<ReturnType<typeof fetchPacificaAccountSummary>>;
  cachedAt: number;
}

const WALLET_TELEMETRY_TTL_MS = 4500;
const walletTelemetryCache = new Map<string, WalletTelemetrySnapshot>();
const walletTelemetryInflight = new Map<string, Promise<WalletTelemetrySnapshot>>();

function invalidateWalletTelemetry(agentAddress?: string | null) {
  if (!agentAddress) {
    walletTelemetryCache.clear();
    return;
  }
  walletTelemetryCache.delete(agentAddress);
}

async function getWalletTelemetry(
  agentAddress: string,
  opts?: { forceFresh?: boolean }
): Promise<WalletTelemetrySnapshot> {
  if (!opts?.forceFresh) {
    const cached = walletTelemetryCache.get(agentAddress);
    if (cached && Date.now() - cached.cachedAt < WALLET_TELEMETRY_TTL_MS) {
      return cached;
    }
    const existing = walletTelemetryInflight.get(agentAddress);
    if (existing) return existing;
  }

  const prev = walletTelemetryCache.get(agentAddress);
  const fallbackBal = prev?.balance || {
    walletAddress: agentAddress,
    solBalance: 0,
    usdcBalance: 0,
    isLiveRpc: false,
  };

  const task = (async (): Promise<WalletTelemetrySnapshot> => {
    const [balance, splBalances, pacificaAccount] = await Promise.all([
      withTimeout(faucetService.getBalance(agentAddress).catch(() => fallbackBal), 2500, fallbackBal),
      withTimeout(walletTransfer.getSplBalances(agentAddress).catch(() => prev?.splBalances ?? null), 2500, prev?.splBalances ?? null),
      fetchPacificaAccountSummary(agentAddress).then((v) => v ?? prev?.pacificaAccount ?? null),
    ]);
    const snap: WalletTelemetrySnapshot = {
      balance,
      splBalances,
      pacificaAccount,
      cachedAt: Date.now(),
    };
    walletTelemetryCache.set(agentAddress, snap);
    return snap;
  })();

  walletTelemetryInflight.set(agentAddress, task);
  try {
    return await task;
  } finally {
    walletTelemetryInflight.delete(agentAddress);
  }
}

// Embedded Agent Wallet provisioning (per user login wallet)
app.post("/agent-wallet/init", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const ownerAddress = body.ownerAddress || body.walletAddress;
  if (!ownerAddress) {
    return c.json({ success: false, error: "Missing ownerAddress" }, 400);
  }

  try {
    const summary = agentWalletService.getOrCreateAgentWallet(ownerAddress);
    const { balance, splBalances, pacificaAccount } = await getWalletTelemetry(summary.agentAddress);
    return c.json({
      success: true,
      ...summary,
      balance,
      splBalances,
      pacificaAccount,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Invalid ownerAddress" }, 400);
  }
});

app.get("/agent-wallet/:ownerAddress", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  try {
    const summary = agentWalletService.getOrCreateAgentWallet(ownerAddress);
    const { balance, splBalances, pacificaAccount } = await getWalletTelemetry(summary.agentAddress);
    return c.json({
      success: true,
      ...summary,
      balance,
      splBalances,
      pacificaAccount,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Invalid ownerAddress" }, 400);
  }
});

app.get("/agent-wallet/:ownerAddress/list", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const forceFresh = c.req.query("fresh") === "1";
  try {
    const summaries = agentWalletService.listWalletsForOwner(ownerAddress);
    const wallets = await Promise.all(
      summaries.map(async (w) => {
        const { balance, splBalances, pacificaAccount } = await getWalletTelemetry(w.agentAddress, { forceFresh });
        return { ...w, balance, splBalances, pacificaAccount };
      })
    );
    return c.json({ success: true, wallets });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Invalid ownerAddress" }, 400);
  }
});

app.post("/agent-wallet/:ownerAddress/create", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  try {
    const created = agentWalletService.createAdditionalWallet(ownerAddress);
    const { balance, splBalances, pacificaAccount } = await getWalletTelemetry(created.agentAddress, { forceFresh: true });
    return c.json({
      success: true,
      wallet: { ...created, balance, splBalances, pacificaAccount },
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Failed to create wallet" }, 400);
  }
});

app.post("/agent-wallet/:ownerAddress/select", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const body = await c.req.json().catch(() => ({}));
  const agentAddress = body.agentAddress;
  if (!agentAddress) {
    return c.json({ success: false, error: "Missing agentAddress" }, 400);
  }
  try {
    const selected = agentWalletService.selectActiveWallet(ownerAddress, agentAddress);
    const { balance, splBalances, pacificaAccount } = await getWalletTelemetry(selected.agentAddress);
    return c.json({
      success: true,
      ...selected,
      balance,
      splBalances,
      pacificaAccount,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Failed to select wallet" }, 400);
  }
});

app.post("/agent-wallet/:ownerAddress/rename", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const body = await c.req.json().catch(() => ({}));
  const agentAddress = body.agentAddress;
  const label = body.label;
  if (!agentAddress || typeof label !== "string") {
    return c.json({ success: false, error: "Missing agentAddress or label" }, 400);
  }
  try {
    const updated = agentWalletService.renameWallet(ownerAddress, agentAddress, label);
    return c.json({ success: true, wallet: updated });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Failed to rename wallet" }, 400);
  }
});

app.delete("/agent-wallet/:ownerAddress/:agentAddress", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const agentAddress = c.req.param("agentAddress");
  try {
    const result = agentWalletService.deleteWallet(ownerAddress, agentAddress);
    invalidateWalletTelemetry(agentAddress);
    const telemetry = await getWalletTelemetry(result.activeWallet.agentAddress);
    return c.json({
      success: true,
      deletedAddress: result.deletedAddress,
      activeWallet: {
        ...result.activeWallet,
        ...telemetry,
      },
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Failed to delete wallet" }, 400);
  }
});

app.post("/agent-wallet/:ownerAddress/faucet", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const body = await c.req.json().catch(() => ({}));
  const solAmount = typeof body.solAmount === "number" ? body.solAmount : 2.0;
  const usdcAmount = typeof body.usdcAmount === "number" ? body.usdcAmount : 500.0;

  try {
    const summary = agentWalletService.getOrCreateAgentWallet(ownerAddress);
    const res = await faucetService.requestFaucet(summary.agentAddress, solAmount, usdcAmount);
    invalidateWalletTelemetry(summary.agentAddress);
    const splBalances = await walletTransfer.getSplBalances(summary.agentAddress).catch(() => null);
    return c.json({
      ...res,
      ownerAddress: summary.ownerAddress,
      agentAddress: summary.agentAddress,
      splBalances,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Agent faucet failed" }, 400);
  }
});

app.post("/agent-wallet/:ownerAddress/pacifica-faucet", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const body = await c.req.json().catch(() => ({}));
  const amountUsdp = typeof body.amountUsdp === "number" && body.amountUsdp > 0 ? body.amountUsdp : 500;

  try {
    const summary = agentWalletService.getOrCreateAgentWallet(ownerAddress);
    const agentKeypair = agentWalletService.getAgentKeypair(ownerAddress);
    if (!agentKeypair) {
      return c.json({ success: false, error: "Agent keypair unavailable" }, 404);
    }
    const result = await pacificaClient.mintAndDepositTestUsdp(agentKeypair, amountUsdp);
    invalidateWalletTelemetry(summary.agentAddress);
    const accountInfo = await pacificaClient.getAccountInfo(summary.agentAddress);
    return c.json({
      success: true,
      ownerAddress: summary.ownerAddress,
      agentAddress: summary.agentAddress,
      ...result,
      accountInfo,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Pacifica Testnet USDP faucet failed" }, 400);
  }
});

app.post("/agent-wallet/:ownerAddress/transfer", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const body = await c.req.json().catch(() => ({}));
  const rawDest = typeof body.destinationAddress === "string" ? body.destinationAddress.trim() : "";
  const rawAsset = typeof body.asset === "string" ? body.asset.trim() : "";
  const sendAll = Boolean(body.sendAll);
  const amountToken =
    typeof body.amountToken === "number"
      ? body.amountToken
      : typeof body.amountToken === "string" && body.amountToken.trim() !== ""
        ? Number(body.amountToken)
        : undefined;

  if (!rawDest) {
    return c.json({ success: false, error: "Missing destinationAddress" }, 400);
  }
  if (!rawAsset) {
    return c.json({ success: false, error: "Missing asset" }, 400);
  }

  try {
    const summary = agentWalletService.getOrCreateAgentWallet(ownerAddress);
    const agentKeypair = agentWalletService.getAgentKeypair(ownerAddress);
    if (!agentKeypair) {
      return c.json({ success: false, error: "Active agent wallet keypair not found" }, 400);
    }

    const isMainAlias = /^(main_wallet|main|my_wallet|my wallet|wallet utama|owner)$/i.test(rawDest);
    const destinationAddress = isMainAlias ? summary.ownerAddress : rawDest;

    const result = await walletTransfer.transferAsset({
      fromKeypair: agentKeypair,
      destinationAddress,
      asset: rawAsset,
      amountToken,
      sendAll,
    });

    invalidateWalletTelemetry(summary.agentAddress);
    const balance = await faucetService.getBalance(summary.agentAddress);
    const splBalances = await walletTransfer.getSplBalances(summary.agentAddress).catch(() => null);

    return c.json({
      ...result,
      success: true,
      balance,
      splBalances,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || "Agent wallet transfer failed" }, 400);
  }
});

const DEFAULT_RAYDIUM_DEVNET_TOKENS = [
  {
    symbol: "dwSOL",
    name: "Raydium Devnet Wrapped SOL",
    mint: "So11111111111111111111111111111111111111112",
    decimals: 9,
    source: "Official Whitelist",
  },
  {
    symbol: "dUSDC",
    name: "Raydium Devnet USDC",
    mint: "USDCoctVLVnvTXBEuP9s8hntucdJokbo17RwHuNXemT",
    decimals: 6,
    source: "Official Whitelist",
  },
  {
    symbol: "dRAY",
    name: "Raydium Devnet RAY",
    mint: "DRay3aNHKdjZ4P4DoRnyxdKh6jBrf4HpjfDkQF7MFPpR",
    decimals: 6,
    source: "Official Whitelist",
  },
  {
    symbol: "USDC (Circle)",
    name: "Circle Devnet USDC",
    mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    decimals: 6,
    source: "Trade API Routable",
  },
];

let raydiumDevnetCache: { ts: number; data: any } | null = null;

app.get("/raydium/devnet-tokens", async (c) => {
  if (raydiumDevnetCache && Date.now() - raydiumDevnetCache.ts < 60_000) {
    return c.json({ success: true, cached: true, ...raydiumDevnetCache.data });
  }

  try {
    const [mintRes, poolRes] = await Promise.all([
      fetch("https://api-v3-devnet.raydium.io/mint/list", { signal: AbortSignal.timeout(5000) }),
      fetch(
        "https://api-v3-devnet.raydium.io/pools/info/mint?mint1=So11111111111111111111111111111111111111112&poolType=all&poolSortField=liquidity&sortType=desc&pageSize=6&page=1",
        { signal: AbortSignal.timeout(5000) }
      ),
    ]);

    const mintJson: any = mintRes.ok ? await mintRes.json().catch(() => null) : null;
    const poolJson: any = poolRes.ok ? await poolRes.json().catch(() => null) : null;

    const apiMints: Array<any> = Array.isArray(mintJson?.data?.mintList)
      ? mintJson.data.mintList.map((m: any) => ({
          symbol: m.symbol || "SPL",
          name: m.name || m.symbol || "Raydium Devnet Token",
          mint: m.address,
          decimals: Number(m.decimals ?? 6),
          logoURI: m.logoURI || undefined,
          source: "Official Whitelist",
        }))
      : DEFAULT_RAYDIUM_DEVNET_TOKENS.slice(0, 3);

    const seen = new Set(apiMints.map((m) => m.mint));
    const pools: Array<any> = Array.isArray(poolJson?.data?.data) ? poolJson.data.data : [];

    const enrichedTokens = [
      ...apiMints,
      ...(!seen.has("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU")
        ? [DEFAULT_RAYDIUM_DEVNET_TOKENS[3]]
        : []),
    ].map((tok) => {
      const matchingPool = pools.find(
        (p) => p?.mintA?.address === tok.mint || p?.mintB?.address === tok.mint
      );
      return {
        ...tok,
        poolId: matchingPool?.id || undefined,
        poolType: matchingPool?.type || undefined,
        poolTvlUsd: typeof matchingPool?.tvl === "number" ? Number(matchingPool.tvl.toFixed(2)) : undefined,
      };
    });

    for (const pool of pools) {
      for (const side of [pool?.mintA, pool?.mintB]) {
        if (side?.address && !seen.has(side.address) && side.symbol) {
          seen.add(side.address);
          enrichedTokens.push({
            symbol: side.symbol,
            name: side.name || side.symbol,
            mint: side.address,
            decimals: Number(side.decimals ?? 9),
            logoURI: side.logoURI || undefined,
            source: `Pool (${pool.type || "AMM"})`,
            poolId: pool.id,
            poolType: pool.type,
            poolTvlUsd: typeof pool.tvl === "number" ? Number(pool.tvl.toFixed(2)) : undefined,
          });
        }
      }
    }

    const payload = { cluster: "devnet", tokens: enrichedTokens };
    raydiumDevnetCache = { ts: Date.now(), data: payload };
    return c.json({ success: true, cached: false, ...payload });
  } catch {
    return c.json({
      success: true,
      cached: false,
      fallback: true,
      cluster: "devnet",
      tokens: DEFAULT_RAYDIUM_DEVNET_TOKENS,
    });
  }
});

app.get("/pollar/capabilities", async (c) => {
  const capabilities = await pollarServerClient.getAppCapabilities();
  return c.json({ success: true, ...capabilities });
});

app.get("/provenance/:ownerAddress", (c) => {
  const ownerAddress = c.req.param("ownerAddress")?.trim();
  if (!ownerAddress) {
    return c.json({ success: false, error: "Missing ownerAddress" }, 400);
  }
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") || 25)));
  return c.json({
    success: true,
    ownerAddress,
    proofs: provenanceService.listProofs(ownerAddress, limit),
  });
});

app.post("/tx/shield-inspect", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const tool = typeof body.tool === "string" ? body.tool : "execute_spot_trade";
  const args = body.args && typeof body.args === "object" ? body.args : {};
  const ownerAddress = typeof body.ownerAddress === "string" ? body.ownerAddress.trim() : undefined;
  const priceImpactPct =
    typeof body.priceImpactPct === "number" ? body.priceImpactPct : undefined;
  const report = txShieldService.assessPendingAction({
    tool,
    args,
    ownerAddress,
    priceImpactPct,
  });
  return c.json({ success: true, report });
});

app.get("/market/quote-compare", async (c) => {
  const inputToken = (c.req.query("inputToken") || "dUSDC").trim();
  const outputToken = (c.req.query("outputToken") || "SOL").trim();
  const amountIn = Math.max(0.01, Number(c.req.query("amountIn") || 10));
  const slippageBps = Math.min(500, Math.max(5, Number(c.req.query("slippageBps") || 50)));
  const comparison = await quoteComparisonService.compareSpotQuotes({
    inputToken,
    outputToken,
    amountIn,
    slippageBps,
  });
  return c.json({ success: true, comparison });
});

app.post("/solana-pay/uri", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try {
    const uri = buildSolanaPayUri({
      recipient: String(body.recipient || ""),
      amount: Number(body.amount),
      asset: typeof body.asset === "string" ? (body.asset as any) : undefined,
      splTokenMint: typeof body.splTokenMint === "string" ? body.splTokenMint : undefined,
      label: typeof body.label === "string" ? body.label : "Treasol",
      message: typeof body.message === "string" ? body.message : undefined,
      memo: typeof body.memo === "string" ? body.memo : undefined,
    });
    return c.json({ success: true, uri });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || "Invalid Solana Pay URI parameters" }, 400);
  }
});

app.get("/pollar/verify/:walletAddress", async (c) => {
  const walletAddress = c.req.param("walletAddress")?.trim();
  if (!walletAddress) {
    return c.json({ success: false, error: "Missing walletAddress" }, 400);
  }
  try {
    const result = await pollarServerClient.verifyWallet(walletAddress);
    return c.json({ success: true, ...result });
  } catch (err: any) {
    return c.json(
      {
        success: false,
        configured: pollarServerClient.isConfigured(),
        verified: false,
        walletAddress,
        error: err?.message || "Pollar verification failed",
      },
      502
    );
  }
});

app.get("/positions/:ownerAddress", async (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const localPacificaPositions = mcpTools
    .getPositionsForOwner(ownerAddress)
    .filter((p) => p.venue === "pacifica");

  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return c.json({ success: true, positions: localPacificaPositions });
  }

  const summary = agentWalletService.getOrCreateAgentWallet(ownerAddress);
  const [rawPrices, pacPosResult] = await Promise.all([
    pacificaClient.getPrices().catch(() => []),
    pacificaClient.getPositionsWithStatus(summary.agentAddress),
  ]);
  const pacificaFetchOk = pacPosResult.ok;
  const livePacificaPositions = pacPosResult.data;

  const markBySymbol = new Map<string, number>();
  for (const p of rawPrices) {
    const m = parseFloat(p.mark);
    if (!isNaN(m) && m > 0) markBySymbol.set(p.symbol.toUpperCase(), m);
  }

  if (pacificaFetchOk) {
    const livePacMapped = livePacificaPositions
      .filter((lp: any) => Math.abs(Number(lp.amount || 0)) > 0)
      .map((lp: any) => {
        const sym = String(lp.symbol || "SOL").toUpperCase();
        const side = lp.side === "ask" ? "short" : "long";
        const sizeAsset = Math.abs(Number(lp.amount || 0));
        const entryPrice = Number(lp.entry_price || 0);
        const markPrice = markBySymbol.get(sym) ?? entryPrice;
        const notionalUsd = Number((sizeAsset * entryPrice).toFixed(2));
        const localMatch = localPacificaPositions.find((loc) => loc.asset.toUpperCase() === sym);
        const leverage = localMatch?.leverage ?? 2;
        const marginUsd =
          Number(lp.margin || 0) > 0
            ? Number(lp.margin)
            : Number((notionalUsd / leverage).toFixed(2));
        const unrealizedPnlUsd =
          entryPrice > 0
            ? Number(
                ((side === "long" ? markPrice - entryPrice : entryPrice - markPrice) * sizeAsset).toFixed(2)
              )
            : 0;
        const unrealizedPnlPercent =
          marginUsd > 0 ? Number(((unrealizedPnlUsd / marginUsd) * 100).toFixed(2)) : 0;
        return {
          id: localMatch?.id || `pac-${sym}-${lp.created_at || Date.now()}`,
          ownerAddress,
          agentAddress: summary.agentAddress,
          asset: sym,
          venue: "pacifica" as const,
          side,
          sizeUsd: marginUsd,
          notionalUsd,
          sizeAsset,
          leverage,
          entryPrice,
          markPrice,
          unrealizedPnlUsd,
          unrealizedPnlPercent,
          marginUsd,
          fundingUsd: Number(lp.funding || 0),
          liquidationPrice: lp.liquidation_price ? Number(lp.liquidation_price) : null,
          openedAt: lp.created_at ? new Date(Number(lp.created_at)).toISOString() : new Date().toISOString(),
          isLive: true,
        };
      });

    return c.json({ success: true, positions: livePacMapped });
  }

  const fallbackPacifica = localPacificaPositions.map((p) => {
    const sym = p.asset.toUpperCase();
    const markPrice = markBySymbol.get(sym) ?? p.entryPrice;
    const notionalUsd = p.sizeUsd * p.leverage;
    const sizeAsset = p.entryPrice > 0 ? Number((notionalUsd / p.entryPrice).toFixed(6)) : 0;
    const diffRatio =
      p.entryPrice > 0
        ? p.side === "short"
          ? (p.entryPrice - markPrice) / p.entryPrice
          : (markPrice - p.entryPrice) / p.entryPrice
        : 0;
    const unrealizedPnlUsd = Number((diffRatio * notionalUsd).toFixed(2));
    const unrealizedPnlPercent =
      p.sizeUsd > 0 ? Number(((unrealizedPnlUsd / p.sizeUsd) * 100).toFixed(2)) : 0;
    return {
      ...p,
      notionalUsd,
      sizeAsset,
      markPrice,
      unrealizedPnlUsd,
      unrealizedPnlPercent,
      marginUsd: p.sizeUsd,
      liquidationPrice: null,
      isLive: false,
    };
  });

  return c.json({ success: true, positions: fallbackPacifica });
});

// GET /market/prices: Returns live real prices and funding rates from Pacifica
app.get("/market/prices", async (c) => {
  try {
    const rawPrices = await pacificaClient.getPrices();
    const solData = rawPrices.find((p) => p.symbol === "SOL");
    const btcData = rawPrices.find((p) => p.symbol === "BTC");
    return c.json({
      success: true,
      timestamp: Date.now(),
      data: {
        sol: solData || null,
        btc: btcData || null,
        all: rawPrices,
      },
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

const BINANCE_PAIR_MAP: Record<string, string> = {
  BTC: "BTCUSDT",
  SOL: "SOLUSDT",
  ETH: "ETHUSDT",
  DRAY: "RAYUSDT",
  RAY: "RAYUSDT",
  DUSDC: "USDCUSDT",
  USDC: "USDCUSDT",
  USDP: "USDCUSDT",
};

async function fetchBinanceKlines(
  symbol: string,
  interval: string,
  limit: number = 180
): Promise<Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>> {
  const cleanSym = symbol.toUpperCase().replace("-PERP", "");
  const normalizedBinanceBase = cleanSym.replace(/^K(?=[A-Z]{3,})/, "");
  const pair = BINANCE_PAIR_MAP[cleanSym] || `${normalizedBinanceBase}USDT`;
  const allowedIntervals = new Set(["1m", "5m", "15m", "1h", "4h", "1d"]);
  const iv = allowedIntervals.has(interval) ? interval : "15m";

  try {
    const res = await fetch(
      `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=${encodeURIComponent(iv)}&limit=${limit}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];
    const out: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
    for (const r of rows) {
      if (!Array.isArray(r) || r.length < 6) continue;
      const timeSec = Math.floor(Number(r[0]) / 1000);
      const open = parseFloat(r[1]);
      const high = parseFloat(r[2]);
      const low = parseFloat(r[3]);
      const close = parseFloat(r[4]);
      const volume = parseFloat(r[5]);
      if (
        Number.isFinite(timeSec) &&
        timeSec > 0 &&
        [open, high, low, close].every((n) => Number.isFinite(n) && n > 0)
      ) {
        out.push({
          time: timeSec,
          open,
          high,
          low,
          close,
          volume: Number.isFinite(volume) ? volume : 0,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

// GET /market/kline: Returns OHLCV candlesticks (Binance Market Data primary, Pacifica/Raydium fallback)
app.get("/market/kline", async (c) => {
  const symbol = (c.req.query("symbol") || "SOL").toUpperCase().replace("-PERP", "");
  const interval = c.req.query("interval") || "15m";
  const startParam = Number(c.req.query("startTime"));
  const endParam = Number(c.req.query("endTime"));
  const startTimeMs = Number.isFinite(startParam) && startParam > 0 ? startParam : undefined;
  const endTimeMs = Number.isFinite(endParam) && endParam > 0 ? endParam : undefined;

  try {
    const binanceCandles = await fetchBinanceKlines(symbol, interval, 180);
    if (binanceCandles.length > 0) {
      return c.json({
        success: true,
        symbol,
        interval,
        source: "binance",
        candles: binanceCandles,
      });
    }

    const candles = await pacificaClient.getKlines(symbol, interval, startTimeMs, endTimeMs);
    if (candles.length > 0) {
      return c.json({
        success: true,
        symbol,
        interval,
        source: "pacifica",
        candles,
      });
    }

    // Fallback reference candles for Devnet SPL tokens not listed on Pacifica perps (e.g. dRAY, dUSDC, USDC)
    let anchorPrice = symbol.includes("USD") ? 1.0 : 2.5;
    if (!symbol.includes("USD")) {
      try {
        const quote = await raydiumClient.executeSpotTrade({
          side: "sell",
          asset: symbol,
          inputToken: symbol,
          outputToken: "dUSDC",
          amountToken: 1,
          amountUsd: 1,
          executeLive: false,
        });
        if (quote.fillPriceUsd > 0) anchorPrice = quote.fillPriceUsd;
      } catch {
        // keep default anchorPrice
      }
    }

    const stepSecMap: Record<string, number> = {
      "1m": 60,
      "5m": 300,
      "15m": 900,
      "1h": 3600,
      "4h": 14400,
      "1d": 86400,
    };
    const stepSec = stepSecMap[interval] || 900;
    const nowSec = Math.floor(Date.now() / 1000 / stepSec) * stepSec;
    const count = 64;
    const isStable = symbol.includes("USD");
    const volScale = isStable ? 0.0005 : 0.008;

    const synthetic: Array<{
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }> = [];
    let prevClose = anchorPrice;
    for (let i = count - 1; i >= 0; i--) {
      const t = nowSec - i * stepSec;
      const wave = Math.sin(i * 0.45) * anchorPrice * volScale;
      const open = Number(prevClose.toFixed(4));
      const close = i === 0 ? Number(anchorPrice.toFixed(4)) : Number((anchorPrice + wave).toFixed(4));
      const spread = Math.abs(close - open) + anchorPrice * volScale * 0.4;
      const high = Number((Math.max(open, close) + spread * 0.5).toFixed(4));
      const low = Number((Math.min(open, close) - spread * 0.5).toFixed(4));
      synthetic.push({
        time: t,
        open,
        high,
        low,
        close,
        volume: Number((100 + Math.abs(Math.cos(i)) * 450).toFixed(2)),
      });
      prevClose = close;
    }

    return c.json({
      success: true,
      symbol,
      interval,
      source: "raydium_reference",
      candles: synthetic,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

const tokenLogoCache = new Map<string, { url: string | null; ts: number }>();

// GET /market/token-logo/:symbol: Resolves token ticker logo via DexScreener CDN (with CoinCap fallback)
app.get("/market/token-logo/:symbol", async (c) => {
  const raw = (c.req.param("symbol") || "").trim();
  const upper = raw.toUpperCase().replace(/-PERP|-USDC|\/USDC/g, "");
  const cleanSym =
    upper === "DRAY"
      ? "RAY"
      : upper === "DUSDC"
        ? "USDC"
        : upper.replace(/^K(?=[A-Z]{3,})/, "");

  if (!cleanSym) {
    return c.json({ success: false, logoUrl: null });
  }

  const cached = tokenLogoCache.get(cleanSym);
  if (cached && Date.now() - cached.ts < 86_400_000) {
    return c.json({ success: true, symbol: cleanSym, logoUrl: cached.url });
  }

  let resolvedUrl: string | null = null;
  try {
    const res = await fetch(
      `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(cleanSym)}`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const json: any = await res.json().catch(() => null);
      const pairs: any[] = Array.isArray(json?.pairs) ? json.pairs : [];
      const best = pairs
        .filter((p) => {
          const baseSym = String(p?.baseToken?.symbol || "").toUpperCase();
          return (baseSym === cleanSym || baseSym === `W${cleanSym}`) && Boolean(p?.info?.imageUrl);
        })
        .sort((a, b) => Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0))[0];

      if (best?.info?.imageUrl) {
        resolvedUrl = String(best.info.imageUrl).replace("width=800&height=800", "width=128&height=128");
      }
    }
  } catch {
    // proceed to CoinCap check
  }

  if (!resolvedUrl) {
    try {
      const ccUrl = `https://assets.coincap.io/assets/icons/${cleanSym.toLowerCase()}@2x.png`;
      const ccRes = await fetch(ccUrl, { method: "HEAD", signal: AbortSignal.timeout(3000) });
      if (ccRes.ok) {
        resolvedUrl = ccUrl;
      }
    } catch {
      // keep null
    }
  }

  tokenLogoCache.set(cleanSym, { url: resolvedUrl, ts: Date.now() });
  return c.json({ success: true, symbol: cleanSym, logoUrl: resolvedUrl });
});

// GET /strategy/list: Returns all seeded and active strategies
app.get("/strategy/list", (c) => {
  return c.json(Array.from(strategiesStore.values()));
});

// POST /strategy/seed: Re-seeds built-in Treasol & Community strategies
app.post("/strategy/seed", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const walletAddress = typeof body?.walletAddress === "string" ? body.walletAddress.trim() : undefined;
  const result = seedInitialData(strategiesStore, paperEngine, faucetService, {
    ownerAddress: walletAddress || undefined,
    preserveActiveState: true,
  });
  return c.json({ success: true, ...result });
});

// GET /wallet/:address/balance: Returns current SOL and USDC balance for wallet
app.get("/wallet/:address/balance", async (c) => {
  const address = c.req.param("address");
  try {
    const bal = await faucetService.getBalance(address);
    return c.json({ success: true, ...bal });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Invalid address" }, 400);
  }
});

// POST /faucet: Airdrops SOL and credits test USDC to wallet address
app.post("/faucet", async (c) => {
  const body = await c.req.json();
  const { walletAddress, solAmount, usdcAmount } = body;

  if (!walletAddress) {
    return c.json({ error: "Missing walletAddress" }, 400);
  }

  try {
    const res = await faucetService.requestFaucet(
      walletAddress,
      typeof solAmount === "number" ? solAmount : 2.0,
      typeof usdcAmount === "number" ? usdcAmount : 500.0
    );
    return c.json(res);
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "Faucet request failed" }, 400);
  }
});

// GET /permit/:address: Fetch on-chain PDA permit status from Solana Devnet
app.get("/permit/:address", async (c) => {
  const address = c.req.param("address");
  try {
    const status = await permitService.getPermitStatus(address);
    return c.json({ success: true, ...status });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// POST /permit/grant: Sign & initialize on-chain permit account delegating to user's Agent Wallet
app.post("/permit/grant", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { walletAddress, maxSpendUsd, dailyBudgetUsd, slippageBps } = body;
  try {
    let agentPublicKey: string | undefined;
    if (walletAddress) {
      agentPublicKey = agentWalletService.getOrCreateAgentWallet(walletAddress).agentAddress;
    }
    const res = await permitService.grantPermit(
      walletAddress,
      maxSpendUsd != null ? Number(maxSpendUsd) : undefined,
      Number(dailyBudgetUsd) || 200,
      Number(slippageBps) || 50,
      agentPublicKey
    );
    return c.json(res);
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// POST /permit/revoke: Execute Instant Kill Switch on-chain
app.post("/permit/revoke", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { walletAddress } = body;
  try {
    const res = await permitService.revokePermit(walletAddress);
    return c.json(res);
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// POST /strategy/parse: Takes plain English / Indonesian, returns parsed schema preview
app.post("/strategy/parse", async (c) => {
  const body = await c.req.json();
  const { prompt, walletAddress } = body;

  if (!prompt || !walletAddress) {
    return c.json({ error: "Missing prompt or walletAddress" }, 400);
  }

  const result = await parser.parsePrompt(prompt, walletAddress);
  if (result.success && result.strategy) {
    strategiesStore.set(result.strategy.id, result.strategy);
  }

  return c.json(result);
});

// Security permission mode endpoints (Ask vs Auto)
app.get("/security/mode/:address", (c) => {
  const address = c.req.param("address");
  return c.json({
    success: true,
    executionMode: permitService.getExecutionMode(address),
  });
});

app.post("/security/mode", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { walletAddress, mode } = body;
  if (!walletAddress) {
    return c.json({ success: false, error: "Missing walletAddress" }, 400);
  }
  const cleanMode = mode === "auto" ? "auto" : "ask";
  const updated = permitService.setExecutionMode(walletAddress, cleanMode);
  return c.json({ success: true, ...updated });
});

// Notification Inbox & Real-Time SSE Events
app.get("/notifications", (c) => {
  const walletAddress = c.req.query("walletAddress") || undefined;
  const list = db.listNotifications(walletAddress, 60);
  const unreadCount = list.filter((n) => !n.isRead).length;
  return c.json({ success: true, notifications: list, unreadCount });
});

app.post("/notifications/read", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  db.markNotificationsRead(body.walletAddress || undefined, body.id || undefined);
  return c.json({ success: true });
});

app.get("/events", (c) => {
  return streamSSE(c, async (stream) => {
    await stream.writeSSE({
      event: "connected",
      data: JSON.stringify({ timestamp: new Date().toISOString() }),
    });

    const unsub = strategyRunner.onEvent((ev) => {
      stream
        .writeSSE({
          event: ev.type,
          data: JSON.stringify(ev),
        })
        .catch(() => {});
    });

    const keepAlive = setInterval(() => {
      stream
        .writeSSE({
          event: "ping",
          data: JSON.stringify({ timestamp: Date.now() }),
        })
        .catch(() => {});
    }, 20000);

    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        clearInterval(keepAlive);
        unsub();
        resolve();
      });
    });
  });
});

// AI Credits & Native SOL Top-Up Endpoints
app.get("/credits/:ownerAddress", (c) => {
  const ownerAddress = c.req.param("ownerAddress");
  const account = creditService.getAccount(ownerAddress);
  return c.json({
    success: true,
    ...account,
    rates: {
      "gpt-oss-120b": getCreditCostForModel("gpt-oss-120b"),
      "qwen-3.8-27b": getCreditCostForModel("qwen-3.8-27b"),
      "gemini-3-flash-preview": getCreditCostForModel("gemini-3-flash-preview"),
      "gemini-2.5-flash": getCreditCostForModel("gemini-2.5-flash"),
      "gemini-2.5-flash-lite": getCreditCostForModel("gemini-2.5-flash-lite"),
      "deterministic-mcp": getCreditCostForModel("deterministic-mcp"),
    },
  });
});

app.post("/credits/purchase-agent", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const ownerAddress = typeof body.ownerAddress === "string" ? body.ownerAddress.trim() : "";
  if (!ownerAddress) {
    return c.json({ success: false, error: "Missing ownerAddress" }, 400);
  }
  const paymentAsset: CreditPaymentAsset =
    body.paymentAsset === "USDC" || body.paymentAsset === "dUSDC" ? body.paymentAsset : "SOL";
  try {
    const summary = agentWalletService.getOrCreateAgentWallet(ownerAddress);
    const agentKeypair = agentWalletService.getAgentKeypair(ownerAddress);
    if (!agentKeypair) {
      return c.json({ success: false, error: "Active agent wallet keypair not found" }, 404);
    }
    const { purchase, account } = await creditService.purchaseWithAgentWallet({
      ownerAddress,
      packageId: typeof body.packageId === "string" ? body.packageId : undefined,
      credits: typeof body.credits === "number" ? body.credits : undefined,
      amountSol: typeof body.amountSol === "number" ? body.amountSol : undefined,
      amountUsd: typeof body.amountUsd === "number" ? body.amountUsd : undefined,
      paymentAsset,
      agentKeypair,
      walletTransfer,
    });
    invalidateWalletTelemetry(summary.agentAddress);
    const [balance, splBalances] = await Promise.all([
      faucetService.getBalance(summary.agentAddress),
      walletTransfer.getSplBalances(summary.agentAddress).catch(() => null),
    ]);
    return c.json({
      success: true,
      purchase,
      credits: account,
      balance,
      splBalances,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || "Failed to purchase AI credits" }, 400);
  }
});

app.post("/credits/verify-purchase", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const ownerAddress = typeof body.ownerAddress === "string" ? body.ownerAddress.trim() : "";
  const txSignature = typeof body.txSignature === "string" ? body.txSignature.trim() : "";
  if (!ownerAddress || !txSignature) {
    return c.json({ success: false, error: "Missing ownerAddress or txSignature" }, 400);
  }
  const paymentAsset: CreditPaymentAsset =
    body.paymentAsset === "USDC" || body.paymentAsset === "dUSDC" ? body.paymentAsset : "SOL";
  try {
    const { purchase, account } = await creditService.verifyAndCreditPayment({
      ownerAddress,
      txSignature,
      packageId: typeof body.packageId === "string" ? body.packageId : undefined,
      credits: typeof body.credits === "number" ? body.credits : undefined,
      amountSol: typeof body.amountSol === "number" ? body.amountSol : undefined,
      amountUsd: typeof body.amountUsd === "number" ? body.amountUsd : undefined,
      paymentAsset,
    });
    return c.json({
      success: true,
      purchase,
      credits: account,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || "Failed to verify payment" }, 400);
  }
});

app.post("/chat", async (c) => {
  const body = await c.req.json();
  const { message, history, walletAddress, model, executionMode: requestedMode } = body;

  if (!message) {
    return c.json({ error: "Missing message" }, 400);
  }

  const executionMode: "ask" | "auto" =
    requestedMode === "auto" || requestedMode === "ask"
      ? requestedMode
      : walletAddress
        ? permitService.getExecutionMode(walletAddress)
        : "ask";

  // Allow credit top-up intent via chat even when remaining credits === 0 (no LLM charge)
  const topupChatAction = parser.detectBuyCreditsChatAction(message, walletAddress || "");
  if (topupChatAction) {
    const credits = walletAddress ? creditService.getAccount(walletAddress) : undefined;
    return c.json({
      success: true,
      ...topupChatAction,
      ...(credits ? { credits } : {}),
    });
  }

  if (walletAddress) {
    const requiredCredits = getCreditCostForModel(model);
    const currentCredits = creditService.getAccount(walletAddress);
    if (requiredCredits > 0 && currentCredits.credits < requiredCredits) {
      return c.json(
        {
          success: false,
          code: "INSUFFICIENT_CREDITS",
          error: `Insufficient AI Credits (${currentCredits.credits} remaining, ${requiredCredits} required for ${model || "default"}).`,
          requiredCredits,
          credits: currentCredits,
          packages: AI_CREDIT_PACKAGES,
          treasuryAddress: creditService.getTreasuryAddress(),
        },
        402
      );
    }
  }

  const result = await parser.chat(message, history || [], walletAddress || "", mcpTools, model, {
    executionMode,
  });

  if (Array.isArray(result.pendingActions) && result.pendingActions.length > 0) {
    result.pendingActions = await Promise.all(
      result.pendingActions.map(async (act) => {
        let quoteComparison: any;
        if (act.tool === "execute_spot_trade") {
          const amountIn = Number(act.args?.amountToken || act.args?.amountUsd || 10);
          quoteComparison = await withTimeout(
            quoteComparisonService
              .compareSpotQuotes({
                inputToken: act.inputToken || "dUSDC",
                outputToken: act.outputToken || "SOL",
                amountIn,
                slippageBps: act.slippageBps || 50,
              })
              .catch(() => undefined),
            1800,
            undefined
          );
        }
        const shieldReport = txShieldService.assessPendingAction({
          tool: act.tool,
          args: act.args || {},
          ownerAddress: walletAddress || undefined,
          priceImpactPct: quoteComparison?.priceImpactPct,
        });
        return {
          ...act,
          shieldReport,
          ...(quoteComparison ? { quoteComparison } : {}),
        };
      })
    );
  }

  let provenance: any;
  if (walletAddress) {
    try {
      provenance = await provenanceService.recordDecisionProof({
        ownerAddress: walletAddress,
        source: "strategy_parse",
        model: model || "default",
        promptOrTrigger: String(message).slice(0, 240),
        parsedParams: result.strategy || result.pendingActions || { toolCalls: result.toolCalls?.map((t) => t.tool) },
        executionSummary: result.reply,
        recordOnChain: false,
      });
    } catch {
      provenance = undefined;
    }
  }

  const creditsAfter = walletAddress
    ? creditService.consumeCredits(walletAddress, model).account
    : undefined;

  return c.json({
    success: true,
    ...result,
    ...(provenance ? { provenance } : {}),
    ...(creditsAfter ? { credits: creditsAfter } : {}),
  });
});

// POST /strategy/confirm: Persist and optionally activate a confirmed draft strategy from chat
app.post("/strategy/confirm", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const rawStrategy = body.strategy;
  const activateCron = body.activateCron !== false;

  const parsed = StrategySchema.safeParse(rawStrategy);
  if (!parsed.success) {
    return c.json({ success: false, error: parsed.error.message }, 400);
  }

  const strat = parsed.data;
  strat.cronStatus = activateCron ? "active" : "paused";
  if (activateCron && !strat.cronStartedAt) strat.cronStartedAt = new Date().toISOString();
  if (!strat.positionState) strat.positionState = "idle";
  strategiesStore.set(strat.id, strat);

  if (activateCron) {
    strategyRunner.startStrategyCron(strat.id);
  }

  return c.json({ success: true, strategy: strat });
});

// Direct MCP tool inspection & execution endpoint for debugging/UI controls
app.get("/mcp/tools", (c) => {
  return c.json({ success: true, tools: mcpTools.getToolDefinitions() });
});

app.post("/mcp/call", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { name, arguments: args, walletAddress, require402 } = body;
  if (!name) {
    return c.json({ success: false, error: "Missing tool name" }, 400);
  }
  const enforce402 =
    Boolean(require402) || c.req.header("x-require-402") === "true";
  const toolCategory = mcpTools.getToolCategory(name);
  if (enforce402 && toolCategory !== "read") {
    const ownerKey =
      typeof walletAddress === "string" && walletAddress.trim()
        ? walletAddress.trim()
        : typeof args?.ownerAddress === "string"
          ? args.ownerAddress.trim()
          : "";
    if (!ownerKey) {
      return c.json({ success: false, error: "Missing walletAddress for metered MCP call" }, 400);
    }
    const account = creditService.getAccount(ownerKey);
    const requiredCredits = 1;
    if (account.credits < requiredCredits) {
      const challenge = buildHttp402PaymentChallenge({
        ownerAddress: ownerKey,
        credits: account,
        requiredCredits,
        treasuryAddress: creditService.getTreasuryAddress(),
        model: `mcp:${name}`,
      });
      return c.json(challenge, 402);
    }
    creditService.consumeCredits(ownerKey, "qwen-3.8-27b");
  }
  try {
    const record = await mcpTools.executeTool(name, args || {}, walletAddress);
    if (
      walletAddress &&
      [
        "execute_spot_trade",
        "execute_perp_order",
        "transfer_token",
        "buy_ai_credits",
        "mint_testnet_usdp",
        "rebalance_portfolio",
      ].includes(name)
    ) {
      invalidateWalletTelemetry(agentWalletService.getAgentAddress(walletAddress));
    }
    const reply = mcpTools.formatExecutionReply(record);
    return c.json({ success: true, ...record, reply });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || "MCP call failed" }, 400);
  }
});

// Strategy cronjob management
app.post("/strategy/:id/cron/start", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const walletAddress = typeof body?.walletAddress === "string" ? body.walletAddress.trim() : "";
  const existing = strategiesStore.get(id);
  if (
    existing &&
    walletAddress &&
    (existing.isBuiltin || existing.walletAddress === "4WPe9kgns88aReGsY398kFqUTpna2URdijGQgRhnFrgY")
  ) {
    existing.walletAddress = walletAddress;
    strategiesStore.set(id, existing);
  }
  const strat = strategyRunner.startStrategyCron(id);
  if (!strat) return c.json({ success: false, error: "Strategy not found" }, 404);
  return c.json({ success: true, strategy: strat });
});

app.post("/strategy/:id/cron/stop", (c) => {
  const id = c.req.param("id");
  const strat = strategyRunner.stopStrategyCron(id);
  if (!strat) return c.json({ success: false, error: "Strategy not found" }, 404);
  return c.json({ success: true, strategy: strat });
});

app.post("/strategy/:id/cron/tick", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const walletAddress = typeof body?.walletAddress === "string" ? body.walletAddress.trim() : "";
  const strat = strategiesStore.get(id);
  if (!strat) return c.json({ success: false, error: "Strategy not found" }, 404);
  if (
    walletAddress &&
    (strat.isBuiltin || strat.walletAddress === "4WPe9kgns88aReGsY398kFqUTpna2URdijGQgRhnFrgY")
  ) {
    strat.walletAddress = walletAddress;
    strategiesStore.set(id, strat);
  }
  const log = await strategyRunner.tickStrategy(id);
  return c.json({ success: true, log, strategy: strategiesStore.get(id) });
});

app.get("/cron/status", (c) => {
  return c.json({ success: true, ...strategyRunner.getStatus() });
});

app.get("/strategy/:id/cron/logs", (c) => {
  const id = c.req.param("id");
  return c.json({ success: true, logs: strategyRunner.getLogsForStrategy(id) });
});

app.get("/strategy/:id", (c) => {
  const id = c.req.param("id");
  const strat = strategiesStore.get(id);
  if (!strat) return c.json({ error: "Strategy not found" }, 404);
  return c.json(strat);
});

// POST /strategy/:id/simulate: Evaluates triggers against live simulated feeds and paper trades
app.post("/strategy/:id/simulate", async (c) => {
  const id = c.req.param("id");
  const strat = strategiesStore.get(id);
  if (!strat) return c.json({ error: "Strategy not found" }, 404);

  const evalResult = await paperEngine.evaluateAndSimulate(strat);
  const history = paperEngine.getPaperHistory(id);

  return c.json({
    triggered: evalResult.triggered,
    latestTrade: evalResult.trade,
    history,
  });
});

app.get("/strategy/:id/paper-trades", (c) => {
  const id = c.req.param("id");
  return c.json(paperEngine.getPaperHistory(id));
});

// GET /paper-trades/all: Returns all simulated paper trades across strategies
app.get("/paper-trades/all", (c) => {
  return c.json(paperEngine.getAllTrades());
});

const port = Number(process.env.PORT) || 3001;
if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
  seedInitialData(strategiesStore, paperEngine, undefined, { preserveActiveState: true });
  strategyRunner.start(15000);
  import("@hono/node-server").then(({ serve }) => {
    serve({
      fetch: app.fetch,
      port,
    });
    console.log(`Solana Trading Agent Backend running on http://localhost:${port}`);
  });
}

export default app;
