export interface PollarWalletVerificationResult {
  configured: boolean;
  verified: boolean;
  walletAddress: string;
  wallet?: Record<string, unknown> | null;
  recentTransactions?: Record<string, unknown>[];
  totalWallets?: number;
  note?: string;
}

export interface PollarAppCapabilities {
  configured: boolean;
  rampAvailable: boolean;
  sponsoredFees: boolean;
  mcpGatewayUrl: string;
  chains?: string[];
  network?: string;
  applicationName?: string;
  totalWallets?: number;
  note?: string;
}

export interface PollarServerClientOptions {
  secretKey?: string;
  baseUrl?: string;
  mcpGatewayUrl?: string;
  fetchImpl?: typeof fetch;
}

const DEFAULT_POLLAR_SERVER_API_URL = "https://server.api.pollar.xyz/v3";
const DEFAULT_POLLAR_MCP_GATEWAY_URL = "https://mcp.api.pollar.xyz/mcp";
const SPONSORED_FEE_KEYS = [
  "sponsoredFees",
  "sponsoredTransactions",
  "sponsorFees",
  "gasless",
  "gaslessEnabled",
  "sponsorGas",
];
const RAMP_AVAILABLE_KEYS = ["rampAvailable", "rampEnabled", "onRampEnabled", "rampsEnabled"];

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readBooleanFlag(record: Record<string, unknown> | null, keys: string[]): boolean | null {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "boolean") return val;
  }
  return null;
}

function readString(record: Record<string, unknown> | null, key: string): string | undefined {
  if (!record) return undefined;
  const val = record[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function extractStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items;
}

function extractArray(payload: unknown, keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
  }
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  for (const key of keys) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) {
      return candidate.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
    }
    if (candidate && typeof candidate === "object") {
      const nested = candidate as Record<string, unknown>;
      for (const nestedKey of keys) {
        if (Array.isArray(nested[nestedKey])) {
          return (nested[nestedKey] as unknown[]).filter(
            (item): item is Record<string, unknown> => Boolean(item && typeof item === "object")
          );
        }
      }
    }
  }
  return [];
}

function walletMatchesAddress(record: Record<string, unknown>, target: string): boolean {
  const candidates = [record.address, record.walletAddress, record.publicKey];
  return candidates.some((val) => typeof val === "string" && val.trim() === target);
}

function txMatchesAddress(record: Record<string, unknown>, target: string): boolean {
  const candidates = [
    record.address,
    record.walletAddress,
    record.from,
    record.to,
    record.source,
    record.destination,
    record.sender,
    record.recipient,
  ];
  return candidates.some((val) => typeof val === "string" && val.trim() === target);
}

/**
 * Optional client for Pollar Server API (/v3) wallet and transaction verification.
 * Gracefully degrades when POLLAR_SECRET_KEY is not configured.
 */
export class PollarServerClient {
  private readonly explicitSecretKey?: string;
  private readonly explicitBaseUrl?: string;
  private readonly explicitMcpGatewayUrl?: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(options?: PollarServerClientOptions) {
    this.explicitSecretKey = options?.secretKey;
    this.explicitBaseUrl = options?.baseUrl;
    this.explicitMcpGatewayUrl = options?.mcpGatewayUrl;
    this.fetchImpl = options?.fetchImpl;
  }

  private getSecretKey(): string {
    return (this.explicitSecretKey ?? process.env.POLLAR_SECRET_KEY ?? "").trim();
  }

  private getBaseUrl(): string {
    const raw = (this.explicitBaseUrl ?? process.env.POLLAR_SERVER_API_URL ?? DEFAULT_POLLAR_SERVER_API_URL).trim();
    return raw.replace(/\/+$/, "");
  }

  private getMcpGatewayUrl(): string {
    const raw = (
      this.explicitMcpGatewayUrl ??
      process.env.POLLAR_MCP_GATEWAY_URL ??
      DEFAULT_POLLAR_MCP_GATEWAY_URL
    ).trim();
    return raw || DEFAULT_POLLAR_MCP_GATEWAY_URL;
  }

