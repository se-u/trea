import { PacificaClient, PacificaPriceData } from "./pacifica-client.js";
import { RaydiumClient, SolanaCluster, TOKEN_MINTS } from "./raydium-client.js";

export type VenueId =
  | "raydium_devnet"
  | "raydium_mainnet"
  | "pacifica_oracle"
  | "jupiter"
  | (string & {});

export interface VenueQuote {
  venue: VenueId;
  label: string;
  role: "execution" | "reference";
  available: boolean;
  inputToken: string;
  outputToken: string;
  amountIn: number;
  expectedOut: number;
  effectivePrice: number;
  priceImpactPct: number;
  poolId?: string;
  latencyMs?: number;
  isSelected?: boolean;
  error?: string;
}

export interface QuoteComparisonResult {
  inputToken: string;
  outputToken: string;
  amountIn: number;
  slippageBps: number;
  cluster: SolanaCluster;
  selectedVenue: VenueId;
  bestReferenceVenue: VenueId | null;
  expectedOut: number;
  effectivePrice: number;
  priceDeltaPct: number;
  priceImpactPct: number;
  recommendedReason: string;
  fallbackUsed: boolean;
  quotes: VenueQuote[];
  timestamp: string;
}

export interface ExternalQuoteRequest {
  inputToken: string;
  outputToken: string;
  inputMint: string;
  outputMint: string;
  amountIn: number;
  amountAtomic: string;
  slippageBps: number;
}

export interface ExternalQuoteResponse {
  venue?: VenueId;
  label?: string;
  expectedOut: number;
  priceImpactPct?: number;
  poolId?: string;
}

export type ExternalQuoteFetcher = (
  params: ExternalQuoteRequest
) => Promise<ExternalQuoteResponse | null | undefined>;

export interface CompareSpotQuotesParams {
  inputToken: string;
  outputToken: string;
  amountIn: number;
  slippageBps?: number;
  raydiumClient?: RaydiumClient;
  pacificaClient?: PacificaClient;
  externalQuoteFetcher?: ExternalQuoteFetcher;
  timeoutMs?: number;
}

export interface QuoteComparisonServiceOptions {
  raydiumClient?: RaydiumClient;
  pacificaClient?: PacificaClient;
  externalQuoteFetcher?: ExternalQuoteFetcher;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 4000;
const STABLECOIN_SYMBOLS = new Set(["USDC", "DUSDC", "USDT", "USD", "USDP"]);

function isStableToken(symbol: string): boolean {
  const upper = symbol.trim().toUpperCase();
  return STABLECOIN_SYMBOLS.has(upper) || upper.includes("USDC");
}

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(decimals));
}

function computeEffectivePrice(
  inputToken: string,
  outputToken: string,
  amountIn: number,
  expectedOut: number
): number {
  if (amountIn <= 0 || expectedOut <= 0) return 0;
  const inStable = isStableToken(inputToken);
  const outStable = isStableToken(outputToken);
  if (inStable && !outStable) {
    return roundTo(amountIn / expectedOut, 4);
  }
  return roundTo(expectedOut / amountIn, 4);
}

