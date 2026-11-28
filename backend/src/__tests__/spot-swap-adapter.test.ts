import { describe, it, expect, vi, afterEach } from "vitest";
import {
  Keypair,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  CIRCLE_DEVNET_USDC_MINT,
  RAYDIUM_DEVNET_CLMM_POOLS,
  RAYDIUM_MAINNET_TRADE_API_URL,
  RaydiumClient,
  SpotSwapAdapter,
  TOKEN_MINTS,
} from "../services/raydium-client.js";
import { DEVNET_SPL_MINTS } from "../services/wallet-transfer.js";
import { PacificaClient } from "../services/pacifica-client.js";

function makeDummyVersionedTxBase64(payer: Keypair): string {
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  return Buffer.from(tx.serialize()).toString("base64");
}

function makeMockPacifica(solPrice = 200, btcPrice = 95000): PacificaClient {
  return {
    getPrice: vi.fn().mockImplementation(async (symbol: string) => ({
      symbol,
      mark: symbol === "BTC" ? String(btcPrice) : String(solPrice),
    })),
  } as unknown as PacificaClient;
}

function makeMockConnection() {
  return {
    sendRawTransaction: vi
      .fn()
      .mockResolvedValue("5MockLiveSwapSig11111111111111111111111111111111"),
    confirmTransaction: vi.fn().mockResolvedValue({ value: { err: null } }),
  } as any;
}

