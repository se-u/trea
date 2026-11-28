import { describe, it, expect, vi, afterEach } from "vitest";
import {
  QuoteComparisonService,
  compareSpotQuotes,
  type ExternalQuoteFetcher,
  type QuoteComparisonResult,
  type VenueQuote,
} from "../services/quote-router.js";
import {
  RAYDIUM_DEVNET_CLMM_POOLS,
  RaydiumClient,
  TOKEN_MINTS,
} from "../services/raydium-client.js";
import { PacificaClient } from "../services/pacifica-client.js";
import { DEVNET_SPL_MINTS } from "../services/wallet-transfer.js";

function makeMockPacifica(
  prices: Record<string, { oracle?: string; mark?: string; mid?: string }>
): PacificaClient {
  return {
    getPrice: vi.fn().mockImplementation(async (symbol: string) => {
      const clean = symbol.toUpperCase().replace("-PERP", "");
      const entry = prices[clean];
      if (!entry) return undefined;
      return { symbol: clean, ...entry };
    }),
  } as unknown as PacificaClient;
}

function makeMockRaydium(overrides: Partial<Record<keyof RaydiumClient, any>> = {}): RaydiumClient {
  return {
    getAdapterConfig: vi.fn().mockReturnValue({
      cluster: "devnet",
      swapProvider: "raydium",
      raydiumTradeBaseUrl: "https://transaction-v1-devnet.raydium.io",
      raydiumUsdcMint: DEVNET_SPL_MINTS.USDC.mint,
    }),
    resolveDevnetMint: vi.fn().mockImplementation((symbol: string) => {
      const clean = symbol.toUpperCase();
      if (clean === "SOL") return TOKEN_MINTS.SOL;
      if (clean === "DUSDC") {
        return { mint: DEVNET_SPL_MINTS.dUSDC.mint, decimals: DEVNET_SPL_MINTS.dUSDC.decimals };
      }
      if (clean === "USDC") {
        return { mint: DEVNET_SPL_MINTS.USDC.mint, decimals: DEVNET_SPL_MINTS.USDC.decimals };
      }
      if (clean === "DRAY") {
        return { mint: DEVNET_SPL_MINTS.dRAY.mint, decimals: DEVNET_SPL_MINTS.dRAY.decimals };
      }
      return TOKEN_MINTS[clean] || TOKEN_MINTS.SOL;
    }),
    resolveMint: vi.fn().mockImplementation((symbol: string) => {
      const clean = symbol.toUpperCase();
      return TOKEN_MINTS[clean] || TOKEN_MINTS.SOL;
    }),
    resolveDevnetClmmPoolId: vi.fn().mockImplementation((inputMint: string, outputMint: string) => {
      return RAYDIUM_DEVNET_CLMM_POOLS[`${inputMint}->${outputMint}`];
    }),
    getDevnetClmmQuoteAndTx: vi.fn().mockResolvedValue({
      outputAmountAtomic: "540541000", // 0.540541 SOL
      priceImpactPct: 0.18,
    }),
    getRaydiumQuote: vi.fn().mockResolvedValue({
      id: "mock-quote",
      success: false,
      msg: "No route",
    }),
    ...overrides,
  } as unknown as RaydiumClient;
}