function extractPacificaUsdPrice(data: PacificaPriceData | undefined): number {
  if (!data) return NaN;
  const raw = data.oracle || data.mark || data.mid;
  const parsed = raw ? parseFloat(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${ms}ms`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function resolveMintMeta(
  raydiumClient: RaydiumClient,
  cluster: SolanaCluster,
  symbol: string
): { mint: string; decimals: number } {
  const clean = symbol.trim().toUpperCase();
  if (cluster === "devnet" && typeof raydiumClient.resolveDevnetMint === "function") {
    return raydiumClient.resolveDevnetMint(clean);
  }
  if (typeof raydiumClient.resolveMint === "function") {
    return raydiumClient.resolveMint(clean);
  }
  return TOKEN_MINTS[clean] || TOKEN_MINTS.SOL;
}

function buildUnavailableQuote(params: {
  venue: VenueId;
  label: string;
  role: "execution" | "reference";
  inputToken: string;
  outputToken: string;
  amountIn: number;
  error: string;
  latencyMs?: number;
}): VenueQuote {
  return {
    venue: params.venue,
    label: params.label,
    role: params.role,
    available: false,
    inputToken: params.inputToken,
    outputToken: params.outputToken,
    amountIn: params.amountIn,
    expectedOut: 0,
    effectivePrice: 0,
    priceImpactPct: 0,
    ...(params.latencyMs !== undefined ? { latencyMs: params.latencyMs } : {}),
    error: params.error,
  };
}

async function fetchRaydiumQuote(params: {
  raydiumClient: RaydiumClient;
  cluster: SolanaCluster;
  inputToken: string;
  outputToken: string;
  inputMint: string;
  outputMint: string;
  outputDecimals: number;
  amountIn: number;
  amountAtomic: string;
  slippageBps: number;
  timeoutMs: number;
}): Promise<VenueQuote> {
  const venue: VenueId = params.cluster === "mainnet-beta" ? "raydium_mainnet" : "raydium_devnet";
  const label = params.cluster === "mainnet-beta" ? "Raydium Mainnet" : "Raydium Devnet CLMM";
  const startedAt = Date.now();

  try {
    const clmmPoolId =
      params.cluster === "devnet" && typeof params.raydiumClient.resolveDevnetClmmPoolId === "function"
        ? params.raydiumClient.resolveDevnetClmmPoolId(params.inputMint, params.outputMint)
        : undefined;

    if (clmmPoolId) {
      try {
        const clmm = await withTimeout(
          params.raydiumClient.getDevnetClmmQuoteAndTx({
            poolId: clmmPoolId,
            inputMint: params.inputMint,
            outputMint: params.outputMint,
            amountAtomic: params.amountAtomic,
            slippageBps: params.slippageBps,
            buildTx: false,
          }),
          params.timeoutMs,
          "Raydium CLMM quote"
        );
        const expectedOut = roundTo(
          Number(clmm.outputAmountAtomic) / Math.pow(10, params.outputDecimals),
          6
        );
        if (expectedOut > 0) {
          const priceImpactPct = roundTo(Math.abs(Number(clmm.priceImpactPct ?? 0)), 4);
          return {
            venue,
            label,
            role: "execution",
            available: true,
            inputToken: params.inputToken,
            outputToken: params.outputToken,
            amountIn: params.amountIn,
            expectedOut,
            effectivePrice: computeEffectivePrice(
              params.inputToken,
              params.outputToken,
              params.amountIn,
              expectedOut
            ),
            priceImpactPct,
            poolId: clmmPoolId,
            latencyMs: Date.now() - startedAt,
          };
        }
      } catch {
        // Fall through to Raydium Trade API quote if direct CLMM RPC quote fails
      }
    }

    const tradeQuote = await withTimeout(
      params.raydiumClient.getRaydiumQuote({
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        amountAtomic: params.amountAtomic,
        slippageBps: params.slippageBps,
      }),
      params.timeoutMs,
      "Raydium Trade API quote"
    );

    if (
      !tradeQuote?.success ||
      !tradeQuote.data?.outputAmount ||
      Number(tradeQuote.data.outputAmount) <= 0
    ) {
      throw new Error(tradeQuote?.msg || "No Raydium route available");
    }

    const expectedOut = roundTo(
      Number(tradeQuote.data.outputAmount) / Math.pow(10, params.outputDecimals),
      6
    );
    const priceImpactPct = roundTo(Math.abs(Number(tradeQuote.data.priceImpactPct ?? 0)), 4);

    return {
      venue,
      label: clmmPoolId ? "Raydium Devnet Trade API" : label,
      role: "execution",
      available: true,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      expectedOut,
      effectivePrice: computeEffectivePrice(
        params.inputToken,
        params.outputToken,
        params.amountIn,
        expectedOut
      ),
      priceImpactPct,
      ...(tradeQuote.data.routePlan?.[0]?.poolId
        ? { poolId: tradeQuote.data.routePlan[0].poolId }
        : {}),
      latencyMs: Date.now() - startedAt,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err || "Raydium quote failed");
    return buildUnavailableQuote({
      venue,
      label,
      role: "execution",
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      error: message,
      latencyMs: Date.now() - startedAt,
    });
  }
}

async function fetchPacificaReferenceQuote(params: {
  pacificaClient: PacificaClient;
  inputToken: string;
  outputToken: string;
  amountIn: number;
  timeoutMs: number;
}): Promise<VenueQuote> {
  const startedAt = Date.now();
  const venue: VenueId = "pacifica_oracle";
  const label = "Pacifica Oracle";

  try {
    const resolveTokenUsd = async (token: string): Promise<number> => {
      if (isStableToken(token)) return 1;
      const clean = token.trim().toUpperCase().replace("-PERP", "");
      const data = await withTimeout(
        params.pacificaClient.getPrice(clean),
        params.timeoutMs,
        `Pacifica oracle (${clean})`
      );
      const price = extractPacificaUsdPrice(data);
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error(`No Pacifica oracle price for ${clean}`);
      }
      return price;
    };

    const [inUsd, outUsd] = await Promise.all([
      resolveTokenUsd(params.inputToken),
      resolveTokenUsd(params.outputToken),
    ]);

    const expectedOut = roundTo((params.amountIn * inUsd) / outUsd, 6);
    if (expectedOut <= 0) {
      throw new Error("Pacifica oracle produced non-positive output");
    }

    return {
      venue,
      label,
      role: "reference",
      available: true,
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      expectedOut,
      effectivePrice: computeEffectivePrice(
        params.inputToken,
        params.outputToken,
        params.amountIn,
        expectedOut
      ),
      priceImpactPct: 0,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err || "Pacifica oracle failed");
    return buildUnavailableQuote({
      venue,
      label,
      role: "reference",
      inputToken: params.inputToken,
      outputToken: params.outputToken,
      amountIn: params.amountIn,
      error: message,
      latencyMs: Date.now() - startedAt,
    });
  }
}

async function fetchExternalReferenceQuote(params: {
  fetcher: ExternalQuoteFetcher;
  request: ExternalQuoteRequest;
  timeoutMs: number;
}): Promise<VenueQuote> {
  const startedAt = Date.now();
  const defaultVenue: VenueId = "jupiter";
  const defaultLabel = "Jupiter Reference";

  try {
    const res = await withTimeout(
      params.fetcher(params.request),
      params.timeoutMs,
      "External quote"
    );
    if (!res || !Number.isFinite(res.expectedOut) || res.expectedOut <= 0) {
      throw new Error("External quote unavailable");
    }

    const expectedOut = roundTo(res.expectedOut, 6);
    const venue = res.venue || defaultVenue;
    const label = res.label || defaultLabel;

    return {
      venue,
      label,
      role: "reference",
      available: true,
      inputToken: params.request.inputToken,
      outputToken: params.request.outputToken,
      amountIn: params.request.amountIn,
      expectedOut,
      effectivePrice: computeEffectivePrice(
        params.request.inputToken,
        params.request.outputToken,
        params.request.amountIn,
        expectedOut
      ),
      priceImpactPct: roundTo(Math.abs(Number(res.priceImpactPct ?? 0)), 4),
      ...(res.poolId ? { poolId: res.poolId } : {}),
      latencyMs: Date.now() - startedAt,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err || "External quote failed");
    return buildUnavailableQuote({
      venue: defaultVenue,
      label: defaultLabel,
      role: "reference",
      inputToken: params.request.inputToken,
      outputToken: params.request.outputToken,
      amountIn: params.request.amountIn,
      error: message,
      latencyMs: Date.now() - startedAt,
    });
  }
}

function buildRecommendedReason(params: {
  selectedQuote: VenueQuote;
  bestReference: VenueQuote | null;
  priceDeltaPct: number;
  fallbackUsed: boolean;
  allUnavailable: boolean;
}): string {
  if (params.allUnavailable) {
    return "All quote venues unavailable; unable to estimate output.";
  }

  const { selectedQuote, bestReference, priceDeltaPct, fallbackUsed } = params;
  if (fallbackUsed) {
    return `Primary Raydium route unavailable; falling back to ${selectedQuote.label} estimate.`;
  }

  if (!bestReference) {
    return `Routed to ${selectedQuote.label} (${selectedQuote.priceImpactPct}% impact); reference quotes unavailable.`;
  }

  if (Math.abs(priceDeltaPct) < 0.05) {
    return `Routed to ${selectedQuote.label}; output aligns within 0.05% of ${bestReference.label} (${selectedQuote.priceImpactPct}% impact).`;
  }

  if (priceDeltaPct > 0) {
    return `Routed to ${selectedQuote.label}; +${priceDeltaPct.toFixed(2)}% better output than ${bestReference.label} (${selectedQuote.priceImpactPct}% impact).`;
  }

  return `Routed to ${selectedQuote.label} for live on-chain settlement (${priceDeltaPct.toFixed(2)}% vs ${bestReference.label}, ${selectedQuote.priceImpactPct}% impact).`;
}

/**
 * Compares live Raydium execution quotes against Pacifica oracle and optional
 * external (e.g. Jupiter) reference quotes without throwing on upstream failures.
 */
export async function compareSpotQuotes(
  params: CompareSpotQuotesParams
): Promise<QuoteComparisonResult> {
  const inputToken = params.inputToken.trim().toUpperCase();
  const outputToken = params.outputToken.trim().toUpperCase();
  const slippageBps = Math.min(Math.max(Math.round(params.slippageBps ?? 50), 5), 500);
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const raydiumClient = params.raydiumClient ?? new RaydiumClient();
  const pacificaClient = params.pacificaClient ?? new PacificaClient();
  const cluster: SolanaCluster = raydiumClient.getAdapterConfig?.().cluster ?? "devnet";
  const primaryVenue: VenueId = cluster === "mainnet-beta" ? "raydium_mainnet" : "raydium_devnet";

  if (!Number.isFinite(params.amountIn) || params.amountIn <= 0) {
    return {
      inputToken,
      outputToken,
      amountIn: params.amountIn,
      slippageBps,
      cluster,
      selectedVenue: primaryVenue,
      bestReferenceVenue: null,
      expectedOut: 0,
      effectivePrice: 0,
      priceDeltaPct: 0,
      priceImpactPct: 0,
      recommendedReason: "Invalid input amount; amountIn must be greater than 0.",
      fallbackUsed: true,
      quotes: [],
      timestamp: new Date().toISOString(),
    };
  }

  const inputMeta = resolveMintMeta(raydiumClient, cluster, inputToken);
  const outputMeta = resolveMintMeta(raydiumClient, cluster, outputToken);
  const amountAtomic = Math.max(
    1,
    Math.floor(params.amountIn * Math.pow(10, inputMeta.decimals))
  ).toString();

  const quoteTasks: Array<Promise<VenueQuote>> = [
    fetchRaydiumQuote({
      raydiumClient,
      cluster,
      inputToken,
      outputToken,
      inputMint: inputMeta.mint,
      outputMint: outputMeta.mint,
      outputDecimals: outputMeta.decimals,
      amountIn: params.amountIn,
      amountAtomic,
      slippageBps,
      timeoutMs,
    }),
    fetchPacificaReferenceQuote({
      pacificaClient,
      inputToken,
      outputToken,
      amountIn: params.amountIn,
      timeoutMs,
    }),
  ];

  if (params.externalQuoteFetcher) {
    quoteTasks.push(
      fetchExternalReferenceQuote({
        fetcher: params.externalQuoteFetcher,
        request: {
          inputToken,
          outputToken,
          inputMint: inputMeta.mint,
          outputMint: outputMeta.mint,
          amountIn: params.amountIn,
          amountAtomic,
          slippageBps,
        },
        timeoutMs,
      })
    );
  }

  const quotes = await Promise.all(quoteTasks);
  const raydiumQuote = quotes[0];
  const referenceQuotes = quotes.filter((q) => q.role === "reference" && q.available);

  const bestReference =
    referenceQuotes.length > 0
      ? referenceQuotes.reduce((best, curr) =>
          curr.expectedOut > best.expectedOut ? curr : best
        )
      : null;

  const availableQuotes = quotes.filter((q) => q.available);
  const selectedQuote = raydiumQuote.available
    ? raydiumQuote
    : availableQuotes[0] ?? raydiumQuote;

  const fallbackUsed = !raydiumQuote.available;
  const allUnavailable = availableQuotes.length === 0;

  if (!allUnavailable) {
    selectedQuote.isSelected = true;
  }

  const priceDeltaPct =
    !allUnavailable && bestReference && bestReference.expectedOut > 0
      ? roundTo(
          ((selectedQuote.expectedOut - bestReference.expectedOut) /
            bestReference.expectedOut) *
            100,
          4
        )
      : 0;

  const recommendedReason = buildRecommendedReason({
    selectedQuote,
    bestReference,
    priceDeltaPct,
    fallbackUsed,
    allUnavailable,
  });

  return {
    inputToken,
    outputToken,
    amountIn: params.amountIn,
    slippageBps,
    cluster,
    selectedVenue: selectedQuote.venue,
    bestReferenceVenue: bestReference ? bestReference.venue : null,
    expectedOut: selectedQuote.expectedOut,
    effectivePrice: selectedQuote.effectivePrice,
    priceDeltaPct,
    priceImpactPct: selectedQuote.priceImpactPct,
    recommendedReason,
    fallbackUsed,
    quotes,
    timestamp: new Date().toISOString(),
  };
}

export class QuoteComparisonService {
  private readonly defaults: QuoteComparisonServiceOptions;

  constructor(options: QuoteComparisonServiceOptions = {}) {
    this.defaults = options;
  }

  async compareSpotQuotes(
    params: CompareSpotQuotesParams
  ): Promise<QuoteComparisonResult> {
    return compareSpotQuotes({
      ...params,
      raydiumClient: params.raydiumClient ?? this.defaults.raydiumClient,
      pacificaClient: params.pacificaClient ?? this.defaults.pacificaClient,
      externalQuoteFetcher:
        params.externalQuoteFetcher ?? this.defaults.externalQuoteFetcher,
      timeoutMs: params.timeoutMs ?? this.defaults.timeoutMs,
    });
  }
}