describe("SpotSwapAdapter / RaydiumClient", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("exports SpotSwapAdapter alias and resolves Devnet SPL mints cleanly", () => {
    expect(SpotSwapAdapter).toBe(RaydiumClient);

    const defaultClient = new RaydiumClient();
    expect(defaultClient.resolveDevnetMint("SOL").mint).toBe(TOKEN_MINTS.SOL.mint);
    expect(defaultClient.resolveDevnetMint("USDC").mint).toBe(CIRCLE_DEVNET_USDC_MINT);
    expect(defaultClient.resolveDevnetMint("dUSDC").mint).toBe(DEVNET_SPL_MINTS.dUSDC.mint);
    expect(defaultClient.resolveDevnetMint("dRAY").mint).toBe(DEVNET_SPL_MINTS.dRAY.mint);

    const overrideMint = Keypair.generate().publicKey.toBase58();
    const customClient = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(),
      { raydiumDevnetUsdcMint: overrideMint }
    );
    expect(customClient.resolveDevnetMint("USDC").mint).toBe(overrideMint);
  });

  it("routes mainnet-beta cleanly through Raydium Mainnet Trade API", async () => {
    const signer = Keypair.generate();
    const mockConn = makeMockConnection();
    const mockPacifica = makeMockPacifica(200);

    const client = new RaydiumClient(
      "https://api.mainnet-beta.solana.com",
      mockPacifica,
      {
        cluster: "mainnet-beta",
        connection: mockConn,
      }
    );
    expect(client.getAdapterConfig().raydiumTradeBaseUrl).toBe(RAYDIUM_MAINNET_TRADE_API_URL);

    const raydiumHttp = (client as any).raydiumHttp;
    const getSpy = vi.spyOn(raydiumHttp, "get").mockResolvedValue({
      data: {
        id: "ray-main-1",
        success: true,
        data: {
          swapType: "BaseIn",
          inputMint: TOKEN_MINTS.USDC.mint,
          inputAmount: "50000000",
          outputMint: TOKEN_MINTS.SOL.mint,
          outputAmount: "250000000",
          otherAmountThreshold: "248750000",
          slippageBps: 50,
          priceImpactPct: 0.02,
          routePlan: [
            {
              poolId: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
              inputMint: TOKEN_MINTS.USDC.mint,
              outputMint: TOKEN_MINTS.SOL.mint,
              feeMint: TOKEN_MINTS.USDC.mint,
              feeRate: 2500,
              feeAmount: "125000",
            },
          ],
        },
      },
    });
    const postSpy = vi.spyOn(raydiumHttp, "post").mockResolvedValue({
      data: {
        id: "ray-main-tx-1",
        success: true,
        data: [{ transaction: makeDummyVersionedTxBase64(signer) }],
      },
    });

    const res = await client.executeSpotTrade({
      side: "buy",
      asset: "SOL",
      amountUsd: 50,
      slippageBps: 50,
      signerKeypair: signer,
      executeLive: true,
    });

    expect(getSpy).toHaveBeenCalledWith(
      "/compute/swap-base-in",
      expect.objectContaining({
        params: expect.objectContaining({
          inputMint: TOKEN_MINTS.USDC.mint,
          outputMint: TOKEN_MINTS.SOL.mint,
          amount: "50000000",
          slippageBps: 50,
        }),
      })
    );
    expect(postSpy).toHaveBeenCalledWith(
      "/transaction/swap-base-in",
      expect.objectContaining({
        wallet: signer.publicKey.toBase58(),
      })
    );
    expect(mockConn.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(res.mode).toBe("live");
    expect(res.quoteSource).toBe("raydium_mainnet");
    expect(res.outputAmount).toBe(0.25);
    expect(res.fillPriceUsd).toBe(200);
    expect(res.explorerUrl).toBe(
      "https://explorer.solana.com/tx/5MockLiveSwapSig11111111111111111111111111111111"
    );
  });

  it("respects env SOLANA_CLUSTER=mainnet-beta even without explicit constructor options", async () => {
    process.env.SOLANA_CLUSTER = "mainnet-beta";
    const client = new RaydiumClient(
      "https://api.mainnet-beta.solana.com",
      makeMockPacifica(200)
    );

    const rayGet = vi.spyOn((client as any).raydiumHttp, "get").mockResolvedValue({
      data: {
        id: "ray-main-paper",
        success: true,
        data: {
          swapType: "BaseIn",
          inputMint: TOKEN_MINTS.USDC.mint,
          inputAmount: "20000000",
          outputMint: TOKEN_MINTS.SOL.mint,
          outputAmount: "100000000",
          otherAmountThreshold: "99500000",
          slippageBps: 50,
          priceImpactPct: 0.01,
          routePlan: [
            {
              poolId: "pool1",
              inputMint: TOKEN_MINTS.USDC.mint,
              outputMint: TOKEN_MINTS.SOL.mint,
              feeMint: TOKEN_MINTS.USDC.mint,
              feeRate: 2500,
              feeAmount: "10000",
            },
          ],
        },
      },
    });

    const res = await client.executeSpotTrade({
      side: "buy",
      asset: "SOL",
      amountUsd: 20,
      executeLive: false,
    });

    expect(rayGet).toHaveBeenCalledTimes(1);
    expect(res.mode).toBe("paper");
    expect(res.quoteSource).toBe("raydium_mainnet");
    expect(res.outputAmount).toBe(0.1);
  });

  it("executes Raydium Devnet Trade API live swap even on realistic devnet pool priceImpactPct (e.g. 29.72%)", async () => {
    const signer = Keypair.generate();
    const mockConn = makeMockConnection();

    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(200),
      {
        cluster: "devnet",
        connection: mockConn,
      }
    );

    const raydiumHttp = (client as any).raydiumHttp;
    const computeResponse = {
      id: "ray-compute-1",
      success: true,
      version: "V1",
      data: {
        swapType: "BaseIn",
        inputMint: TOKEN_MINTS.SOL.mint,
        inputAmount: "100000000",
        outputMint: CIRCLE_DEVNET_USDC_MINT,
        outputAmount: "20000000",
        otherAmountThreshold: "19900000",
        slippageBps: 50,
        priceImpactPct: 29.72,
        routePlan: [
          {
            poolId: "CYKoEMuVJDgSPFwyD5cZNuYT2YRUvtK3PUXhtD6fkLFm",
            inputMint: TOKEN_MINTS.SOL.mint,
            outputMint: CIRCLE_DEVNET_USDC_MINT,
            feeMint: TOKEN_MINTS.SOL.mint,
            feeRate: 2500,
            feeAmount: "250000",
          },
        ],
      },
    };

    const rayGet = vi.spyOn(raydiumHttp, "get").mockResolvedValue({ data: computeResponse });
    const rayPost = vi.spyOn(raydiumHttp, "post").mockResolvedValue({
      data: {
        id: "ray-tx-1",
        success: true,
        version: "V1",
        data: [{ transaction: makeDummyVersionedTxBase64(signer) }],
      },
    });

    const res = await client.executeSpotTrade({
      side: "sell",
      asset: "SOL",
      inputToken: "SOL",
      outputToken: "USDC",
      amountUsd: 20,
      amountToken: 0.1,
      slippageBps: 50,
      signerKeypair: signer,
      executeLive: true,
    });

    expect(rayGet).toHaveBeenCalledWith(
      "/compute/swap-base-in",
      expect.objectContaining({
        params: expect.objectContaining({
          inputMint: TOKEN_MINTS.SOL.mint,
          outputMint: CIRCLE_DEVNET_USDC_MINT,
          amount: "100000000",
          slippageBps: 50,
          txVersion: "V0",
        }),
      })
    );
    expect(rayPost).toHaveBeenCalledWith(
      "/transaction/swap-base-in",
      expect.objectContaining({
        wallet: signer.publicKey.toBase58(),
        wrapSol: true,
        unwrapSol: false,
        txVersion: "V0",
      })
    );
    expect(mockConn.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(mockConn.confirmTransaction).toHaveBeenCalledTimes(1);
    expect(res.mode).toBe("live");
    expect(res.quoteSource).toBe("raydium_devnet");
    expect(res.outputAmount).toBe(20);
    expect(res.priceImpactPct).toBe(29.72);
    expect(res.explorerUrl).toContain("cluster=devnet");
  });

  it("falls back to Pacifica oracle paper fill when explicit maxPriceImpactPct is exceeded and strictLive is false", async () => {
    const signer = Keypair.generate();

    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(200),
      { cluster: "devnet", maxPriceImpactPct: 0.5 }
    );

    const raydiumHttp = (client as any).raydiumHttp;
    vi.spyOn(raydiumHttp, "get").mockResolvedValue({
      data: {
        id: "ray-high-impact",
        success: true,
        data: {
          swapType: "BaseIn",
          inputMint: TOKEN_MINTS.SOL.mint,
          inputAmount: "100000000",
          outputMint: CIRCLE_DEVNET_USDC_MINT,
          outputAmount: "1477959",
          otherAmountThreshold: "1470569",
          slippageBps: 50,
          priceImpactPct: 7.9,
          routePlan: [{ poolId: "pool1", inputMint: "a", outputMint: "b", feeMint: "a", feeRate: 400, feeAmount: "1" }],
        },
      },
    });
    const rayPost = vi.spyOn(raydiumHttp, "post");

    const res = await client.executeSpotTrade({
      side: "sell",
      asset: "SOL",
      inputToken: "SOL",
      outputToken: "USDC",
      amountUsd: 20,
      amountToken: 0.1,
      slippageBps: 50,
      signerKeypair: signer,
      executeLive: true,
    });

    expect(rayPost).not.toHaveBeenCalled();
    expect(res.mode).toBe("paper");
    expect(res.quoteSource).toBe("pacifica_oracle_fallback");
    expect(res.outputAmount).toBe(20);
    expect(res.note).toContain("7.9%");
  });

  it("throws instead of silently falling back to paper when strictLive is true", async () => {
    const signer = Keypair.generate();

    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(200, 95000),
      { cluster: "devnet" }
    );

    vi.spyOn((client as any).raydiumHttp, "get").mockResolvedValue({
      data: { id: "no-route", success: false, msg: "ROUTE_NOT_FOUND" },
    });

    await expect(
      client.executeSpotTrade({
        side: "buy",
        asset: "BTC",
        amountUsd: 100,
        slippageBps: 50,
        signerKeypair: signer,
        executeLive: true,
        strictLive: true,
      })
    ).rejects.toThrow(/ROUTE_NOT_FOUND/);
  });

  it("falls back to Pacifica oracle paper fill when Raydium Devnet has no route and strictLive is false", async () => {
    const signer = Keypair.generate();

    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(200, 95000),
      { cluster: "devnet" }
    );

    vi.spyOn((client as any).raydiumHttp, "get").mockResolvedValue({
      data: { id: "no-route", success: false, msg: "ROUTE_NOT_FOUND" },
    });

    const res = await client.executeSpotTrade({
      side: "buy",
      asset: "BTC",
      amountUsd: 100,
      slippageBps: 50,
      signerKeypair: signer,
      executeLive: true,
    });

    expect(res.mode).toBe("paper");
    expect(res.quoteSource).toBe("pacifica_oracle_fallback");
    expect(res.note).toContain("ROUTE_NOT_FOUND");
  });

  it("never swallows Insufficient balance errors on Raydium RPC", async () => {
    const signer = Keypair.generate();
    const mockConn = {
      sendRawTransaction: vi
        .fn()
        .mockRejectedValue(new Error("Simulation failed: insufficient lamports 0, need 100000000")),
      confirmTransaction: vi.fn(),
    } as any;

    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(200),
      {
        cluster: "devnet",
        connection: mockConn,
      }
    );

    vi.spyOn((client as any).raydiumHttp, "get").mockResolvedValue({
      data: {
        id: "ray-ok",
        success: true,
        data: {
          swapType: "BaseIn",
          inputMint: TOKEN_MINTS.SOL.mint,
          inputAmount: "100000000",
          outputMint: CIRCLE_DEVNET_USDC_MINT,
          outputAmount: "20000000",
          otherAmountThreshold: "19900000",
          slippageBps: 50,
          priceImpactPct: 0.1,
          routePlan: [{ poolId: "pool1", inputMint: "a", outputMint: "b", feeMint: "a", feeRate: 400, feeAmount: "1" }],
        },
      },
    });
    vi.spyOn((client as any).raydiumHttp, "post").mockResolvedValue({
      data: {
        id: "ray-tx",
        success: true,
        data: [{ transaction: makeDummyVersionedTxBase64(signer) }],
      },
    });

    await expect(
      client.executeSpotTrade({
        side: "sell",
        asset: "SOL",
        inputToken: "SOL",
        outputToken: "USDC",
        amountUsd: 20,
        amountToken: 0.1,
        slippageBps: 50,
        signerKeypair: signer,
        executeLive: true,
      })
    ).rejects.toThrow(/insufficient/i);
  });

  it("routes dUSDC <-> dRAY and dRAY -> SOL through Raydium Devnet Trade API when useDevnetClmm is false", async () => {
    const signer = Keypair.generate();
    const mockConn = makeMockConnection();
    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(200),
      { cluster: "devnet", useDevnetClmm: false, connection: mockConn }
    );

    const rayGet = vi
      .spyOn((client as any).raydiumHttp, "get")
      .mockResolvedValueOnce({
        data: {
          id: "ray-dusdc-dray",
          success: true,
          data: {
            swapType: "BaseIn",
            inputMint: DEVNET_SPL_MINTS.dUSDC.mint,
            inputAmount: "20000000",
            outputMint: DEVNET_SPL_MINTS.dRAY.mint,
            outputAmount: "8000000",
            otherAmountThreshold: "7960000",
            slippageBps: 50,
            priceImpactPct: 0.1,
            routePlan: [{ poolId: "pool-ray", inputMint: DEVNET_SPL_MINTS.dUSDC.mint, outputMint: DEVNET_SPL_MINTS.dRAY.mint, feeMint: DEVNET_SPL_MINTS.dUSDC.mint, feeRate: 2500, feeAmount: "50000" }],
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          id: "ray-dray-sol",
          success: true,
          data: {
            swapType: "BaseIn",
            inputMint: DEVNET_SPL_MINTS.dRAY.mint,
            inputAmount: "8000000",
            outputMint: TOKEN_MINTS.SOL.mint,
            outputAmount: "100000000",
            otherAmountThreshold: "99500000",
            slippageBps: 50,
            priceImpactPct: 0.1,
            routePlan: [{ poolId: "pool-sol", inputMint: DEVNET_SPL_MINTS.dRAY.mint, outputMint: TOKEN_MINTS.SOL.mint, feeMint: DEVNET_SPL_MINTS.dRAY.mint, feeRate: 2500, feeAmount: "20000" }],
          },
        },
      });

    vi.spyOn((client as any).raydiumHttp, "post").mockResolvedValue({
      data: {
        id: "ray-tx",
        success: true,
        data: [{ transaction: makeDummyVersionedTxBase64(signer) }],
      },
    });

    const buyRes = await client.executeSpotTrade({
      side: "buy",
      asset: "dRAY",
      inputToken: "dUSDC",
      outputToken: "dRAY",
      amountUsd: 20,
      signerKeypair: signer,
      executeLive: true,
    });
    expect(buyRes.mode).toBe("live");
    expect(buyRes.quoteSource).toBe("raydium_devnet");
    expect(buyRes.outputToken).toBe("dRAY");
    expect(buyRes.outputAmount).toBe(8);

    const sellRes = await client.executeSpotTrade({
      side: "sell",
      asset: "dRAY",
      inputToken: "dRAY",
      outputToken: "SOL",
      amountUsd: 20,
      amountToken: 8,
      signerKeypair: signer,
      executeLive: true,
    });
    expect(sellRes.mode).toBe("live");
    expect(sellRes.quoteSource).toBe("raydium_devnet");
    expect(sellRes.outputToken).toBe("SOL");
    expect(sellRes.outputAmount).toBe(0.1);
    expect(rayGet).toHaveBeenCalledTimes(2);
  });

  it("routes SOL <-> dUSDC and SOL <-> dRAY directly through deep Devnet CLMM pools with low price impact", async () => {
    const signer = Keypair.generate();
    const mockConn = makeMockConnection();
    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(145),
      { cluster: "devnet", useDevnetClmm: true, connection: mockConn }
    );

    expect(
      client.resolveDevnetClmmPoolId(TOKEN_MINTS.SOL.mint, DEVNET_SPL_MINTS.dUSDC.mint)
    ).toBe(RAYDIUM_DEVNET_CLMM_POOLS[`${TOKEN_MINTS.SOL.mint}->${DEVNET_SPL_MINTS.dUSDC.mint}`]);
    expect(
      client.resolveDevnetClmmPoolId(TOKEN_MINTS.SOL.mint, DEVNET_SPL_MINTS.dRAY.mint)
    ).toBe(RAYDIUM_DEVNET_CLMM_POOLS[`${TOKEN_MINTS.SOL.mint}->${DEVNET_SPL_MINTS.dRAY.mint}`]);

    const dummyTx = VersionedTransaction.deserialize(
      Buffer.from(makeDummyVersionedTxBase64(signer), "base64")
    );
    const clmmSpy = vi.spyOn(client, "getDevnetClmmQuoteAndTx").mockResolvedValue({
      outputAmountAtomic: "20439816",
      priceImpactPct: 0,
      transaction: dummyTx,
      signers: [signer],
    });
    const tradeApiSpy = vi.spyOn((client as any).raydiumHttp, "get");

    const res = await client.executeSpotTrade({
      side: "sell",
      asset: "SOL",
      inputToken: "SOL",
      outputToken: "dUSDC",
      amountUsd: 10,
      amountToken: 0.140944,
      slippageBps: 50,
      signerKeypair: signer,
      executeLive: true,
      strictLive: true,
    });

    expect(tradeApiSpy).not.toHaveBeenCalled();
    expect(clmmSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "FXAXqgjNK6JVzVV2frumKTEuxC8hTEUhVTJTRhMMwLmM",
        inputMint: TOKEN_MINTS.SOL.mint,
        outputMint: DEVNET_SPL_MINTS.dUSDC.mint,
        buildTx: true,
      })
    );
    expect(mockConn.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(res.mode).toBe("live");
    expect(res.quoteSource).toBe("raydium_devnet");
    expect(res.poolId).toBe("FXAXqgjNK6JVzVV2frumKTEuxC8hTEUhVTJTRhMMwLmM");
    expect(res.outputAmount).toBe(20.439816);
    expect(res.priceImpactPct).toBe(0);
    expect(res.fillPriceUsd).toBe(145.0208);
    expect(res.amountUsd).toBe(20.44);
    expect(res.explorerUrl).toContain("cluster=devnet");
  });

  it("sizes SOL input from live CLMM rate when swapping to a USD/dUSDC target and computes non-inverted fillPriceUsd", async () => {
    const signer = Keypair.generate();
    const mockConn = makeMockConnection();
    const client = new RaydiumClient(
      "https://api.devnet.solana.com",
      makeMockPacifica(71),
      { cluster: "devnet", useDevnetClmm: true, connection: mockConn }
    );

    const dummyTx = VersionedTransaction.deserialize(
      Buffer.from(makeDummyVersionedTxBase64(signer), "base64")
    );
    const clmmSpy = vi.spyOn(client, "getDevnetClmmQuoteAndTx").mockResolvedValue({
      inputAmountUsed: 0.344778,
      outputAmountAtomic: "50000000",
      priceImpactPct: 0.0001,
      transaction: dummyTx,
      signers: [signer],
    });

    const res = await client.executeSpotTrade({
      side: "buy",
      asset: "dUSDC",
      inputToken: "SOL",
      outputToken: "dUSDC",
      amountUsd: 50,
      slippageBps: 50,
      signerKeypair: signer,
      executeLive: true,
      strictLive: true,
    });

    expect(clmmSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "FXAXqgjNK6JVzVV2frumKTEuxC8hTEUhVTJTRhMMwLmM",
        usdTargetForSolInput: 50,
        outputTokenIsStable: true,
      })
    );
    expect(res.inputAmount).toBe(0.344778);
    expect(res.outputAmount).toBe(50);
    expect(res.amountUsd).toBe(50);
    expect(res.fillPriceUsd).toBe(145.0209);
    expect(res.priceImpactPct).toBe(0.0001);
  });
});