  isConfigured(): boolean {
    return this.getSecretKey().length > 0;
  }

  private async requestJson(path: string): Promise<unknown> {
    const secretKey = this.getSecretKey();
    const url = `${this.getBaseUrl()}${path}`;
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    const res = await doFetch(url, {
      method: "GET",
      headers: {
        "x-pollar-api-key": secretKey,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Pollar Server API ${res.status}${text ? `: ${text.slice(0, 180)}` : ""}`);
    }
    return res.json();
  }

  async getAppCapabilities(): Promise<PollarAppCapabilities> {
    const mcpGatewayUrl = this.getMcpGatewayUrl();
    if (!this.isConfigured()) {
      return {
        configured: false,
        rampAvailable: false,
        sponsoredFees: false,
        mcpGatewayUrl,
      };
    }

    try {
      const configPayload = await this.requestJson("/applications/config");
      const root = asRecord(configPayload);
      const content = asRecord(root?.content) ?? root;
      const app = asRecord(content?.application) ?? content;

      const chains = extractStringArray(app?.chains) ?? extractStringArray(content?.chains);
      const network = readString(app, "network") ?? readString(content, "network");
      const applicationName = readString(app, "name") ?? readString(content, "name");

      const sponsoredFees =
        readBooleanFlag(app, SPONSORED_FEE_KEYS) ??
        readBooleanFlag(content, SPONSORED_FEE_KEYS) ??
        false;

      const explicitRamp =
        readBooleanFlag(app, RAMP_AVAILABLE_KEYS) ??
        readBooleanFlag(content, RAMP_AVAILABLE_KEYS);

      const rampAvailable = explicitRamp ?? (chains ? chains.length > 0 : Boolean(app || content));

      return {
        configured: true,
        rampAvailable,
        sponsoredFees,
        mcpGatewayUrl,
        ...(chains ? { chains } : {}),
        ...(network ? { network } : {}),
        ...(applicationName ? { applicationName } : {}),
      };
    } catch {
      // Fall back to /wallets when /applications/config is unavailable on /v3
    }

    try {
      const walletsPayload = await this.requestJson("/wallets");
      const wallets = extractArray(walletsPayload, ["wallets", "content", "data", "items"]);
      const sponsoredFees = wallets.some(
        (w) => readBooleanFlag(w, SPONSORED_FEE_KEYS) === true || w.sponsored === true
      );

      return {
        configured: true,
        rampAvailable: true,
        sponsoredFees,
        mcpGatewayUrl,
        totalWallets: wallets.length,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Pollar capabilities check failed";
      return {
        configured: true,
        rampAvailable: false,
        sponsoredFees: false,
        mcpGatewayUrl,
        note: message,
      };
    }
  }

  async verifyWallet(walletAddress: string): Promise<PollarWalletVerificationResult> {
    const cleanAddress = walletAddress.trim();
    if (!this.isConfigured()) {
      return {
        configured: false,
        verified: false,
        walletAddress: cleanAddress,
        note: "POLLAR_SECRET_KEY not set",
      };
    }

    const walletsPayload = await this.requestJson("/wallets");
    const wallets = extractArray(walletsPayload, ["wallets", "content", "data", "items"]);
    const matchedWallet = wallets.find((w) => walletMatchesAddress(w, cleanAddress)) ?? null;

    let recentTransactions: Record<string, unknown>[] = [];
    try {
      const txPayload = await this.requestJson("/transactions");
      const allTxs = extractArray(txPayload, ["transactions", "content", "data", "items"]);
      recentTransactions = allTxs.filter((tx) => txMatchesAddress(tx, cleanAddress)).slice(0, 10);
    } catch {
      recentTransactions = [];
    }

    return {
      configured: true,
      verified: Boolean(matchedWallet),
      walletAddress: cleanAddress,
      wallet: matchedWallet,
      recentTransactions,
      totalWallets: wallets.length,
    };
  }
}
