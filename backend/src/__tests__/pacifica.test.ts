import { describe, it, expect, vi } from "vitest";
import { Keypair } from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";
import crypto from "crypto";
import {
  sortJsonKeys,
  canonicalizeJson,
  signPacificaMessage,
  PacificaClient,
} from "../services/pacifica-client.js";
import { PaperTradingEngine } from "../services/paper-engine.js";
import { Strategy } from "../schemas/strategy.js";

describe("Pacifica Client and Signing", () => {
  it("recursively sorts keys alphabetically regardless of nesting", () => {
    const raw = {
      z: 1,
      a: {
        b: 2,
        a: 10,
        sub: [{ d: 4, c: 3 }],
      },
    };

    const sorted = sortJsonKeys(raw);
    const sortedStr = JSON.stringify(sorted);
    expect(sortedStr).toBe('{"a":{"a":10,"b":2,"sub":[{"c":3,"d":4}]},"z":1}');
  });

  it("canonicalizes JSON to compact format without whitespace", () => {
    const obj = { symbol: "SOL", amount: "0.1", side: "bid" };
    const compact = canonicalizeJson(obj);
    expect(compact).toBe('{"amount":"0.1","side":"bid","symbol":"SOL"}');
  });

  it("produces valid Ed25519 signature verifiable with standard crypto", () => {
    const keypair = Keypair.generate();
    const opData = {
      symbol: "SOL",
      amount: "1.0",
      side: "bid",
      slippage_percent: "0.5",
      reduce_only: false,
    };

    const signed = signPacificaMessage("create_market_order", opData, keypair, 1716200000000, 30000);
    expect(signed.signature).toBeDefined();

    // Verify signature using standard crypto SPKI public key
    const messageBytes = Buffer.from(signed.compactJson, "utf-8");
    const sigBytes = utils.bytes.bs58.decode(signed.signature);
    const pubKeyDer = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      keypair.publicKey.toBytes(),
    ]);
    const pubKey = crypto.createPublicKey({
      key: pubKeyDer,
      format: "der",
      type: "spki",
    });

    const valid = crypto.verify(null, messageBytes, pubKey, sigBytes);
    expect(valid).toBe(true);
  });

  it("builds correct signed order payload structure with agent wallet", () => {
    const mainKeypair = Keypair.generate();
    const agentKeypair = Keypair.generate();
    const client = new PacificaClient({
      keypair: mainKeypair,
      agentKeypair: agentKeypair,
    });

    const payload = client.buildSignedOrderPayload({
      symbol: "SOL",
      amount: "0.5",
      side: "bid",
      slippage_percent: "0.5",
      reduce_only: false,
    }, 1716200000000);

    expect(payload.account).toBe(mainKeypair.publicKey.toBase58());
    expect(payload.agent_wallet).toBe(agentKeypair.publicKey.toBase58());
    expect(payload.symbol).toBe("SOL");
    expect(payload.amount).toBe("0.5");
    expect(payload.side).toBe("bid");
    expect(payload.signature).toBeDefined();
  });
});