describe("QuoteComparisonService / compareSpotQuotes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("compares Raydium Devnet CLMM against Pacifica oracle and external Jupiter quote", async () => {
    const raydiumClient = makeMockRaydium();
    // 100 dUSDC -> SOL: Pacifica oracle SOL = $180 -> 0.555556 SOL
    const pacificaClient = makeMockPacifica({
      SOL: { oracle: "180.00", mark: "180.50" },
    });
    const externalQuoteFetcher: ExternalQuoteFetcher = vi.fn().mockResolvedValue({
      venue: "jupiter",
      label: "Jupiter Aggregator",
      expectedOut: 0.554,
      priceImpactPct: 0.04,
    });

    const service = new QuoteComparisonService();
    const result: QuoteComparisonResult = await service.compareSpotQuotes({
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountIn: 100,
      slippageBps: 50,
      raydiumClient,
      pacificaClient,
      externalQuoteFetcher,
    });

    expect(result.cluster).toBe("devnet");
    expect(result.selectedVenue).toBe("raydium_devnet");
    expect(result.bestReferenceVenue).toBe("pacifica_oracle");
    expect(result.fallbackUsed).toBe(false);
    expect(result.expectedOut).toBeCloseTo(0.540541, 6);
    expect(result.effectivePrice).toBeCloseTo(185, 2);
    expect(result.priceImpactPct).toBe(0.18);

    // (0.540541 - 0.555556) / 0.555556 * 100 = -2.7027%
    expect(result.priceDeltaPct).toBeCloseTo(-2.7027, 2);
    expect(result.recommendedReason).toContain("Raydium Devnet CLMM");
    expect(result.recommendedReason).toContain("Pacifica Oracle");

    expect(result.quotes).toHaveLength(3);
    const selected = result.quotes.find((q: VenueQuote) => q.venue === "raydium_devnet");
    expect(selected?.isSelected).toBe(true);
    expect(selected?.poolId).toBe(
      RAYDIUM_DEVNET_CLMM_POOLS[`${DEVNET_SPL_MINTS.dUSDC.mint}->${TOKEN_MINTS.SOL.mint}`]
    );
    expect((raydiumClient.getDevnetClmmQuoteAndTx as any)).toHaveBeenCalledWith(
      expect.objectContaining({
        buildTx: false,
        slippageBps: 50,
      })
    );
  });

  it("computes positive priceDeltaPct when Raydium outperforms best reference", async () => {
    const raydiumClient = makeMockRaydium({
      // 1 SOL -> 202 dUSDC
      getDevnetClmmQuoteAndTx: vi.fn().mockResolvedValue({
        outputAmountAtomic: "202000000",
        priceImpactPct: 0.05,
      }),
    });
    const pacificaClient = makeMockPacifica({
      SOL: { oracle: "200.00" },
    });
    const externalQuoteFetcher: ExternalQuoteFetcher = vi.fn().mockResolvedValue({
      expectedOut: 199.5,
      priceImpactPct: 0.08,
    });

    const result = await compareSpotQuotes({
      inputToken: "SOL",
      outputToken: "dUSDC",
      amountIn: 1,
      raydiumClient,
      pacificaClient,
      externalQuoteFetcher,
    });

    expect(result.selectedVenue).toBe("raydium_devnet");
    expect(result.bestReferenceVenue).toBe("pacifica_oracle");
    expect(result.expectedOut).toBe(202);
    expect(result.effectivePrice).toBe(202);
    expect(result.priceDeltaPct).toBe(1);
    expect(result.recommendedReason).toContain("+1.00% better output");
  });

  it("falls back to Raydium Trade API when Devnet CLMM RPC fails", async () => {
    const raydiumClient = makeMockRaydium({
      getDevnetClmmQuoteAndTx: vi.fn().mockRejectedValue(new Error("RPC tick array error")),
      getRaydiumQuote: vi.fn().mockResolvedValue({
        id: "trade-api-1",
        success: true,
        data: {
          swapType: "BaseIn",
          inputMint: DEVNET_SPL_MINTS.dUSDC.mint,
          inputAmount: "100000000",
          outputMint: TOKEN_MINTS.SOL.mint,
          outputAmount: "550000000",
          otherAmountThreshold: "547250000",
          slippageBps: 50,
          priceImpactPct: 0.32,
          routePlan: [
            {
              poolId: "PoolFallback1111111111111111111111111111111",
              inputMint: DEVNET_SPL_MINTS.dUSDC.mint,
              outputMint: TOKEN_MINTS.SOL.mint,
              feeMint: DEVNET_SPL_MINTS.dUSDC.mint,
              feeRate: 25,
              feeAmount: "250000",
            },
          ],
        },
      }),
    });
    const pacificaClient = makeMockPacifica({
      SOL: { oracle: "181.818182" },
    });

    const result = await compareSpotQuotes({
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountIn: 100,
      raydiumClient,
      pacificaClient,
    });

    expect(result.selectedVenue).toBe("raydium_devnet");
    expect(result.fallbackUsed).toBe(false);
    expect(result.expectedOut).toBe(0.55);
    expect(result.priceImpactPct).toBe(0.32);
    expect(result.quotes[0].poolId).toBe("PoolFallback1111111111111111111111111111111");
  });

  it("never crashes when external quote API rejects or times out", async () => {
    const raydiumClient = makeMockRaydium();
    const pacificaClient = makeMockPacifica({
      SOL: { oracle: "185.00" },
    });

    const failingFetcher: ExternalQuoteFetcher = vi
      .fn()
      .mockRejectedValue(new Error("Jupiter HTTP 503"));

    const failedResult = await compareSpotQuotes({
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountIn: 100,
      raydiumClient,
      pacificaClient,
      externalQuoteFetcher: failingFetcher,
    });

    expect(failedResult.selectedVenue).toBe("raydium_devnet");
    expect(failedResult.fallbackUsed).toBe(false);
    expect(failedResult.bestReferenceVenue).toBe("pacifica_oracle");
    const jupiterFail = failedResult.quotes.find((q) => q.venue === "jupiter");
    expect(jupiterFail?.available).toBe(false);
    expect(jupiterFail?.error).toContain("Jupiter HTTP 503");

    const hangingFetcher: ExternalQuoteFetcher = vi.fn(
      () => new Promise<never>(() => {})
    );

    const timedOutResult = await compareSpotQuotes({
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountIn: 100,
      raydiumClient,
      pacificaClient,
      externalQuoteFetcher: hangingFetcher,
      timeoutMs: 30,
    });

    expect(timedOutResult.selectedVenue).toBe("raydium_devnet");
    expect(timedOutResult.fallbackUsed).toBe(false);
    const jupiterTimeout = timedOutResult.quotes.find((q) => q.venue === "jupiter");
    expect(jupiterTimeout?.available).toBe(false);
    expect(jupiterTimeout?.error).toContain("timed out");
  });

  it("falls back to Pacifica oracle if Raydium CLMM and Trade API both fail", async () => {
    const raydiumClient = makeMockRaydium({
      getDevnetClmmQuoteAndTx: vi.fn().mockRejectedValue(new Error("Devnet RPC down")),
      getRaydiumQuote: vi.fn().mockRejectedValue(new Error("Trade API down")),
    });
    const pacificaClient = makeMockPacifica({
      SOL: { oracle: "200.00" },
    });

    const result = await compareSpotQuotes({
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountIn: 100,
      raydiumClient,
      pacificaClient,
    });

    expect(result.selectedVenue).toBe("pacifica_oracle");
    expect(result.bestReferenceVenue).toBe("pacifica_oracle");
    expect(result.fallbackUsed).toBe(true);
    expect(result.expectedOut).toBe(0.5);
    expect(result.effectivePrice).toBe(200);
    expect(result.priceDeltaPct).toBe(0);
    expect(result.recommendedReason).toContain("falling back to Pacifica Oracle");

    const raydiumEntry = result.quotes.find((q) => q.venue === "raydium_devnet");
    expect(raydiumEntry?.available).toBe(false);
    expect(raydiumEntry?.error).toContain("Trade API down");
  });

  it("handles total upstream outage and invalid amountIn without throwing", async () => {
    const raydiumClient = makeMockRaydium({
      getDevnetClmmQuoteAndTx: vi.fn().mockRejectedValue(new Error("CLMM down")),
      getRaydiumQuote: vi.fn().mockRejectedValue(new Error("Trade API down")),
    });
    const pacificaClient = {
      getPrice: vi.fn().mockRejectedValue(new Error("Pacifica offline")),
    } as unknown as PacificaClient;

    const service = new QuoteComparisonService({
      raydiumClient,
      pacificaClient,
      externalQuoteFetcher: vi.fn().mockRejectedValue(new Error("Jupiter offline")),
    });

    const outage = await service.compareSpotQuotes({
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountIn: 50,
    });

    expect(outage.selectedVenue).toBe("raydium_devnet");
    expect(outage.bestReferenceVenue).toBeNull();
    expect(outage.fallbackUsed).toBe(true);
    expect(outage.expectedOut).toBe(0);
    expect(outage.priceDeltaPct).toBe(0);
    expect(outage.recommendedReason).toContain("All quote venues unavailable");
    expect(outage.quotes.every((q) => !q.available)).toBe(true);

    const invalid = await service.compareSpotQuotes({
      inputToken: "dUSDC",
      outputToken: "SOL",
      amountIn: 0,
    });

    expect(invalid.fallbackUsed).toBe(true);
    expect(invalid.expectedOut).toBe(0);
    expect(invalid.quotes).toHaveLength(0);
    expect(invalid.recommendedReason).toContain("amountIn must be greater than 0");
  });
});
