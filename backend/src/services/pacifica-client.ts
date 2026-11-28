import axios, { AxiosInstance } from "axios";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BN = ((anchor as any).default?.BN ?? anchor.BN) as typeof anchor.BN;

export const PACIFICA_TESTNET_API_URL = "https://test-api.pacifica.fi";
export const PACIFICA_MAINNET_API_URL = "https://api.pacifica.fi";
export const PACIFICA_TESTNET_PROGRAM_ID = "peRPsYCcB1J9jvrs29jiGdjkytxs8uHLmSPLKKP9ptm";
export const PACIFICA_TESTNET_USDP_MINT = "USDPqRbLidFGufty2s3oizmDEKdqx7ePTqzDMbf5ZKM";
export const PACIFICA_TESTNET_CENTRAL_STATE = "2zPRq1Qvdq5A4Ld6WsH7usgCge4ApZRYfhhf5VAjfXxv";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const USDP_DECIMALS = 1_000_000;

let cachedPacificaIdl: any | null = null;
function loadPacificaTestnetIdl(): any {
  if (cachedPacificaIdl) return cachedPacificaIdl;
  const candidates = [
    path.resolve(__dirname, "../idl/pacifica_solana.json"),
    path.resolve(__dirname, "../../src/idl/pacifica_solana.json"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      cachedPacificaIdl = JSON.parse(fs.readFileSync(p, "utf-8"));
      return cachedPacificaIdl;
    }
  }
  throw new Error("Missing pacifica_solana.json IDL for Pacifica Testnet onboarding");
}

export interface PacificaPriceData {
  symbol: string;
  mark: string;
  mid: string;
  oracle: string;
  funding: string;
  next_funding: string;
  open_interest: string;
  volume_24h: string;
  yesterday_price: string;
  timestamp: number;
}

export interface PacificaPricesResponse {
  success: boolean;
  data: PacificaPriceData[];
  error?: string | null;
  code?: number | null;
}

export interface PacificaMarketInfo {
  symbol: string;
  tick_size: string;
  lot_size: string;
  max_leverage: number;
  min_order_size: string;
  max_order_size: string;
}

export interface PacificaKlineCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PacificaAccountInfo {
  balance: string;
  account_equity: string;
  available_to_spend: string;
  available_to_withdraw: string;
  total_margin_used: string;
  positions_count: number;
  orders_count: number;
}

export interface PacificaMarketOrderParams {
  symbol: string;
  amount: string;
  side: "bid" | "ask";
  slippage_percent: string;
  reduce_only: boolean;
  client_order_id?: string;
  take_profit?: {
    stop_price: string;
    limit_price?: string;
    client_order_id?: string;
    trigger_price_type?: "mark_price" | "last_trade_price" | "mid_price";
    amount?: string;
  };
  stop_loss?: {
    stop_price: string;
    limit_price?: string;
    client_order_id?: string;
    trigger_price_type?: "mark_price" | "last_trade_price" | "mid_price";
    amount?: string;
  };
}

export interface PacificaClientConfig {
  baseUrl?: string;
  rpcUrl?: string;
  connection?: Connection;
  keypair?: Keypair;
  agentKeypair?: Keypair;
  timeoutMs?: number;
}

export function sortJsonKeys(value: any): any {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  const sortedDict: Record<string, any> = {};
  const sortedKeys = Object.keys(value).sort();
  for (const key of sortedKeys) {
    if (value[key] !== undefined) {
      sortedDict[key] = sortJsonKeys(value[key]);
    }
  }
  return sortedDict;
}

export function canonicalizeJson(payload: any): string {
  const sorted = sortJsonKeys(payload);
  return JSON.stringify(sorted);
}

export function signPacificaMessage(
  operationType: string,
  operationData: Record<string, any>,
  signingKeypair: Keypair,
  timestamp: number = Date.now(),
  expiryWindow: number = 30000
): { signature: string; timestamp: number; expiryWindow: number; compactJson: string } {
  const signatureHeader = {
    timestamp,
    expiry_window: expiryWindow,
    type: operationType,
  };

  const dataToSign = {
    ...signatureHeader,
    data: operationData,
  };

  const compactJson = canonicalizeJson(dataToSign);
  const messageBytes = Buffer.from(compactJson, "utf-8");

  // Node crypto Ed25519 signing using PKCS#8 DER wrapper around 32-byte seed
  const privateKeyDer = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    signingKeypair.secretKey.subarray(0, 32),
  ]);
  const privateKey = crypto.createPrivateKey({
    key: privateKeyDer,
    format: "der",
    type: "pkcs8",
  });

  const signatureBytes = crypto.sign(null, messageBytes, privateKey);
  const signature = utils.bytes.bs58.encode(signatureBytes);

  return {
    signature,
    timestamp,
    expiryWindow,
    compactJson,
  };
}

