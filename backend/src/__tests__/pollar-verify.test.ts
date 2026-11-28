import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import app from "../index.js";
import { PollarServerClient } from "../services/pollar-client.js";

describe("Pollar Server API (/v3) wallet verification", () => {
  const testWallet = "4WPe9kgns88aReGsY398kFqUTpna2URdijGQgRhnFrgY";
  const origSecret = process.env.POLLAR_SECRET_KEY;
  const origBaseUrl = process.env.POLLAR_SERVER_API_URL;
  const origMcpUrl = process.env.POLLAR_MCP_GATEWAY_URL;

  beforeEach(() => {
    delete process.env.POLLAR_SECRET_KEY;
    delete process.env.POLLAR_SERVER_API_URL;
    delete process.env.POLLAR_MCP_GATEWAY_URL;
  });

  afterEach(() => {
    if (origSecret === undefined) delete process.env.POLLAR_SECRET_KEY;
    else process.env.POLLAR_SECRET_KEY = origSecret;

    if (origBaseUrl === undefined) delete process.env.POLLAR_SERVER_API_URL;
    else process.env.POLLAR_SERVER_API_URL = origBaseUrl;

    if (origMcpUrl === undefined) delete process.env.POLLAR_MCP_GATEWAY_URL;
    else process.env.POLLAR_MCP_GATEWAY_URL = origMcpUrl;

    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns configured: false gracefully when POLLAR_SECRET_KEY is unset", async () => {
    const res = await app.request(`/pollar/verify/${testWallet}`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body).toEqual({
      success: true,
      configured: false,
      verified: false,
      walletAddress: testWallet,
      note: "POLLAR_SECRET_KEY not set",
    });
  });

  it("queries Pollar /wallets and /transactions with x-pollar-api-key and verifies matching wallet", async () => {
    process.env.POLLAR_SECRET_KEY = "sk_test_pollar_secret";
    process.env.POLLAR_SERVER_API_URL = "https://server.api.pollar.xyz/v3";

    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith("/wallets")) {
        return new Response(
          JSON.stringify({
            success: true,
            content: [
              { id: "w_1", chain: "SOLANA", address: testWallet, provider: "google" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/transactions")) {
        return new Response(
          JSON.stringify({
            success: true,
            content: [
              { hash: "5PollarTxSig111", from: testWallet, to: "Agent111", amount: "10000000" },
              { hash: "5OtherTxSig222", from: "Other111", to: "Other222", amount: "500" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    vi.stubGlobal("fetch", mockFetch);

    const res = await app.request(`/pollar/verify/${testWallet}`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.configured).toBe(true);
    expect(body.verified).toBe(true);
    expect(body.walletAddress).toBe(testWallet);
    expect(body.wallet).toMatchObject({ id: "w_1", chain: "SOLANA", address: testWallet });
    expect(body.recentTransactions).toHaveLength(1);
    expect(body.recentTransactions[0].hash).toBe("5PollarTxSig111");

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      "https://server.api.pollar.xyz/v3/wallets",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ "x-pollar-api-key": "sk_test_pollar_secret" }),
      })
    );
  });

  it("returns verified: false when configured wallet is absent from Pollar /wallets", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ wallets: [{ address: "DifferentWallet111" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const client = new PollarServerClient({
      secretKey: "sk_test_custom",
      baseUrl: "https://server.api.pollar.xyz/v3/",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const result = await client.verifyWallet(testWallet);
    expect(result.configured).toBe(true);
    expect(result.verified).toBe(false);
    expect(result.wallet).toBeNull();
    expect(result.totalWallets).toBe(1);
  });

  it("returns 502 with structured error when upstream Pollar API fails", async () => {
    process.env.POLLAR_SECRET_KEY = "sk_test_pollar_secret";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("Unauthorized", { status: 401 }))
    );

    const res = await app.request(`/pollar/verify/${testWallet}`);
    expect(res.status).toBe(502);

    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.configured).toBe(true);
    expect(body.verified).toBe(false);
    expect(body.error).toContain("401");
  });

  describe("getAppCapabilities()", () => {
    it("returns disabled defaults without network calls when POLLAR_SECRET_KEY is unset", async () => {
      const mockFetch = vi.fn();
      const client = new PollarServerClient({
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const capabilities = await client.getAppCapabilities();
      expect(capabilities).toEqual({
        configured: false,
        rampAvailable: false,
        sponsoredFees: false,
        mcpGatewayUrl: "https://mcp.api.pollar.xyz/mcp",
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("derives ramp and sponsorship capabilities from /applications/config", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            code: "SDK_APPLICATION_CONFIG",
            content: {
              application: {
                name: "Treasol Terminal",
                network: "mainnet",
                chains: ["SOLANA"],
                sponsoredFees: true,
                rampEnabled: true,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new PollarServerClient({
        secretKey: "sk_test_pollar_secret",
        baseUrl: "https://server.api.pollar.xyz/v3/",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const capabilities = await client.getAppCapabilities();
      expect(capabilities).toEqual({
        configured: true,
        rampAvailable: true,
        sponsoredFees: true,
        mcpGatewayUrl: "https://mcp.api.pollar.xyz/mcp",
        chains: ["SOLANA"],
        network: "mainnet",
        applicationName: "Treasol Terminal",
      });
      expect(mockFetch).toHaveBeenCalledWith(
        "https://server.api.pollar.xyz/v3/applications/config",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({ "x-pollar-api-key": "sk_test_pollar_secret" }),
        })
      );
    });

    it("respects explicit rampEnabled: false and defaults sponsoredFees to false when absent", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            content: {
              application: {
                name: "Treasol Sandbox",
                network: "testnet",
                chains: ["SOLANA"],
                rampEnabled: false,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new PollarServerClient({
        secretKey: "sk_test_pollar_secret",
        mcpGatewayUrl: "https://custom.mcp.pollar.xyz/mcp",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const capabilities = await client.getAppCapabilities();
      expect(capabilities).toEqual({
        configured: true,
        rampAvailable: false,
        sponsoredFees: false,
        mcpGatewayUrl: "https://custom.mcp.pollar.xyz/mcp",
        chains: ["SOLANA"],
        network: "testnet",
        applicationName: "Treasol Sandbox",
      });
    });

    it("falls back to /wallets when /applications/config is unavailable", async () => {
      const mockFetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith("/applications/config")) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.endsWith("/wallets")) {
          return new Response(
            JSON.stringify({
              content: [
                { id: "w_1", chain: "SOLANA", address: testWallet, sponsored: true },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("Not Found", { status: 404 });
      });

      const client = new PollarServerClient({
        secretKey: "sk_test_pollar_secret",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const capabilities = await client.getAppCapabilities();
      expect(capabilities).toEqual({
        configured: true,
        rampAvailable: true,
        sponsoredFees: true,
        mcpGatewayUrl: "https://mcp.api.pollar.xyz/mcp",
        totalWallets: 1,
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("degrades gracefully with a note when both /applications/config and /wallets fail", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("Unauthorized", { status: 401 }));

      const client = new PollarServerClient({
        secretKey: "sk_test_pollar_secret",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const capabilities = await client.getAppCapabilities();
      expect(capabilities.configured).toBe(true);
      expect(capabilities.rampAvailable).toBe(false);
      expect(capabilities.sponsoredFees).toBe(false);
      expect(capabilities.mcpGatewayUrl).toBe("https://mcp.api.pollar.xyz/mcp");
      expect(capabilities.note).toContain("401");
    });
  });
});