describe("PaperTradingEngine with Pacifica Integration", () => {
  it("falls back to simulated pricing when Pacifica API is unreachable or mocked to fail", async () => {
    const mockClient = new PacificaClient();
    vi.spyOn(mockClient, "getPrice").mockRejectedValue(new Error("Network timeout"));

    const engine = new PaperTradingEngine(mockClient);
    const price = await engine.getLatestPrice("SOL");
    expect(price).toBeGreaterThan(150);
    expect(price).toBeLessThan(220);

    const funding = await engine.getFundingRate("SOL");
    expect(funding).toBeLessThan(0.05);
  });

  it("uses Pacifica live price and funding rate when available", async () => {
    const mockClient = new PacificaClient();
    vi.spyOn(mockClient, "getPrice").mockResolvedValue({
      symbol: "SOL",
      mark: "192.50",
      mid: "192.55",
      oracle: "192.48",
      funding: "-0.0006", // -0.06%
      next_funding: "-0.0005",
      open_interest: "1000000",
      volume_24h: "5000000",
      yesterday_price: "180.00",
      timestamp: Date.now(),
    });

    const engine = new PaperTradingEngine(mockClient);
    const price = await engine.getLatestPrice("SOL");
    expect(price).toBe(192.50);

    const funding = await engine.getFundingRate("SOL");
    expect(funding).toBeCloseTo(-0.06, 4);

    const strategy: Strategy = {
      id: "123e4567-e89b-12d3-a456-426614174000",
      title: "Pacifica Perp Arbitrage",
      description: "Buy SOL when funding is negative",
      walletAddress: Keypair.generate().publicKey.toBase58(),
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
          type: "perp_long",
          inputToken: "USDC",
          outputToken: "SOL",
          amount: 50,
          maxSlippageBps: 50,
          leverage: 2,
          venue: "pacifica",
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
    expect(res.trade?.venue).toBe("pacifica");
    expect(res.trade?.entryPrice).toBe(192.50);
  });
});

describe("Pacifica Testnet Live Perp Execution & Auto Onboarding", () => {
  it("defaults to Pacifica Testnet API URL and executes live orders with lot-size rounding", async () => {
    const agentKeypair = Keypair.generate();
    const client = new PacificaClient();
    expect(client.baseUrl).toBe("https://test-api.pacifica.fi");
    expect(client.isTestnet()).toBe(true);

    vi.spyOn(client, "getPrice").mockResolvedValue({
      symbol: "SOL",
      mark: "71.05",
      mid: "71.05",
      oracle: "71.05",
      funding: "0.0000125",
      next_funding: "0.0000125",
      open_interest: "7000",
      volume_24h: "35000",
      yesterday_price: "70.5",
      timestamp: Date.now(),
    });
    vi.spyOn(client, "getMarketInfos").mockResolvedValue([
      { symbol: "SOL", tick_size: "0.01", lot_size: "0.01", max_leverage: 20, min_order_size: "10", max_order_size: "1000000" },
    ]);
    const ensureSpy = vi.spyOn(client, "ensureTestnetCollateral").mockResolvedValue({
      provisioned: true,
      depositTxSignature: "5MockUsdpDepositSig1111111111111111111111111",
      depositExplorerUrl: "https://explorer.solana.com/tx/5MockUsdpDepositSig1111111111111111111111111?cluster=devnet",
      availableToSpend: 500,
      accountEquity: 500,
    });
    const leverageSpy = vi.spyOn(client, "updateLeverage").mockResolvedValue({ success: true });
    const orderSpy = vi.spyOn(client, "createMarketOrder").mockResolvedValue({
      success: true,
      orderId: 998877,
    });
    vi.spyOn(client, "getAccountInfo").mockResolvedValue({
      balance: "500.00",
      account_equity: "500.00",
      available_to_spend: "480.00",
      available_to_withdraw: "480.00",
      total_margin_used: "20.00",
      positions_count: 1,
      orders_count: 0,
    });

    const res = await client.executePerpOrderWithAgent({
      agentKeypair,
      symbol: "SOL",
      side: "long",
      amountUsd: 20,
      leverage: 2,
      executeLive: true,
      strictLive: true,
    });

    expect(ensureSpy).toHaveBeenCalledWith(agentKeypair, 20);
    expect(leverageSpy).toHaveBeenCalledWith("SOL", 2, { keypair: agentKeypair });
    // 20 * 2 = $40 / 71.05 = 0.56298... rounded to SOL lot_size 0.01 -> 0.56
    expect(orderSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: "SOL",
        amount: "0.56",
        side: "bid",
        reduce_only: false,
      }),
      { keypair: agentKeypair }
    );
    expect(res.mode).toBe("live");
    expect(res.orderId).toBe("998877");
    expect(res.sizeAsset).toBe(0.56);
    expect(res.depositExplorerUrl).toContain("cluster=devnet");
    expect(res.availableToSpend).toBe(480);
  });

  it("throws descriptive error when strictLive is true and Pacifica Testnet rejects the order", async () => {
    const agentKeypair = Keypair.generate();
    const client = new PacificaClient();
    vi.spyOn(client, "getPrice").mockResolvedValue(undefined);
    vi.spyOn(client, "getMarketInfos").mockResolvedValue([]);
    vi.spyOn(client, "ensureTestnetCollateral").mockRejectedValue(
      new Error("Insufficient Devnet SOL (0.0000 SOL) in Agent Wallet")
    );

    await expect(
      client.executePerpOrderWithAgent({
        agentKeypair,
        symbol: "SOL",
        side: "long",
        amountUsd: 20,
        leverage: 2,
        executeLive: true,
        strictLive: true,
      })
    ).rejects.toThrow(/Pacifica Testnet perp failed/i);
  });

  it("normalizes Pacifica klines sorted ascending by timestamp in seconds", async () => {
    const client = new PacificaClient();
    const getSpy = vi.spyOn((client as any).http, "get").mockResolvedValue({
      data: {
        success: true,
        data: [
          { t: 1795601700000, o: "60100", h: "60200", l: "60050", c: "60180", v: "0.02" },
          { t: 1795600800000, o: "60000", h: "60120", l: "59980", c: "60100", v: "0.05" },
        ],
      },
    });

    const candles = await client.getKlines("BTC-PERP", "15m", 1795600000000, 1795602000000);
    expect(getSpy).toHaveBeenCalledWith("/api/v1/kline", {
      params: {
        symbol: "BTC",
        interval: "15m",
        start_time: 1795600000000,
        end_time: 1795602000000,
      },
    });
    expect(candles).toEqual([
      { time: 1795600800, open: 60000, high: 60120, low: 59980, close: 60100, volume: 0.05 },
      { time: 1795601700, open: 60100, high: 60200, low: 60050, close: 60180, volume: 0.02 },
    ]);
  });
});