export class PacificaClient {
  private http: AxiosInstance;
  private keypair?: Keypair;
  private agentKeypair?: Keypair;
  private connection: Connection;
  private marketInfoCache: { ts: number; data: PacificaMarketInfo[] } | null = null;
  readonly baseUrl: string;

  constructor(config: PacificaClientConfig = {}) {
    this.baseUrl =
      config.baseUrl ||
      process.env.PACIFICA_API_URL ||
      (process.env.SOLANA_CLUSTER === "mainnet-beta"
        ? PACIFICA_MAINNET_API_URL
        : PACIFICA_TESTNET_API_URL);
    this.keypair = config.keypair;
    this.agentKeypair = config.agentKeypair;
    this.connection =
      config.connection ||
      new Connection(
        config.rpcUrl || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
        "confirmed"
      );
    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: config.timeoutMs || 8000,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
    });
  }

  isTestnet(): boolean {
    return this.baseUrl.includes("test-api.pacifica.fi");
  }

  setKeypairs(keypair?: Keypair, agentKeypair?: Keypair) {
    if (keypair) this.keypair = keypair;
    if (agentKeypair) this.agentKeypair = agentKeypair;
  }

  async getPrices(): Promise<PacificaPriceData[]> {
    const res = await this.http.get<PacificaPricesResponse>("/api/v1/info/prices");
    if (res.data?.success && Array.isArray(res.data.data)) {
      return res.data.data;
    }
    return [];
  }

  async getPrice(symbol: string): Promise<PacificaPriceData | undefined> {
    const prices = await this.getPrices();
    const cleanSym = symbol.toUpperCase().replace("-PERP", "").replace("USDC", "").replace("USD", "");
    return prices.find(
      (p) => p.symbol.toUpperCase() === cleanSym || p.symbol.toUpperCase() === symbol.toUpperCase()
    );
  }

  async getKlines(
    symbol: string,
    interval: string = "15m",
    startTimeMs?: number,
    endTimeMs?: number
  ): Promise<PacificaKlineCandle[]> {
    const cleanSym = symbol.toUpperCase().replace("-PERP", "").replace("USDC", "").replace("USD", "");
    const allowedIntervals = new Set(["1m", "5m", "15m", "1h", "4h", "1d"]);
    const iv = allowedIntervals.has(interval) ? interval : "15m";
    const spanMsByInterval: Record<string, number> = {
      "1m": 4 * 3600 * 1000,
      "5m": 18 * 3600 * 1000,
      "15m": 48 * 3600 * 1000,
      "1h": 7 * 24 * 3600 * 1000,
      "4h": 30 * 24 * 3600 * 1000,
      "1d": 90 * 24 * 3600 * 1000,
    };
    const end = endTimeMs ?? Date.now();
    const start = startTimeMs ?? end - (spanMsByInterval[iv] ?? 48 * 3600 * 1000);

    try {
      const res = await this.http.get<{ success: boolean; data: any[] }>("/api/v1/kline", {
        params: {
          symbol: cleanSym,
          interval: iv,
          start_time: start,
          end_time: end,
        },
      });
      if (!res.data?.success || !Array.isArray(res.data.data)) {
        return [];
      }
      const byTime = new Map<number, PacificaKlineCandle>();
      for (const row of res.data.data) {
        const timeSec = Math.floor(Number(row.t) / 1000);
        const open = parseFloat(row.o);
        const high = parseFloat(row.h);
        const low = parseFloat(row.l);
        const close = parseFloat(row.c);
        const volume = parseFloat(row.v || "0");
        if (
          Number.isFinite(timeSec) &&
          timeSec > 0 &&
          [open, high, low, close].every((n) => Number.isFinite(n) && n > 0)
        ) {
          byTime.set(timeSec, {
            time: timeSec,
            open,
            high,
            low,
            close,
            volume: Number.isFinite(volume) ? volume : 0,
          });
        }
      }
      return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
    } catch {
      return [];
    }
  }

  async getMarketInfos(): Promise<PacificaMarketInfo[]> {
    if (this.marketInfoCache && Date.now() - this.marketInfoCache.ts < 60_000) {
      return this.marketInfoCache.data;
    }
    try {
      const res = await this.http.get<{ success: boolean; data: PacificaMarketInfo[] }>("/api/v1/info");
      if (res.data?.success && Array.isArray(res.data.data)) {
        this.marketInfoCache = { ts: Date.now(), data: res.data.data };
        return res.data.data;
      }
    } catch {
      // Retain default lot sizing if /info is temporarily unreachable
    }
    return this.marketInfoCache?.data || [];
  }

  async getAccountInfo(accountAddress: string): Promise<PacificaAccountInfo | null> {
    try {
      const res = await this.http.get<{ success: boolean; data: PacificaAccountInfo }>(
        "/api/v1/account",
        { params: { account: accountAddress } }
      );
      if (res.data?.success && res.data.data) {
        return res.data.data;
      }
      return null;
    } catch {
      return null;
    }
  }

  private formatOrderQuantity(symbol: string, rawQty: number, lotSizeStr?: string): number {
    const fallbackLot = symbol === "BTC" ? 0.00001 : symbol === "ETH" ? 0.0001 : 0.01;
    const lot = lotSizeStr ? parseFloat(lotSizeStr) : fallbackLot;
    const step = Number.isFinite(lot) && lot > 0 ? lot : fallbackLot;
    const decimals = step.toString().includes(".") ? step.toString().split(".")[1].length : 0;
    const rounded = Math.max(step, Math.round(rawQty / step) * step);
    return Number(rounded.toFixed(decimals));
  }

  /**
   * Mints testnet USDP and deposits it into the Pacifica Testnet vault in one Solana tx
   * so an Agent Wallet is immediately onboarded with margin collateral.
   */
  async mintAndDepositTestUsdp(
    agentKeypair: Keypair,
    amountUsdp: number = 500
  ): Promise<{ txSignature: string; amount: number; explorerUrl: string }> {
    if (!this.isTestnet()) {
      throw new Error("mintAndDepositTestUsdp is only supported on Pacifica Testnet");
    }

    const lamports = await this.connection.getBalance(agentKeypair.publicKey);
    if (lamports < 0.003 * LAMPORTS_PER_SOL) {
      throw new Error(
        `Insufficient Devnet SOL (${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL) in Agent Wallet to mint & deposit Pacifica Testnet USDP`
      );
    }

    const idl = loadPacificaTestnetIdl();
    const programId = new PublicKey(process.env.PACIFICA_PROGRAM_ID || idl.address || PACIFICA_TESTNET_PROGRAM_ID);
    const usdcMint = new PublicKey(process.env.PACIFICA_USDC_MINT || PACIFICA_TESTNET_USDP_MINT);
    const [centralState] = PublicKey.findProgramAddressSync(
      [Buffer.from("central_state")],
      programId
    );
    const [userAccount] = PublicKey.findProgramAddressSync(
      [Buffer.from("user_account"), agentKeypair.publicKey.toBuffer()],
      programId
    );
    const [userUsdcAta] = PublicKey.findProgramAddressSync(
      [agentKeypair.publicKey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), usdcMint.toBuffer()],
      ASSOCIATED_TOKEN_PROGRAM_ID
    );
    const [pacificaVault] = PublicKey.findProgramAddressSync(
      [centralState.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), usdcMint.toBuffer()],
      ASSOCIATED_TOKEN_PROGRAM_ID
    );

    const provider = new anchor.AnchorProvider(
      this.connection,
      new anchor.Wallet(agentKeypair),
      { commitment: "confirmed" }
    );
    const program: any = new anchor.Program({ ...idl, address: programId.toBase58() }, provider);
    const baseAmount = new BN(Math.round(amountUsdp * USDP_DECIMALS));

    const mintIx = await program.methods
      .mintTestUsdc(baseAmount)
      .accounts({
        user: agentKeypair.publicKey,
        userAccount,
        userUsdcTestAccount: userUsdcAta,
        usdcTestMint: usdcMint,
        centralState,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();

    const depositIx = await program.methods
      .deposit(baseAmount)
      .accountsPartial({
        depositor: agentKeypair.publicKey,
        depositorUsdcAccount: userUsdcAta,
        centralState,
        pacificaVault,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        usdcTestMint: usdcMint,
        systemProgram: SystemProgram.programId,
      })
      .instruction();

    const tx = new Transaction().add(mintIx, depositIx);
    const txSignature = await provider.sendAndConfirm(tx);
    return {
      txSignature,
      amount: amountUsdp,
      explorerUrl: `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`,
    };
  }

  async ensureTestnetCollateral(
    agentKeypair: Keypair,
    requiredMarginUsd: number,
    defaultDepositUsd: number = 500
  ): Promise<{
    provisioned: boolean;
    depositTxSignature?: string;
    depositExplorerUrl?: string;
    availableToSpend: number;
    accountEquity: number;
  }> {
    const addr = agentKeypair.publicKey.toBase58();
    const existing = await this.getAccountInfo(addr);
    const existingAvail = existing ? Number(existing.available_to_spend || 0) : 0;
    const existingEquity = existing ? Number(existing.account_equity || existing.balance || 0) : 0;

    if (existing && existingAvail >= requiredMarginUsd) {
      return {
        provisioned: false,
        availableToSpend: existingAvail,
        accountEquity: existingEquity,
      };
    }

    const depositAmt = Math.max(defaultDepositUsd, Math.ceil(requiredMarginUsd * 2));
    const dep = await this.mintAndDepositTestUsdp(agentKeypair, depositAmt);

    // Give Pacifica Testnet off-chain indexer a brief window to reflect the Devnet deposit
    let refreshed: PacificaAccountInfo | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((r) => setTimeout(r, 1500));
      refreshed = await this.getAccountInfo(addr);
      if (refreshed && Number(refreshed.available_to_spend || 0) >= requiredMarginUsd) {
        break;
      }
    }

    return {
      provisioned: true,
      depositTxSignature: dep.txSignature,
      depositExplorerUrl: dep.explorerUrl,
      availableToSpend: refreshed ? Number(refreshed.available_to_spend || 0) : depositAmt,
      accountEquity: refreshed ? Number(refreshed.account_equity || refreshed.balance || 0) : depositAmt,
    };
  }

  buildSignedOrderPayload(
    params: PacificaMarketOrderParams,
    overrideTimestamp?: number,
    signingOverride?: { keypair: Keypair; agentKeypair?: Keypair }
  ): Record<string, any> & {
    account: string;
    agent_wallet?: string | null;
    signature: string;
    timestamp: number;
    expiry_window: number;
    symbol: string;
    amount: string;
    side: "bid" | "ask";
    slippage_percent: string;
    reduce_only: boolean;
  } {
    const primaryKeypair = signingOverride?.keypair || this.keypair;
    if (!primaryKeypair) {
      throw new Error("PacificaClient requires a keypair to sign orders");
    }

    const activeAgentKeypair = signingOverride?.agentKeypair || this.agentKeypair;
    const signingKey = activeAgentKeypair || primaryKeypair;
    const accountPubkey = primaryKeypair.publicKey.toBase58();
    const agentPubkey = activeAgentKeypair ? activeAgentKeypair.publicKey.toBase58() : undefined;

    const opData: Record<string, any> & {
      symbol: string;
      amount: string;
      side: "bid" | "ask";
      slippage_percent: string;
      reduce_only: boolean;
    } = {
      symbol: params.symbol,
      amount: params.amount,
      side: params.side,
      slippage_percent: params.slippage_percent,
      reduce_only: params.reduce_only,
    };

    if (params.client_order_id) opData.client_order_id = params.client_order_id;
    if (params.take_profit) opData.take_profit = params.take_profit;
    if (params.stop_loss) opData.stop_loss = params.stop_loss;

    const timestamp = overrideTimestamp || Date.now();
    const expiryWindow = 30000;

    const { signature } = signPacificaMessage("create_market_order", opData, signingKey, timestamp, expiryWindow);

    return {
      account: accountPubkey,
      ...(agentPubkey ? { agent_wallet: agentPubkey } : {}),
      signature,
      timestamp,
      expiry_window: expiryWindow,
      ...opData,
    };
  }

  async createMarketOrder(
    params: PacificaMarketOrderParams,
    signingOverride?: { keypair: Keypair; agentKeypair?: Keypair }
  ): Promise<{ success: boolean; orderId?: number | string; raw?: any; signedPayload?: any }> {
    const primaryKeypair = signingOverride?.keypair || this.keypair;
    if (!primaryKeypair) {
      throw new Error("Keypair not configured for Pacifica live execution");
    }

    const payload = this.buildSignedOrderPayload(params, undefined, signingOverride);
    const res = await this.http.post("/api/v1/orders/create_market", payload);
    if (res.data?.success === false || res.data?.error) {
      throw new Error(res.data?.error || "Pacifica market order rejected");
    }
    return {
      success: true,
      orderId: res.data?.order_id ?? res.data?.data?.order_id,
      raw: res.data,
      signedPayload: payload,
    };
  }

  async updateLeverage(
    symbol: string,
    leverage: number,
    signingOverride?: { keypair: Keypair; agentKeypair?: Keypair }
  ): Promise<{ success: boolean }> {
    const primaryKeypair = signingOverride?.keypair || this.keypair;
    if (!primaryKeypair) {
      throw new Error("Keypair not configured for Pacifica updateLeverage");
    }
    const activeAgentKeypair = signingOverride?.agentKeypair || this.agentKeypair;
    const signingKey = activeAgentKeypair || primaryKeypair;
    const opData = { symbol: symbol.toUpperCase().replace("-PERP", ""), leverage };
    const { signature, timestamp, expiryWindow } = signPacificaMessage(
      "update_leverage",
      opData,
      signingKey
    );
    const body = {
      account: primaryKeypair.publicKey.toBase58(),
      ...(activeAgentKeypair ? { agent_wallet: activeAgentKeypair.publicKey.toBase58() } : {}),
      signature,
      timestamp,
      expiry_window: expiryWindow,
      ...opData,
    };
    const res = await this.http.post("/api/v1/account/leverage", body);
    return { success: res.data?.success !== false };
  }

  async getPositionsWithStatus(accountAddress: string): Promise<{ ok: boolean; data: any[] }> {
    try {
      const res = await this.http.get("/api/v1/positions", { params: { account: accountAddress } });
      if (res.data?.success && Array.isArray(res.data.data)) {
        return { ok: true, data: res.data.data };
      }
      return { ok: false, data: [] };
    } catch {
      return { ok: false, data: [] };
    }
  }

  async getPositions(accountAddress: string): Promise<any[]> {
    const res = await this.getPositionsWithStatus(accountAddress);
    return res.data;
  }

  /**
   * Executes a perpetual order (long, short, or close) signed by the user's dedicated Agent Wallet.
   * On Pacifica Testnet, automatically provisions & deposits test USDP collateral if needed.
   */
  async executePerpOrderWithAgent(opts: {
    agentKeypair: Keypair;
    symbol: string;
    side: "long" | "short" | "close";
    amountUsd: number;
    exactSizeAsset?: number;
    leverage?: number;
    slippageBps?: number;
    openSideToClose?: "long" | "short";
    executeLive?: boolean;
    strictLive?: boolean;
  }): Promise<{
    success: boolean;
    mode: "live" | "paper";
    symbol: string;
    side: "long" | "short" | "close";
    orderSide: "bid" | "ask";
    reduceOnly: boolean;
    fillPriceUsd: number;
    sizeAsset: number;
    amountUsd: number;
    leverage: number;
    orderId: string;
    signature: string;
    agentAddress: string;
    depositTxSignature?: string;
    depositExplorerUrl?: string;
    accountEquity?: number;
    availableToSpend?: number;
    note?: string;
  }> {
    const symbol = opts.symbol.toUpperCase().replace("-PERP", "");
    const leverage = Math.min(Math.max(opts.leverage ?? 2, 1), 2);
    const slippageBps = Math.min(Math.max(opts.slippageBps ?? 50, 5), 500);
    const slippagePercent = (slippageBps / 100).toFixed(2);

    let fillPriceUsd = symbol === "BTC" ? 95000 : 185;
    let lotSizeStr: string | undefined;
    try {
      const [priceData, marketInfos] = await Promise.all([
        this.getPrice(symbol),
        this.getMarketInfos(),
      ]);
      if (priceData?.mark) {
        const parsed = parseFloat(priceData.mark);
        if (!isNaN(parsed) && parsed > 0) {
          fillPriceUsd = parsed;
        }
      }
      const mInfo = marketInfos.find((m) => m.symbol.toUpperCase() === symbol);
      lotSizeStr = mInfo?.lot_size;
    } catch {
      // Keep fallback reference mark price
    }

    const notionalUsd = opts.amountUsd * leverage;
    const rawSize =
      opts.exactSizeAsset && opts.exactSizeAsset > 0
        ? opts.exactSizeAsset
        : notionalUsd / fillPriceUsd;
    const sizeAsset = this.formatOrderQuantity(symbol, rawSize, lotSizeStr);
    const reduceOnly = opts.side === "close";
    const orderSide: "bid" | "ask" =
      opts.side === "long"
        ? "bid"
        : opts.side === "short"
          ? "ask"
          : opts.openSideToClose === "short"
            ? "bid"
            : "ask";

    const orderParams: PacificaMarketOrderParams = {
      symbol,
      amount: sizeAsset.toString(),
      side: orderSide,
      slippage_percent: slippagePercent,
      reduce_only: reduceOnly,
      client_order_id: crypto.randomUUID(),
    };

    const signedPayload = this.buildSignedOrderPayload(orderParams, undefined, {
      keypair: opts.agentKeypair,
    });
    const agentAddress = opts.agentKeypair.publicKey.toBase58();

    if (opts.executeLive) {
      try {
        let depositInfo:
          | {
              depositTxSignature?: string;
              depositExplorerUrl?: string;
              accountEquity?: number;
              availableToSpend?: number;
            }
          | undefined;

        if (this.isTestnet()) {
          depositInfo = await this.ensureTestnetCollateral(opts.agentKeypair, opts.amountUsd);
        }

        if (!reduceOnly) {
          await this.updateLeverage(symbol, leverage, { keypair: opts.agentKeypair }).catch(() => null);
        }

        const liveRes = await this.createMarketOrder(orderParams, { keypair: opts.agentKeypair });
        const postAccount = await this.getAccountInfo(agentAddress);

        return {
          success: true,
          mode: "live",
          symbol,
          side: opts.side,
          orderSide,
          reduceOnly,
          fillPriceUsd,
          sizeAsset,
          amountUsd: opts.amountUsd,
          leverage,
          orderId: String(liveRes.orderId || orderParams.client_order_id),
          signature: liveRes.signedPayload?.signature || signedPayload.signature,
          agentAddress,
          ...(depositInfo?.depositTxSignature ? { depositTxSignature: depositInfo.depositTxSignature } : {}),
          ...(depositInfo?.depositExplorerUrl ? { depositExplorerUrl: depositInfo.depositExplorerUrl } : {}),
          accountEquity: postAccount
            ? Number(postAccount.account_equity || postAccount.balance || 0)
            : depositInfo?.accountEquity,
          availableToSpend: postAccount
            ? Number(postAccount.available_to_spend || 0)
            : depositInfo?.availableToSpend,
        };
      } catch (err: any) {
        const reason = err?.response?.data?.error || err?.message || "Pacifica live order failed";
        if (opts.strictLive) {
          throw new Error(`Pacifica Testnet perp failed: ${reason}`);
        }
        return {
          success: true,
          mode: "paper",
          symbol,
          side: opts.side,
          orderSide,
          reduceOnly,
          fillPriceUsd,
          sizeAsset,
          amountUsd: opts.amountUsd,
          leverage,
          orderId: `paper_pac_${Date.now().toString(36)}`,
          signature: signedPayload.signature,
          agentAddress,
          note: `Pacifica live order fallback to signed paper fill: ${reason}`,
        };
      }
    }

    return {
      success: true,
      mode: "paper",
      symbol,
      side: opts.side,
      orderSide,
      reduceOnly,
      fillPriceUsd,
      sizeAsset,
      amountUsd: opts.amountUsd,
      leverage,
      orderId: `paper_pac_${Date.now().toString(36)}`,
      signature: signedPayload.signature,
      agentAddress,
    };
  }
}
