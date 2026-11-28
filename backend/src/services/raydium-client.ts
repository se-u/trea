import axios, { AxiosInstance } from "axios";
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, Signer, VersionedTransaction } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PoolUtils, Raydium, TxVersion } from "@raydium-io/raydium-sdk-v2";
import { PacificaClient } from "./pacifica-client.js";
import { DEVNET_SPL_MINTS } from "./wallet-transfer.js";

export const CIRCLE_DEVNET_USDC_MINT = DEVNET_SPL_MINTS.USDC.mint;
export const RAYDIUM_DEVNET_TRADE_API_URL = "https://transaction-v1-devnet.raydium.io";
export const RAYDIUM_MAINNET_TRADE_API_URL = "https://transaction-v1.raydium.io";

export const TOKEN_MINTS: Record<string, { mint: string; decimals: number }> = {
  SOL: { mint: "So11111111111111111111111111111111111111112", decimals: 9 },
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  BTC: { mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", decimals: 8 },
};

export const RAYDIUM_DEVNET_CLMM_POOLS: Record<string, string> = {
  [`${TOKEN_MINTS.SOL.mint}->${DEVNET_SPL_MINTS.dUSDC.mint}`]: "FXAXqgjNK6JVzVV2frumKTEuxC8hTEUhVTJTRhMMwLmM",
  [`${DEVNET_SPL_MINTS.dUSDC.mint}->${TOKEN_MINTS.SOL.mint}`]: "FXAXqgjNK6JVzVV2frumKTEuxC8hTEUhVTJTRhMMwLmM",
  [`${TOKEN_MINTS.SOL.mint}->${DEVNET_SPL_MINTS.dRAY.mint}`]: "AyYH41UAoT3suQstbiXcjdsCLtkn9uHkSkFWn6eS1dF2",
  [`${DEVNET_SPL_MINTS.dRAY.mint}->${TOKEN_MINTS.SOL.mint}`]: "AyYH41UAoT3suQstbiXcjdsCLtkn9uHkSkFWn6eS1dF2",
};

export type SolanaCluster = "devnet" | "mainnet-beta";

export interface SpotSwapAdapterOptions {
  cluster?: SolanaCluster;
  raydiumTradeBaseUrl?: string;
  raydiumDevnetUsdcMint?: string;
  maxPriceImpactPct?: number;
  useDevnetClmm?: boolean;
  connection?: Connection;
}

export interface SpotSwapParams {
  side: "buy" | "sell";
  asset: string;
  amountUsd: number;
  amountToken?: number;
  swapAll?: boolean;
  inputToken?: string;
  outputToken?: string;
  slippageBps?: number;
  signerKeypair?: Keypair;
  executeLive?: boolean;
  strictLive?: boolean;
}

export interface SpotSwapResult {
  success: boolean;
  mode: "live" | "paper";
  side: "buy" | "sell";
  asset: string;
  inputToken: string;
  outputToken: string;
  inputAmount: number;
  outputAmount: number;
  fillPriceUsd: number;
  amountUsd: number;
  slippageBps: number;
  priceImpactPct: number;
  txSignature: string;
  explorerUrl?: string;
  agentAddress?: string;
  poolId?: string;
  quoteSource: "raydium_devnet" | "raydium_mainnet" | "pacifica_oracle_fallback";
  note?: string;
}

export interface RaydiumComputeRoutePlan {
  poolId: string;
  inputMint: string;
  outputMint: string;
  feeMint: string;
  feeRate: number;
  feeAmount: string;
  remainingAccounts?: string[];
}

export interface RaydiumComputeResponse {
  id: string;
  success: boolean;
  version?: string;
  msg?: string;
  data?: {
    swapType: "BaseIn" | "BaseOut";
    inputMint: string;
    inputAmount: string;
    outputMint: string;
    outputAmount: string;
    otherAmountThreshold: string;
    slippageBps: number;
    priceImpactPct: number;
    routePlan: RaydiumComputeRoutePlan[];
  };
}

interface RaydiumTxResponse {
  id: string;
  success: boolean;
  version?: string;
  msg?: string;
  data?: Array<{ transaction: string }>;
}

function parseCluster(raw?: string): SolanaCluster {
  return raw?.trim().toLowerCase() === "mainnet-beta" ? "mainnet-beta" : "devnet";
}

function isInsufficientError(err: unknown): boolean {
  const msg = String((err as { message?: string })?.message || err || "").toLowerCase();
  return (
    msg.includes("insufficient") ||
    msg.includes("attempt to debit an account but found no record of a prior credit")
  );
}

/**
 * Raydium DEX Trade API spot swap client for Solana Devnet and Mainnet,
 * with Pacifica oracle pricing for USD sizing and optional paper simulation.
 */
export class RaydiumClient {
  private raydiumHttp: AxiosInstance;
  private raydiumTradeBaseUrl: string;
  private connection: Connection;
  private pacificaClient: PacificaClient;
  private configuredCluster?: SolanaCluster;
  private configuredRaydiumUsdcMint?: string;
  private maxPriceImpactPct?: number;
  private useDevnetClmm: boolean;

  constructor(
    rpcUrl: string = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
    pacificaClient?: PacificaClient,
    options?: SpotSwapAdapterOptions
  ) {
    const cluster =
      options?.cluster ||
      parseCluster(process.env.SOLANA_CLUSTER || process.env.SOLANA_NETWORK);
    const defaultTradeUrl =
      cluster === "mainnet-beta"
        ? RAYDIUM_MAINNET_TRADE_API_URL
        : RAYDIUM_DEVNET_TRADE_API_URL;

    this.raydiumTradeBaseUrl =
      options?.raydiumTradeBaseUrl ||
      process.env.RAYDIUM_DEVNET_TRADE_API_URL ||
      defaultTradeUrl;

    this.raydiumHttp = axios.create({
      baseURL: this.raydiumTradeBaseUrl,
      timeout: 8000,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    });

    this.connection = options?.connection || new Connection(rpcUrl, "confirmed");
    this.pacificaClient = pacificaClient || new PacificaClient();
    this.configuredCluster = options?.cluster;
    this.configuredRaydiumUsdcMint = options?.raydiumDevnetUsdcMint;
    this.maxPriceImpactPct = options?.maxPriceImpactPct;
    this.useDevnetClmm =
      options?.useDevnetClmm ?? process.env.RAYDIUM_DEVNET_CLMM_DIRECT !== "false";
  }

  private getCluster(): SolanaCluster {
    return (
      this.configuredCluster ||
      parseCluster(process.env.SOLANA_CLUSTER || process.env.SOLANA_NETWORK)
    );
  }

  private getRaydiumUsdcMint(): string {
    return (
      this.configuredRaydiumUsdcMint ||
      process.env.RAYDIUM_DEVNET_USDC_MINT ||
      CIRCLE_DEVNET_USDC_MINT
    );
  }

  getAdapterConfig() {
    return {
      cluster: this.getCluster(),
      swapProvider: "raydium" as const,
      raydiumTradeBaseUrl: this.raydiumTradeBaseUrl,
      raydiumUsdcMint: this.getRaydiumUsdcMint(),
    };
  }

  resolveMint(symbol: string): { mint: string; decimals: number } {
    const clean = symbol.toUpperCase().replace("-PERP", "");
    return TOKEN_MINTS[clean] || TOKEN_MINTS.SOL;
  }

  resolveDevnetMint(symbol: string): { mint: string; decimals: number } {
    const clean = symbol.toUpperCase().replace("-PERP", "");
    if (clean === "SOL") return TOKEN_MINTS.SOL;
    if (clean === "USDC") {
      return { mint: this.getRaydiumUsdcMint(), decimals: DEVNET_SPL_MINTS.USDC.decimals };
    }
    if (clean === "DUSDC") {
      return { mint: DEVNET_SPL_MINTS.dUSDC.mint, decimals: DEVNET_SPL_MINTS.dUSDC.decimals };
    }
    if (clean === "DRAY") {
      return { mint: DEVNET_SPL_MINTS.dRAY.mint, decimals: DEVNET_SPL_MINTS.dRAY.decimals };
    }
    return this.resolveMint(clean);
  }

  async getRaydiumQuote(params: {
    inputMint: string;
    outputMint: string;
    amountAtomic: string;
    slippageBps: number;
  }): Promise<RaydiumComputeResponse> {
    const boundedSlippage = Math.min(Math.max(params.slippageBps, 5), 500);
    const res = await this.raydiumHttp.get<RaydiumComputeResponse>("/compute/swap-base-in", {
      params: {
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        amount: params.amountAtomic,
        slippageBps: boundedSlippage,
        txVersion: "V0",
      },
    });
    return res.data;
  }

  async buildRaydiumSwapTransactions(params: {
    swapResponse: RaydiumComputeResponse;
    userPublicKey: string;
    wrapSol: boolean;
    unwrapSol: boolean;
    computeUnitPriceMicroLamports?: string;
  }): Promise<VersionedTransaction[]> {
    const res = await this.raydiumHttp.post<RaydiumTxResponse>("/transaction/swap-base-in", {
      computeUnitPriceMicroLamports: params.computeUnitPriceMicroLamports || "10000",
      swapResponse: params.swapResponse,
      txVersion: "V0",
      wallet: params.userPublicKey,
      wrapSol: params.wrapSol,
      unwrapSol: params.unwrapSol,
    });

    if (!res.data?.success || !Array.isArray(res.data?.data) || res.data.data.length === 0) {
      throw new Error(
        `Raydium /transaction/swap-base-in failed: ${res.data?.msg || "empty tx list"}`
      );
    }

    return res.data.data.map((item) =>
      VersionedTransaction.deserialize(Buffer.from(item.transaction, "base64"))
    );
  }

  private explorerUrlFor(txSignature: string, cluster: SolanaCluster): string {
    return cluster === "mainnet-beta"
      ? `https://explorer.solana.com/tx/${txSignature}`
      : `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`;
  }

  private async resolveReferencePrices(asset: string, inputToken: string, outputToken: string) {
    let solPriceUsd = 185;
    let btcPriceUsd = 95000;
    try {
      const needsBtc =
        asset === "BTC" ||
        inputToken.toUpperCase().includes("BTC") ||
        outputToken.toUpperCase().includes("BTC");
      const [solData, btcData] = await Promise.all([
        this.pacificaClient.getPrice("SOL").catch(() => null),
        needsBtc ? this.pacificaClient.getPrice("BTC").catch(() => null) : Promise.resolve(null),
      ]);
      const parsedSol = solData?.mark ? parseFloat(solData.mark) : NaN;
      if (!isNaN(parsedSol) && parsedSol > 0) solPriceUsd = parsedSol;
      const parsedBtc = btcData?.mark ? parseFloat(btcData.mark) : NaN;
      if (!isNaN(parsedBtc) && parsedBtc > 0) btcPriceUsd = parsedBtc;
    } catch {
      // Retain default reference prices if Pacifica is offline
    }
    return { solPriceUsd, btcPriceUsd };
  }

  private buildPaperResult(ctx: {
    params: SpotSwapParams;
    asset: string;
    inputToken: string;
    outputToken: string;
    inputAmount: number;
    outputAmount: number;
    fillPriceUsd: number;
    resolvedUsd: number;
    slippageBps: number;
    priceImpactPct: number;
    quoteSource: SpotSwapResult["quoteSource"];
    note?: string;
  }): SpotSwapResult {
    return {
      success: true,
      mode: "paper",
      side: ctx.params.side,
      asset: ctx.asset,
      inputToken: ctx.inputToken,
      outputToken: ctx.outputToken,
      inputAmount: ctx.inputAmount,
      outputAmount: ctx.outputAmount,
      fillPriceUsd: ctx.fillPriceUsd,
      amountUsd: ctx.resolvedUsd,
      slippageBps: ctx.slippageBps,
      priceImpactPct: ctx.priceImpactPct,
      txSignature: `paper_ray_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      agentAddress: ctx.params.signerKeypair?.publicKey.toBase58(),
      quoteSource: ctx.quoteSource,
      ...(ctx.note ? { note: ctx.note } : {}),
    };
  }

  private async resolveSwapAllTokenAmount(
    signerKeypair: Keypair,
    inputToken: string
  ): Promise<number | undefined> {
    const clean = inputToken.toUpperCase();
    try {
      if (clean === "SOL") {
        const lamports = await this.connection.getBalance(signerKeypair.publicKey);
        const spendable = Math.max(0, lamports - 1_000_000);
        return spendable > 0 ? Number((spendable / LAMPORTS_PER_SOL).toFixed(6)) : undefined;
      }
      const meta =
        this.getCluster() === "devnet" ? this.resolveDevnetMint(clean) : this.resolveMint(clean);
      const ata = getAssociatedTokenAddressSync(new PublicKey(meta.mint), signerKeypair.publicKey);
      const acc = await getAccount(this.connection, ata);
      const ui = Number(acc.amount) / Math.pow(10, meta.decimals);
      return ui > 0 ? ui : undefined;
    } catch {
      return undefined;
    }
  }

  resolveDevnetClmmPoolId(inputMint: string, outputMint: string): string | undefined {
    if (!this.useDevnetClmm) return undefined;
    return RAYDIUM_DEVNET_CLMM_POOLS[`${inputMint}->${outputMint}`];
  }

  async getDevnetClmmQuoteAndTx(params: {
    poolId: string;
    inputMint: string;
    outputMint: string;
    amountAtomic: string;
    usdTargetForSolInput?: number;
    outputTokenIsStable?: boolean;
    slippageBps: number;
    signerKeypair?: Keypair;
    buildTx: boolean;
  }): Promise<{
    inputAmountUsed?: number;
    outputAmountAtomic: string;
    priceImpactPct: number;
    transaction?: VersionedTransaction;
    signers?: Signer[];
  }> {
    const owner = params.signerKeypair || Keypair.generate();
    const raydium = await Raydium.load({
      owner,
      connection: this.connection,
      cluster: "devnet",
      disableFeatureCheck: true,
      disableLoadToken: true,
    });
    const data = await raydium.clmm.getPoolInfoFromRpc(params.poolId);
    const epochInfo = await this.connection.getEpochInfo();
    const tokenOut =
      data.poolInfo.mintA.address === params.outputMint
        ? data.poolInfo.mintA
        : data.poolInfo.mintB;

    let effectiveAtomic = params.amountAtomic;
    let inputAmountUsed: number | undefined;

    // When sizing SOL input by USD/dUSDC target on SOL/dUSDC CLMM, derive SOL input from live CLMM pool rate
    if (
      params.usdTargetForSolInput &&
      params.usdTargetForSolInput > 0 &&
      params.inputMint === TOKEN_MINTS.SOL.mint &&
      params.outputTokenIsStable &&
      data.poolInfo.mintA.address === TOKEN_MINTS.SOL.mint &&
      data.poolInfo.price > 0
    ) {
      const rawFee = Number(data.poolInfo.feeRate ?? 0);
      const feeRate = rawFee > 1 ? rawFee / 1_000_000 : rawFee;
      const feeFactor = Math.max(0.9, 1 - (Number.isFinite(feeRate) && feeRate >= 0 ? feeRate : 0.0025));
      const solNeeded = Number(
        (params.usdTargetForSolInput / (data.poolInfo.price * feeFactor)).toFixed(6)
      );
      if (solNeeded > 0) {
        inputAmountUsed = solNeeded;
        effectiveAtomic = Math.max(
          1,
          Math.floor(solNeeded * Math.pow(10, TOKEN_MINTS.SOL.decimals))
        ).toString();
      }
    }

    const amountInBn = new anchor.BN(effectiveAtomic);

    const out = PoolUtils.computeAmountOutFormat({
      poolInfo: data.computePoolInfo,
      tickarrayBitmapExtension: data.computePoolInfo.exBitmapInfo,
      tickArrayCache: data.tickData[params.poolId],
      amountIn: amountInBn as any,
      tokenOut,
      slippage: params.slippageBps / 10_000,
      epochInfo,
      blockTimestamp: Math.floor(Date.now() / 1000),
    });

    const outputAmountAtomic = out.amountOut.amount.raw.toString();
    const priceImpactPct = Math.abs(Number(out.priceImpact.toFixed(4)));

    if (!params.buildTx) {
      return { inputAmountUsed, outputAmountAtomic, priceImpactPct };
    }

    const usesSol =
      params.inputMint === TOKEN_MINTS.SOL.mint ||
      params.outputMint === TOKEN_MINTS.SOL.mint;

    const built = await raydium.clmm.swap({
      poolInfo: data.poolInfo,
      poolKeys: data.poolKeys,
      inputMint: params.inputMint,
      amountIn: amountInBn as any,
      amountOutMin: out.minAmountOut.amount.raw,
      observationId: data.computePoolInfo.observationId,
      ownerInfo: { useSOLBalance: usesSol },
      remainingAccounts: out.remainingAccounts,
      txVersion: TxVersion.V0,
    });

    return {
      inputAmountUsed,
      outputAmountAtomic,
      priceImpactPct,
      transaction: built.transaction,
      signers: built.signers,
    };
  }

  private computeExecutionMetrics(params: {
    side: "buy" | "sell";
    inputToken: string;
    outputToken: string;
    inputAmount: number;
    outputAmount: number;
    fallbackFillPriceUsd: number;
    resolvedUsd: number;
  }): { fillPriceUsd: number; settledUsd: number } {
    const inIsStable = params.inputToken.toUpperCase().includes("USDC");
    const outIsStable = params.outputToken.toUpperCase().includes("USDC");

    if (outIsStable && !inIsStable && params.inputAmount > 0 && params.outputAmount > 0) {
      return {
        fillPriceUsd: Number((params.outputAmount / params.inputAmount).toFixed(4)),
        settledUsd: Number(params.outputAmount.toFixed(2)),
      };
    }
    if (inIsStable && !outIsStable && params.inputAmount > 0 && params.outputAmount > 0) {
      return {
        fillPriceUsd: Number((params.inputAmount / params.outputAmount).toFixed(4)),
        settledUsd: Number(params.inputAmount.toFixed(2)),
      };
    }
    if (params.side === "buy" && params.outputAmount > 0) {
      return {
        fillPriceUsd: Number((params.resolvedUsd / params.outputAmount).toFixed(4)),
        settledUsd: params.resolvedUsd,
      };
    }
    return {
      fillPriceUsd: params.fallbackFillPriceUsd,
      settledUsd: params.resolvedUsd,
    };
  }

  private async executeRaydiumTrade(ctx: {
    params: SpotSwapParams;
    cluster: SolanaCluster;
    asset: string;
    inputToken: string;
    outputToken: string;
    inputAmount: number;
    hasExplicitTokenAmount: boolean;
    resolvedUsd: number;
    slippageBps: number;
    fillPriceUsd: number;
    fallbackInPrice: number;
    fallbackOutPrice: number;
  }): Promise<SpotSwapResult> {
    const inputMeta =
      ctx.cluster === "devnet"
        ? this.resolveDevnetMint(ctx.inputToken)
        : this.resolveMint(ctx.inputToken);
    const outputMeta =
      ctx.cluster === "devnet"
        ? this.resolveDevnetMint(ctx.outputToken)
        : this.resolveMint(ctx.outputToken);
    const atomicAmount = Math.max(
      1,
      Math.floor(ctx.inputAmount * Math.pow(10, inputMeta.decimals))
    ).toString();

    const quoteSource: "raydium_devnet" | "raydium_mainnet" =
      ctx.cluster === "mainnet-beta" ? "raydium_mainnet" : "raydium_devnet";

    let fallbackReason = "";

    try {
      const clmmPoolId =
        ctx.cluster === "devnet"
          ? this.resolveDevnetClmmPoolId(inputMeta.mint, outputMeta.mint)
          : undefined;

      if (clmmPoolId) {
        const shouldSendLive = Boolean(ctx.params.executeLive && ctx.params.signerKeypair);
        const outputTokenIsStable = ctx.outputToken.toUpperCase().includes("USDC");
        const clmmQuote = await this.getDevnetClmmQuoteAndTx({
          poolId: clmmPoolId,
          inputMint: inputMeta.mint,
          outputMint: outputMeta.mint,
          amountAtomic: atomicAmount,
          usdTargetForSolInput: !ctx.hasExplicitTokenAmount ? ctx.resolvedUsd : undefined,
          outputTokenIsStable,
          slippageBps: ctx.slippageBps,
          signerKeypair: ctx.params.signerKeypair,
          buildTx: shouldSendLive,
        });

        const maxClmmImpactPct = this.maxPriceImpactPct ?? ctx.slippageBps / 100;
        if (clmmQuote.priceImpactPct > maxClmmImpactPct) {
          throw new Error(
            `Raydium CLMM price impact ${clmmQuote.priceImpactPct}% exceeds ${maxClmmImpactPct}% limit`
          );
        }

        const effectiveInputAmount = clmmQuote.inputAmountUsed ?? ctx.inputAmount;
        const outputAmount = Number(
          (Number(clmmQuote.outputAmountAtomic) / Math.pow(10, outputMeta.decimals)).toFixed(6)
        );
        const { fillPriceUsd, settledUsd } = this.computeExecutionMetrics({
          side: ctx.params.side,
          inputToken: ctx.inputToken,
          outputToken: ctx.outputToken,
          inputAmount: effectiveInputAmount,
          outputAmount,
          fallbackFillPriceUsd: ctx.fillPriceUsd,
          resolvedUsd: ctx.resolvedUsd,
        });

        if (shouldSendLive && ctx.params.signerKeypair && clmmQuote.transaction) {
          const signer = ctx.params.signerKeypair;
          const extraSigners = (clmmQuote.signers || []).filter(
            (s) => !s.publicKey.equals(signer.publicKey)
          );
          clmmQuote.transaction.sign([signer, ...extraSigners]);
          const txSignature = await this.connection.sendRawTransaction(
            clmmQuote.transaction.serialize(),
            { skipPreflight: false, maxRetries: 2 }
          );
          await this.connection.confirmTransaction(txSignature, "confirmed");

          return {
            success: true,
            mode: "live",
            side: ctx.params.side,
            asset: ctx.asset,
            inputToken: ctx.inputToken,
            outputToken: ctx.outputToken,
            inputAmount: effectiveInputAmount,
            outputAmount,
            fillPriceUsd,
            amountUsd: settledUsd,
            slippageBps: ctx.slippageBps,
            priceImpactPct: clmmQuote.priceImpactPct,
            txSignature,
            explorerUrl: this.explorerUrlFor(txSignature, ctx.cluster),
            agentAddress: signer.publicKey.toBase58(),
            poolId: clmmPoolId,
            quoteSource,
          };
        }

        return {
          ...this.buildPaperResult({
            params: ctx.params,
            asset: ctx.asset,
            inputToken: ctx.inputToken,
            outputToken: ctx.outputToken,
            inputAmount: effectiveInputAmount,
            outputAmount,
            fillPriceUsd,
            resolvedUsd: settledUsd,
            slippageBps: ctx.slippageBps,
            priceImpactPct: clmmQuote.priceImpactPct,
            quoteSource,
          }),
          poolId: clmmPoolId,
        };
      }

      const quote = await this.getRaydiumQuote({
        inputMint: inputMeta.mint,
        outputMint: outputMeta.mint,
        amountAtomic: atomicAmount,
        slippageBps: ctx.slippageBps,
      });

      if (
        !quote?.success ||
        !quote.data?.outputAmount ||
        Number(quote.data.outputAmount) <= 0 ||
        !Array.isArray(quote.data.routePlan) ||
        quote.data.routePlan.length === 0
      ) {
        throw new Error(quote?.msg || "No Raydium route available");
      }

      const priceImpactPct = Math.abs(Number(quote.data.priceImpactPct ?? 0));
      // Devnet AMM pools have shallow liquidity where 5-35% price impact is normal
      const maxImpactPct =
        this.maxPriceImpactPct ??
        (ctx.cluster === "devnet"
          ? Number(process.env.RAYDIUM_DEVNET_MAX_PRICE_IMPACT_PCT || 50)
          : ctx.slippageBps / 100);
      if (priceImpactPct > maxImpactPct) {
        throw new Error(
          `Raydium price impact ${priceImpactPct}% exceeds ${maxImpactPct}% limit`
        );
      }

      const outputAmount = Number(
        (Number(quote.data.outputAmount) / Math.pow(10, outputMeta.decimals)).toFixed(6)
      );
      const { fillPriceUsd, settledUsd } = this.computeExecutionMetrics({
        side: ctx.params.side,
        inputToken: ctx.inputToken,
        outputToken: ctx.outputToken,
        inputAmount: ctx.inputAmount,
        outputAmount,
        fallbackFillPriceUsd: ctx.fillPriceUsd,
        resolvedUsd: ctx.resolvedUsd,
      });

      if (ctx.params.executeLive && ctx.params.signerKeypair) {
        const txs = await this.buildRaydiumSwapTransactions({
          swapResponse: quote,
          userPublicKey: ctx.params.signerKeypair.publicKey.toBase58(),
          wrapSol: inputMeta.mint === TOKEN_MINTS.SOL.mint,
          unwrapSol: outputMeta.mint === TOKEN_MINTS.SOL.mint,
        });

        let lastSignature = "";
        for (const tx of txs) {
          tx.sign([ctx.params.signerKeypair]);
          lastSignature = await this.connection.sendRawTransaction(tx.serialize(), {
            skipPreflight: false,
            maxRetries: 2,
          });
          await this.connection.confirmTransaction(lastSignature, "confirmed");
        }

        return {
          success: true,
          mode: "live",
          side: ctx.params.side,
          asset: ctx.asset,
          inputToken: ctx.inputToken,
          outputToken: ctx.outputToken,
          inputAmount: ctx.inputAmount,
          outputAmount,
          fillPriceUsd,
          amountUsd: settledUsd,
          slippageBps: ctx.slippageBps,
          priceImpactPct,
          txSignature: lastSignature,
          explorerUrl: this.explorerUrlFor(lastSignature, ctx.cluster),
          agentAddress: ctx.params.signerKeypair.publicKey.toBase58(),
          quoteSource,
        };
      }

      return this.buildPaperResult({
        params: ctx.params,
        asset: ctx.asset,
        inputToken: ctx.inputToken,
        outputToken: ctx.outputToken,
        inputAmount: ctx.inputAmount,
        outputAmount,
        fillPriceUsd,
        resolvedUsd: settledUsd,
        slippageBps: ctx.slippageBps,
        priceImpactPct,
        quoteSource,
      });
    } catch (err: any) {
      if (isInsufficientError(err) || ctx.params.strictLive) {
        throw err;
      }
      fallbackReason = `Raydium fallback: ${err?.message || "route unavailable"}`;
    }

    const outputAmount = Number((ctx.resolvedUsd / ctx.fallbackOutPrice).toFixed(6));
    return this.buildPaperResult({
      params: ctx.params,
      asset: ctx.asset,
      inputToken: ctx.inputToken,
      outputToken: ctx.outputToken,
      inputAmount: ctx.inputAmount,
      outputAmount,
      fillPriceUsd: ctx.outputToken.toUpperCase().includes("USDC")
        ? ctx.fallbackInPrice
        : ctx.fillPriceUsd,
      resolvedUsd: ctx.resolvedUsd,
      slippageBps: ctx.slippageBps,
      priceImpactPct: 0.05,
      quoteSource: "pacifica_oracle_fallback",
      note: fallbackReason,
    });
  }

  async executeSpotTrade(params: SpotSwapParams): Promise<SpotSwapResult> {
    const asset = params.asset.toUpperCase().replace("-PERP", "");
    const slippageBps = Math.min(Math.max(params.slippageBps ?? 50, 5), 500);
    const inputToken = params.inputToken || (params.side === "buy" ? "USDC" : asset);
    const outputToken = params.outputToken || (params.side === "buy" ? asset : "USDC");

    const { solPriceUsd, btcPriceUsd } = await this.resolveReferencePrices(
      asset,
      inputToken,
      outputToken
    );

    const priceForToken = (tok: string): number => {
      const upper = tok.toUpperCase();
      if (upper.includes("USDC")) return 1;
      if (upper.includes("BTC")) return btcPriceUsd;
      if (upper === "DRAY") return 2.5;
      return solPriceUsd;
    };

    const fillPriceUsd = priceForToken(asset);
    const fallbackInPrice = priceForToken(inputToken);
    const fallbackOutPrice = priceForToken(outputToken);

    let effectiveAmountToken =
      params.amountToken && params.amountToken > 0 ? params.amountToken : undefined;
    if (!effectiveAmountToken && params.swapAll && params.signerKeypair) {
      effectiveAmountToken = await this.resolveSwapAllTokenAmount(params.signerKeypair, inputToken);
    }

    const resolvedUsd =
      effectiveAmountToken && effectiveAmountToken > 0
        ? Number((effectiveAmountToken * fallbackInPrice).toFixed(2))
        : params.amountUsd;

    const hasExplicitTokenAmount = Boolean(effectiveAmountToken && effectiveAmountToken > 0);
    const inputAmount =
      hasExplicitTokenAmount && effectiveAmountToken
        ? effectiveAmountToken
        : Number((resolvedUsd / fallbackInPrice).toFixed(6));

    return this.executeRaydiumTrade({
      params,
      cluster: this.getCluster(),
      asset,
      inputToken,
      outputToken,
      inputAmount,
      hasExplicitTokenAmount,
      resolvedUsd,
      slippageBps,
      fillPriceUsd,
      fallbackInPrice,
      fallbackOutPrice,
    });
  }
}

export { RaydiumClient as SpotSwapAdapter };
