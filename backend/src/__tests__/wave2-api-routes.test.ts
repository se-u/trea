import { describe, it, expect } from "vitest";
import { Keypair } from "@solana/web3.js";
import app from "../index.js";

describe("Wave 2: API Routes, Risk Shield, Provenance, Solana Pay, Rebalance & 402", () => {
  const ownerWallet = Keypair.generate().publicKey.toBase58();

  it("exposes GET /provenance/:ownerAddress and records provenance digest in POST /chat", async () => {
    const chatRes = await app.request("/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        walletAddress: ownerWallet,
        model: "deterministic-mcp",
        executionMode: "ask",
        message: "rebalance 60% SOL 40% dUSDC",
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatData = await chatRes.json();
    expect(chatData.success).toBe(true);
    expect(chatData.provenance?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(chatData.pendingActions?.[0]?.tool).toBe("rebalance_portfolio");
    expect(chatData.pendingActions?.[0]?.shieldReport?.riskLevel).toBeDefined();

    const provRes = await app.request(`/provenance/${ownerWallet}`);
    expect(provRes.status).toBe(200);
    const provData = await provRes.json();
    expect(provData.success).toBe(true);
    expect(provData.proofs.length).toBeGreaterThanOrEqual(1);
  });

  it("assesses pending actions cleanly via POST /tx/shield-inspect", async () => {
    const res = await app.request("/tx/shield-inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "transfer_token",
        ownerAddress: ownerWallet,
        args: {
          destinationAddress: "not-a-valid-pubkey",
          asset: "USDC",
          amountToken: 10,
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.report.riskLevel).toBe("high");
    expect(body.report.warnings.some((w: any) => w.code === "INVALID_DESTINATION")).toBe(true);
  });

  it("generates Solana Pay URI via POST /solana-pay/uri and compares quotes via GET /market/quote-compare", async () => {
    const payRes = await app.request("/solana-pay/uri", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: ownerWallet,
        amount: 25,
        asset: "dUSDC",
        label: "Treasol Payroll",
      }),
    });
    expect(payRes.status).toBe(200);
    const payBody = await payRes.json();
    expect(payBody.success).toBe(true);
    expect(payBody.uri).toContain(`solana:${ownerWallet}`);
    expect(payBody.uri).toContain("amount=25");

    const quoteRes = await app.request("/market/quote-compare?inputToken=dUSDC&outputToken=SOL&amountIn=20");
    expect(quoteRes.status).toBe(200);
    const quoteBody = await quoteRes.json();
    expect(quoteBody.success).toBe(true);
    expect(quoteBody.comparison.selectedVenue).toBeDefined();
    expect(Array.isArray(quoteBody.comparison.quotes)).toBe(true);
  });

  it("exposes GET /pollar/capabilities and returns 402 on depleted /mcp/call with x-require-402", async () => {
    const capRes = await app.request("/pollar/capabilities");
    expect(capRes.status).toBe(200);
    const capBody = await capRes.json();
    expect(capBody.success).toBe(true);
    expect(capBody.mcpGatewayUrl).toBe("https://mcp.api.pollar.xyz/mcp");

    const meterWallet = Keypair.generate().publicKey.toBase58();
    // Drain 10 default free credits using 10x fast offline metered MCP calls (1 cr each)
    for (let i = 0; i < 10; i++) {
      const okCall = await app.request("/mcp/call", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-require-402": "true",
        },
        body: JSON.stringify({
          name: "execute_spot_trade",
          walletAddress: meterWallet,
          arguments: {
            ownerAddress: meterWallet,
            side: "buy",
            asset: "SOL",
            amountUsd: 5,
            executeLive: false,
          },
        }),
      });
      expect(okCall.status).toBe(200);
    }

    const gatedRes = await app.request("/mcp/call", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-require-402": "true",
      },
      body: JSON.stringify({
        name: "execute_spot_trade",
        walletAddress: meterWallet,
        arguments: {
          ownerAddress: meterWallet,
          side: "buy",
          asset: "SOL",
          amountUsd: 10,
          executeLive: false,
        },
      }),
    });
    expect(gatedRes.status).toBe(402);
    const gatedBody = await gatedRes.json();
    expect(gatedBody.acceptedAssets).toContain("dUSDC");
    expect(gatedBody.acceptedAssets).toContain("SOL");
  });
});
