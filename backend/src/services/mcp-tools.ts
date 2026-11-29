import crypto from "crypto";
import { PublicKey } from "@solana/web3.js";
import { AgentWalletService } from "./agent-wallet.js";
import { PacificaClient } from "./pacifica-client.js";
import { RaydiumClient } from "./raydium-client.js";
import { PaperTradingEngine, PaperTradeRecord } from "./paper-engine.js";
import { FaucetService } from "./faucet.js";
import { PermitService } from "./permit-service.js";
import type { WalletTransferService } from "./wallet-transfer.js";
import type { CreditService } from "./credit-service.js";
import type { TreasolDatabase } from "./sqlite-db.js";
import type { AiProvenanceService } from "./provenance-service.js";
import { PortfolioRebalancer } from "./rebalancer.js";
import { Strategy, StrategySchema } from "../schemas/strategy.js";

export interface AgentPosition {
  id: string;
  ownerAddress: string;
  agentAddress: string;
  asset: string;
  venue: "pacifica" | "raydium" | "jupiter";
  side: "long" | "short" | "spot";
  sizeUsd: number;
  leverage: number;
  entryPrice: number;
  openedAt: string;
}

export interface McpToolExecutionRecord {
  tool: string;
  category: "read" | "tx" | "strategy";
  args: Record<string, any>;
  result: any;
  summary: string;
  timestamp: string;
}

export interface CronControlDelegate {
  startStrategyCron(strategyId: string): Strategy | null;
  stopStrategyCron(strategyId: string): Strategy | null;
  tickStrategy(strategyId: string): Promise<any>;
  getStatus(): any;
}

export interface McpToolDeps {
  agentWalletService: AgentWalletService;
  pacificaClient: PacificaClient;
  raydiumClient: RaydiumClient;
  paperEngine: PaperTradingEngine;
  faucetService: FaucetService;
  permitService: PermitService;
  walletTransfer?: WalletTransferService;
  creditService?: CreditService;
  provenanceService?: AiProvenanceService;
  rebalancer?: PortfolioRebalancer;
  strategiesStore: Map<string, Strategy>;
  db?: TreasolDatabase;
}

/**
 * Shared MCP tool registry and execution engine used by both the standalone
 * stdio MCP server and the in-app /chat Gemini tool-calling loop.
 */
export class McpToolService {
  private deps: McpToolDeps;
  private positions: Map<string, AgentPosition[]> = new Map();
  private cronDelegate?: CronControlDelegate;

  constructor(deps: McpToolDeps) {
    this.deps = deps;
    if (deps.db) {
      for (const pos of deps.db.listPositions()) {
        const list = this.positions.get(pos.ownerAddress) || [];
        list.push(pos);
        this.positions.set(pos.ownerAddress, list);
      }
    }
  }

  setCronDelegate(delegate: CronControlDelegate): void {
    this.cronDelegate = delegate;
  }

  getToolDefinitions() {
    return [
      {
        name: "get_market_telemetry",
        category: "read" as const,
        description:
          "Query real-time market data for SOL and BTC from Pacifica Perpetuals, including mark price, oracle price, 1h funding rate (%), open interest, and 24h volume.",
        parameters: {
          type: "object",
          properties: {
            symbol: {
              type: "string",
              description: "Asset symbol to query: 'SOL', 'BTC', or 'ALL' (default 'ALL')",
              enum: ["SOL", "BTC", "ALL"],
            },
          },
        },
      },
      {
        name: "get_agent_wallet_info",
        category: "read" as const,
        description:
          "Resolve or auto-generate the user's embedded Agent Wallets, list all wallet labels/shortTags/addresses, and query the active wallet's SOL & USDC balance, open positions, and on-chain permit status without exposing the user's main wallet.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key (base58).",
            },
          },
          required: ["ownerAddress"],
        },
      },
      {
        name: "get_open_positions",
        category: "read" as const,
        description:
          "List all currently open spot and perpetual positions managed by the user's embedded Agent Wallet.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key (base58).",
            },
          },
          required: ["ownerAddress"],
        },
      },
      {
        name: "execute_spot_trade",
        category: "tx" as const,
        description:
          "Execute an immediate spot swap on Raydium Devnet DEX (SOL, USDC, dUSDC, dRAY, BTC) using the user's embedded Agent Wallet.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key.",
            },
            side: {
              type: "string",
              description: "'buy' to swap USDC/SOL -> asset, or 'sell' to swap asset -> USDC",
              enum: ["buy", "sell"],
            },
            asset: {
              type: "string",
              description: "Target token symbol: 'SOL', 'USDC', 'dUSDC', 'dRAY', or 'BTC'",
              enum: ["SOL", "USDC", "dUSDC", "dRAY", "BTC"],
            },
            inputToken: {
              type: "string",
              description: "Optional explicit source token: 'SOL', 'USDC', 'dUSDC', 'dRAY', or 'BTC'",
            },
            outputToken: {
              type: "string",
              description: "Optional explicit destination token: 'SOL', 'USDC', 'dUSDC', 'dRAY', or 'BTC'",
            },
            amountUsd: {
              type: "number",
              description: "Trade size in USD / USDC (e.g. 5, 25, 50)",
            },
            amountToken: {
              type: "number",
              description: "Optional trade size in units of inputToken (e.g. 2 for '2 SOL')",
            },
            swapAll: {
              type: "boolean",
              description: "Set true when user asks to swap ALL / seluruh / semua balance of inputToken",
            },
            slippageBps: {
              type: "number",
              description: "Slippage tolerance in basis points (default 50 = 0.5%, max 500)",
            },
            executeLive: {
              type: "boolean",
              description: "Execute live on-chain swap on Raydium (defaults to true in runtime).",
            },
          },
          required: ["asset"],
        },
      },
      {
        name: "transfer_token",
        category: "tx" as const,
        description:
          "Transfer native SOL or Devnet SPL tokens (USDC, dUSDC, dRAY) out of the user's embedded Agent Wallet to an external Solana wallet address or back to the user's main wallet ('MAIN_WALLET').",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key (base58).",
            },
            destinationAddress: {
              type: "string",
              description:
                "Recipient Solana base58 public key, 'MAIN_WALLET' / ownerAddress (to withdraw to user's main wallet), or an Agent Wallet label/tag such as 'Wallet 2', 'W2', or its custom name.",
            },
            asset: {
              type: "string",
              description: "Asset symbol to transfer: 'SOL', 'USDC', 'dUSDC', 'dRAY', or 'USDP'",
              enum: ["SOL", "USDC", "dUSDC", "dRAY", "USDP"],
            },
            amountToken: {
              type: "number",
              description: "Token quantity to transfer (required unless sendAll is true)",
            },
            sendAll: {
              type: "boolean",
              description: "Set true to transfer the entire available balance of the asset",
            },
          },
          required: ["destinationAddress", "asset"],
        },
      },
      {
        name: "buy_ai_credits",
        category: "tx" as const,
        description:
          "Purchase AI Credits using native SOL on Solana Devnet (Starter 50 credits = 0.01 SOL, Trader 200 credits = 0.03 SOL, Pro 1000 credits = 0.10 SOL). Requires manual approval.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key (base58).",
            },
            packageId: {
              type: "string",
              enum: ["starter", "trader", "pro"],
              description: "Credit package ID ('starter'=50, 'trader'=200, 'pro'=1000)",
            },
            credits: {
              type: "number",
              description: "Requested AI credits count (50, 200, or 1000)",
            },
            paymentSource: {
              type: "string",
              enum: ["agent_wallet", "main_wallet"],
              description: "Whether to pay from embedded Agent Wallet or Main Wallet/Pollar",
            },
            paymentAsset: {
              type: "string",
              enum: ["SOL", "USDC", "dUSDC"],
              description: "Payment asset: 'SOL', 'USDC', or 'dUSDC' (default 'SOL')",
            },
          },
          required: [],
        },
      },
      {
        name: "rebalance_portfolio",
        category: "tx" as const,
        description:
          "Rebalance the Agent Wallet portfolio to target asset percentage weights (e.g. { SOL: 60, dUSDC: 40 }) when allocation drift exceeds driftThresholdPct, enforcing Permit spending limits.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key (base58).",
            },
            targetWeights: {
              type: "object",
              description: "Map of asset symbol to target weight % (e.g. { SOL: 60, dUSDC: 40 }).",
            },
            driftThresholdPct: {
              type: "number",
              description: "Minimum allocation drift percentage required before executing trades (default 5).",
            },
            slippageBps: {
              type: "number",
              description: "Max slippage in basis points (default 50).",
            },
            executeLive: {
              type: "boolean",
              description: "Execute live swaps on Raydium Devnet (defaults to true in runtime).",
            },
          },
          required: ["targetWeights"],
        },
      },
      {
        name: "execute_perp_order",
        category: "tx" as const,
        description:
          "Execute an immediate perpetual market order (long, short, or close/sell position) on Pacifica Testnet Perpetuals signed by the user's embedded Agent Wallet. Auto-provisions Testnet USDP margin on first trade. Leverage is safety-capped at 2x.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key.",
            },
            side: {
              type: "string",
              description: "'long' to open long, 'short' to open short, or 'close' to sell/close an existing position",
              enum: ["long", "short", "close"],
            },
            asset: {
              type: "string",
              description: "Target perpetual market symbol: 'SOL' or 'BTC'",
              enum: ["SOL", "BTC"],
            },
            amountUsd: {
              type: "number",
              description: "Collateral/margin size in USDC (default 50)",
            },
            leverage: {
              type: "number",
              description: "Leverage multiplier (1 or 2, max 2x)",
            },
            slippageBps: {
              type: "number",
              description: "Max slippage in basis points (default 50 = 0.5%)",
            },
            executeLive: {
              type: "boolean",
              description: "Execute live order on Pacifica Testnet (defaults to true in runtime).",
            },
          },
          required: ["side", "asset"],
        },
      },
      {
        name: "mint_testnet_usdp",
        category: "tx" as const,
        description:
          "Mint free Pacifica Testnet USDP margin and deposit it into the user's Pacifica Testnet vault (Testnet-only perpetual collateral; requires >= 0.003 Devnet SOL for gas). Call this when the user asks to mint/get USDP or tries to swap SOL/USDC/dUSDC into USDP while on Testnet.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key (base58).",
            },
            amountUsdp: {
              type: "number",
              description: "Amount of Pacifica Testnet USDP to mint and deposit (default 500, max 5000).",
            },
          },
          required: ["ownerAddress"],
        },
      },
      {
        name: "create_automated_strategy",
        category: "strategy" as const,
        description:
          "Create a schema-validated automated trading strategy with an entry trigger/action and optional exit trigger (e.g. buy/long when funding rate <= -0.05% and sell/close when funding rate >= 0.02%), optionally activating its background cronjob immediately.",
        parameters: {
          type: "object",
          properties: {
            ownerAddress: {
              type: "string",
              description: "Connected user's main Solana wallet public key.",
            },
            title: { type: "string", description: "Short strategy title" },
            targetAsset: { type: "string", enum: ["SOL", "BTC"], description: "Target asset" },
            entryTriggerType: {
              type: "string",
              enum: ["funding_rate", "price_threshold", "schedule"],
              description: "Condition metric for entry",
            },
            entryOperator: { type: "string", enum: ["<=", ">=", "<", ">", "=="] },
            entryValue: { type: "number", description: "Entry threshold (e.g. -0.05 for -0.05% funding, or 180 for USD price)" },
            entryActionType: {
              type: "string",
              enum: ["spot_swap", "perp_long", "perp_short"],
              description: "Action when entry triggers (spot_swap on Raydium DEX, or perp_long/perp_short on Pacifica Testnet)",
            },
            inputToken: { type: "string", description: "Optional source token (SOL, USDC, dUSDC, dRAY, BTC)" },
            outputToken: { type: "string", description: "Optional target token (SOL, USDC, dUSDC, dRAY, BTC)" },
            amountUsd: { type: "number", description: "Trade size in USD (default 50)" },
            leverage: { type: "number", description: "Leverage 1-2x" },
            exitTriggerType: {
              type: "string",
              enum: ["funding_rate", "price_threshold"],
              description: "Optional exit/sell condition metric",
            },
            exitOperator: { type: "string", enum: ["<=", ">=", "<", ">", "=="] },
            exitValue: { type: "number", description: "Optional exit/sell threshold" },
            intervalSeconds: { type: "number", description: "Interval in seconds for schedule triggers (e.g. 120 for every 2 minutes)" },
            maxExecutions: { type: "number", description: "Optional max executions (e.g. 1 for one-shot)" },
            activateCron: { type: "boolean", description: "Start background cronjob immediately (default true)" },
          },
          required: ["targetAsset", "entryTriggerType", "entryOperator", "entryValue", "entryActionType"],
        },
      },
      {
        name: "manage_strategy_cronjob",
        category: "strategy" as const,
        description:
          "Start, pause, list, or immediately tick a background automated strategy cronjob.",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "start", "pause", "run_now"],
              description: "Cronjob control operation",
            },
            strategyId: {
              type: "string",
              description: "Strategy UUID for start/pause/run_now",
            },
            ownerAddress: {
              type: "string",
              description: "Optional owner wallet filter",
            },
          },
          required: ["action"],
        },
      },
    ];
  }

  getToolCategory(name: string): "read" | "tx" | "strategy" {
    const found = this.getToolDefinitions().find((t) => t.name === name);
    return found?.category || "read";
  }

  private resolveOwnerAddress(provided?: string): string {
    if (provided) {
      try {
        return new PublicKey(provided).toBase58();
      } catch {
        // Fall through to default wallet if non-base58 string passed in tests
      }
    }
    const existing = this.deps.agentWalletService.listPublicWallets();
    if (existing.length > 0) {
      return existing[0].ownerAddress;
    }
    return "DemoOwner111111111111111111111111111111111";
  }

  private ensureAgentWallet(ownerAddress?: string) {
    const owner = this.resolveOwnerAddress(ownerAddress);
    const summary = this.deps.agentWalletService.getOrCreateAgentWallet(owner);
    const keypair = this.deps.agentWalletService.getAgentKeypair(owner);
    if (!keypair) {
      throw new Error(`Unable to load agent keypair for ${owner}`);
    }
    return { owner, summary, keypair };
  }

  listAgentWallets(ownerAddress?: string) {
    const owner = this.resolveOwnerAddress(ownerAddress);
    try {
      return this.deps.agentWalletService.listWalletsForOwner(owner);
    } catch {
      return [];
    }
  }

  resolveTransferDestination(
    ownerAddress: string | undefined,
    rawDest: string
  ): { address: string; label?: string; kind: "main" | "agent_wallet" | "external" } | null {
    const trimmed = String(rawDest || "").trim();
    if (!trimmed) return null;

    const owner = this.resolveOwnerAddress(ownerAddress);
    const isMainAlias =
      /^(main_wallet|main|my_wallet|my wallet|wallet utama|dompet utama|dompet saya|owner|owner wallet)$/i.test(
        trimmed
      ) || trimmed === owner;
    if (isMainAlias) {
      return { address: owner, label: "Main Wallet", kind: "main" };
    }

    const wallets = this.listAgentWallets(owner);
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const trimmedLower = trimmed.toLowerCase();
    const trimmedNorm = norm(trimmed);

    const byLabelOrTag = wallets.find(
      (w) =>
        w.agentAddress === trimmed ||
        w.label.toLowerCase() === trimmedLower ||
        w.shortTag.toLowerCase() === trimmedLower ||
        (trimmedNorm.length > 0 &&
          (norm(w.label) === trimmedNorm || norm(w.shortTag) === trimmedNorm))
    );
    if (byLabelOrTag) {
      return {
        address: byLabelOrTag.agentAddress,
        label: byLabelOrTag.label,
        kind: "agent_wallet",
      };
    }

    const indexMatch = trimmedLower.match(/^(?:wallet|akun|dompet|account)\s*#?(\d+)$/i);
    if (indexMatch) {
      const idxNum = parseInt(indexMatch[1], 10);
      const tagTarget = `w${idxNum}`;
      const byIndex =
        wallets.find((w) => w.shortTag.toLowerCase() === tagTarget) ||
        (idxNum >= 1 && idxNum <= wallets.length ? wallets[idxNum - 1] : undefined);
      if (byIndex) {
        return {
          address: byIndex.agentAddress,
          label: byIndex.label,
          kind: "agent_wallet",
        };
      }
    }

    try {
      const pubkey = new PublicKey(trimmed);
      return { address: pubkey.toBase58(), kind: "external" };
    } catch {
      return null;
    }
  }

  getPositionsForOwner(ownerAddress: string): AgentPosition[] {
    const owner = this.resolveOwnerAddress(ownerAddress);
    return this.positions.get(owner) || [];
  }

  private addPosition(pos: AgentPosition): void {
    const list = this.positions.get(pos.ownerAddress) || [];
    list.push(pos);
    this.positions.set(pos.ownerAddress, list);
    this.deps.db?.upsertPosition(pos);
  }

  private closePositions(ownerAddress: string, asset: string, venue?: "pacifica" | "raydium" | "jupiter"): AgentPosition[] {
    const list = this.positions.get(ownerAddress) || [];
    const upperAsset = asset.toUpperCase();
    const closed: AgentPosition[] = [];
    const remaining: AgentPosition[] = [];

    for (const pos of list) {
      const matchesAsset = pos.asset.toUpperCase() === upperAsset;
      const matchesVenue =
        !venue ||
        pos.venue === venue ||
        (venue === "raydium" && pos.venue === "jupiter");
      if (matchesAsset && matchesVenue) {
        closed.push(pos);
        this.deps.db?.deletePosition(pos.id);
      } else {
        remaining.push(pos);
      }
    }

    this.positions.set(ownerAddress, remaining);
    return closed;
  }

  private compareCondition(actual: number, operator: string, target: number): boolean {
    switch (operator) {
      case "<=":
        return actual <= target;
      case ">=":
        return actual >= target;
      case "<":
        return actual < target;
      case ">":
        return actual > target;
      case "==":
        return Math.abs(actual - target) < 1e-6;
      default:
        return false;
    }
  }

  async executeTool(
    name: string,
    args: Record<string, any> = {},
    contextOwnerAddress?: string
  ): Promise<McpToolExecutionRecord> {
    const ownerInput = (args.ownerAddress as string) || contextOwnerAddress;
    const category = this.getToolCategory(name);
    const timestamp = new Date().toISOString();

    const record = await this.executeToolSwitch(name, args, ownerInput, category, timestamp);
    if (
      this.deps.provenanceService &&
      category !== "read" &&
      record.result &&
      typeof record.result === "object" &&
      !Array.isArray(record.result)
    ) {
      try {
        const owner = this.resolveOwnerAddress(ownerInput);
        const keypair = this.deps.agentWalletService.getAgentKeypair(owner) ?? undefined;
        const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
        const proof = await this.deps.provenanceService.recordDecisionProof({
          ownerAddress: owner,
          source: args.strategyId ? "cron_execution" : "mcp_tool",
          model: typeof args.model === "string" ? args.model : "mcp",
          promptOrTrigger: `${name}(${JSON.stringify(args).slice(0, 140)})`,
          parsedParams: args,
          executionSummary: record.summary,
          agentKeypair: keypair,
          recordOnChain: !isTestEnv,
        });
        record.result = { ...record.result, provenance: proof };
      } catch {
        // Non-blocking provenance audit
      }
    }
    return record;
  }

  private async executeToolSwitch(
    name: string,
    args: Record<string, any>,
    ownerInput: string | undefined,
    category: "read" | "tx" | "strategy",
    timestamp: string
  ): Promise<McpToolExecutionRecord> {
    switch (name) {
      case "get_market_telemetry": {
        const symbol = ((args.symbol as string) || "ALL").toUpperCase();
        let formatted: any[] = [];
        try {
          const rawPrices = await this.deps.pacificaClient.getPrices();
          let filtered = rawPrices.filter((item) => {
            const sym = item.symbol.toUpperCase();
            return sym === "SOL" || sym === "BTC";
          });
          if (symbol !== "ALL") {
            filtered = filtered.filter((item) => item.symbol.toUpperCase() === symbol);
          }
          formatted = filtered.map((item) => ({
            symbol: item.symbol,
            markPriceUsd: Number(item.mark),
            oraclePriceUsd: Number(item.oracle),
            fundingRate1hPercent: Number((Number(item.funding) * 100).toFixed(4)),
            openInterest: Number(item.open_interest),
            volume24hUsd: Number(item.volume_24h),
            source: "pacifica_live",
          }));
        } catch {
          // Offline fallback telemetry via PaperTradingEngine
          const targets = symbol === "ALL" ? ["SOL", "BTC"] : [symbol];
          for (const sym of targets) {
            const markPriceUsd = Number((await this.deps.paperEngine.getLatestPrice(sym)).toFixed(2));
            const fundingRate1hPercent = Number((await this.deps.paperEngine.getFundingRate(sym)).toFixed(4));
            formatted.push({
              symbol: sym,
              markPriceUsd,
              oraclePriceUsd: markPriceUsd,
              fundingRate1hPercent,
              source: "fallback_telemetry",
            });
          }
        }

        const summary = formatted
          .map((t) => `${t.symbol}: $${t.markPriceUsd} (funding ${t.fundingRate1hPercent}%)`)
          .join(" | ");

        return { tool: name, category, args, result: formatted, summary, timestamp };
      }

      case "get_agent_wallet_info": {
        const { owner, summary } = this.ensureAgentWallet(ownerInput);
        const wallets = this.listAgentWallets(owner);
        const balance = await this.deps.faucetService.getBalance(summary.agentAddress);
        const splBalances = this.deps.walletTransfer
          ? await this.deps.walletTransfer.getSplBalances(summary.agentAddress).catch(() => null)
          : null;
        const openPositions = this.getPositionsForOwner(owner);
        const permit = await this.deps.permitService.getPermitStatus(owner).catch(() => null);

        const result = {
          ownerAddress: owner,
          agentAddress: summary.agentAddress,
          activeLabel: summary.label,
          activeShortTag: summary.shortTag,
          isNew: summary.isNew,
          wallets: wallets.map((w) => ({
            label: w.label,
            shortTag: w.shortTag,
            agentAddress: w.agentAddress,
            isActive: w.isActive,
          })),
          balance,
          splBalances,
          openPositionsCount: openPositions.length,
          openPositions,
          permitActive: Boolean(permit?.exists && permit?.isActive),
        };

        const walletTags = wallets
          .map((w) => `${w.label} [${w.shortTag}${w.isActive ? "*" : ""}]: ${w.agentAddress}`)
          .join(", ");

        return {
          tool: name,
          category,
          args: { ownerAddress: owner },
          result,
          summary: `${summary.label} ${summary.agentAddress.slice(0, 6)}...${summary.agentAddress.slice(-4)} (${balance.solBalance} SOL, $${balance.usdcBalance} USDC)${wallets.length > 1 ? ` | Wallets: ${walletTags}` : ""}`,
          timestamp,
        };
      }

      case "get_open_positions": {
        const { owner, summary } = this.ensureAgentWallet(ownerInput);
        const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
        const localPac = this.getPositionsForOwner(owner).filter((p) => p.venue === "pacifica");
        let positions: any[] = localPac;
        if (!isTestEnv) {
          const livePac = await this.deps.pacificaClient.getPositions(summary.agentAddress).catch(() => null);
          if (Array.isArray(livePac)) {
            positions = livePac
              .filter((lp: any) => Math.abs(Number(lp.amount || 0)) > 0)
              .map((lp: any) => ({
                asset: String(lp.symbol || "").toUpperCase(),
                venue: "pacifica",
                side: lp.side === "ask" ? "short" : "long",
                sizeAsset: Math.abs(Number(lp.amount || 0)),
                entryPrice: Number(lp.entry_price || 0),
                isLive: true,
              }));
          }
        }
        return {
          tool: name,
          category,
          args: { ownerAddress: owner },
          result: { agentAddress: summary.agentAddress, positions },
          summary: `${positions.length} open Pacifica perp position(s) on Agent Wallet`,
          timestamp,
        };
      }

      case "execute_spot_trade": {
        const { owner, summary, keypair } = this.ensureAgentWallet(ownerInput);
        const inputToken = args.inputToken ? String(args.inputToken) : undefined;
        const outputToken = args.outputToken ? String(args.outputToken) : undefined;
        if (
          inputToken?.toUpperCase() === "USDP" ||
          outputToken?.toUpperCase() === "USDP" ||
          String(args.asset || "").trim().toUpperCase() === "USDP"
        ) {
          throw new Error(
            "Swapping to USDP is not available because this environment runs on Solana Devnet / Pacifica Testnet. For perpetual futures margin on Pacifica Testnet, use mint_testnet_usdp to mint free Testnet USDP instead (requires >= 0.003 Devnet SOL for gas)."
          );
        }
        const side: "buy" | "sell" =
          (args.side as "buy" | "sell") ||
          (outputToken?.toUpperCase().includes("USDC") ? "sell" : "buy");
        const rawAsset = ((args.asset as string) || outputToken || inputToken || "SOL").trim();
        const upperAsset = rawAsset.toUpperCase();
        const asset =
          upperAsset === "DUSDC"
            ? "dUSDC"
            : upperAsset === "DRAY"
              ? "dRAY"
              : upperAsset;
        const swapAll = Boolean(args.swapAll);
        const amountToken =
          typeof args.amountToken === "number" && args.amountToken > 0 ? args.amountToken : undefined;
        const amountUsd = Math.max(0.01, Number(args.amountUsd) || (amountToken || swapAll ? 1 : 50));
        const allowance = this.deps.permitService.checkTradeAllowance(
          owner,
          amountUsd,
          args.slippageBps != null ? Number(args.slippageBps) : undefined
        );
        if (!allowance.allowed) {
          throw new Error(allowance.reason || "Blocked by Security settings");
        }
        const slippageBps = allowance.effectiveSlippageBps;

        const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
        const executeLive = args.executeLive !== undefined ? Boolean(args.executeLive) : !isTestEnv;
        const strictLive = args.strictLive !== undefined ? Boolean(args.strictLive) : executeLive && !isTestEnv;

        const swapResult = await this.deps.raydiumClient.executeSpotTrade({
          side,
          asset,
          amountUsd,
          amountToken,
          swapAll,
          inputToken,
          outputToken,
          slippageBps,
          signerKeypair: keypair,
          executeLive,
          strictLive,
        });

        const settledUsd = swapResult.amountUsd || amountUsd;
        this.deps.permitService.recordSpendUsd(owner, settledUsd);
        const spendingUsdc = swapResult.inputToken.toUpperCase().includes("USDC");
        const receivingUsdc = swapResult.outputToken.toUpperCase().includes("USDC");
        const isClosingSwap = receivingUsdc;

        let realizedPnl = 0;
        if (!isClosingSwap) {
          if (spendingUsdc) {
            this.deps.faucetService.adjustUsdcBalance(summary.agentAddress, -settledUsd);
          }
          this.addPosition({
            id: crypto.randomUUID(),
            ownerAddress: owner,
            agentAddress: summary.agentAddress,
            asset: swapResult.asset || asset,
            venue: "raydium",
            side: "spot",
            sizeUsd: settledUsd,
            leverage: 1,
            entryPrice: swapResult.fillPriceUsd,
            openedAt: timestamp,
          });
        } else if (swapResult.inputToken.toUpperCase() === "SOL") {
          this.deps.faucetService.adjustUsdcBalance(summary.agentAddress, swapResult.outputAmount);
        } else {
          const closed = this.closePositions(owner, swapResult.asset || asset, "raydium");
          if (closed.length > 0) {
            const totalBasis = closed.reduce((acc, p) => acc + p.sizeUsd, 0);
            const avgEntry = closed.reduce((acc, p) => acc + p.entryPrice * p.sizeUsd, 0) / totalBasis;
            realizedPnl = Number(((swapResult.fillPriceUsd - avgEntry) / avgEntry * totalBasis).toFixed(2));
            if (receivingUsdc) {
              this.deps.faucetService.adjustUsdcBalance(summary.agentAddress, totalBasis + realizedPnl);
            }
          } else if (receivingUsdc) {
            this.deps.faucetService.adjustUsdcBalance(summary.agentAddress, settledUsd);
          }
        }

        const tradeRecord: PaperTradeRecord = {
          id: swapResult.txSignature.slice(0, 14),
          strategyId: (args.strategyId as string) || `chat-spot-${owner.slice(0, 8)}`,
          timestamp,
          type: isClosingSwap ? "spot_sell" : "spot_buy",
          asset: swapResult.asset || asset,
          entryPrice: swapResult.fillPriceUsd,
          currentPrice: swapResult.fillPriceUsd,
          amount: settledUsd,
          pnlUsd: realizedPnl,
          pnlPercent: settledUsd > 0 ? Number(((realizedPnl / settledUsd) * 100).toFixed(2)) : 0,
          status: isClosingSwap ? "CLOSED" : "OPEN",
          venue: "raydium",
          liveExecution: swapResult.mode === "live",
          inputToken: swapResult.inputToken,
          outputToken: swapResult.outputToken,
          inputAmount: swapResult.inputAmount,
          outputAmount: swapResult.outputAmount,
        };
        this.deps.paperEngine.addTrade(tradeRecord);

        const updatedBalance = await this.deps.faucetService.getBalance(summary.agentAddress);
        const splBalances = this.deps.walletTransfer
          ? await this.deps.walletTransfer.getSplBalances(summary.agentAddress).catch(() => null)
          : null;

        return {
          tool: name,
          category,
          args: {
            ownerAddress: owner,
            side: swapResult.side,
            asset,
            inputToken: swapResult.inputToken,
            outputToken: swapResult.outputToken,
            amountUsd: settledUsd,
            amountToken,
            slippageBps,
          },
          result: { ...swapResult, realizedPnl, updatedBalance, splBalances },
          summary: `SPOT ${swapResult.inputAmount} ${swapResult.inputToken} -> ${swapResult.outputAmount} ${swapResult.outputToken} ($${settledUsd}, ${swapResult.mode})`,
          timestamp,
        };
      }

      case "transfer_token": {
        const { owner, summary, keypair } = this.ensureAgentWallet(ownerInput);
        if (!this.deps.walletTransfer) {
          throw new Error("WalletTransferService is required for on-chain token transfers");
        }

        const rawDest = typeof args.destinationAddress === "string" ? args.destinationAddress.trim() : "";
        if (!rawDest) {
          throw new Error("Missing destinationAddress for transfer_token");
        }

        const resolved = this.resolveTransferDestination(owner, rawDest);
        if (!resolved) {
          throw new Error(`Invalid destination Solana address or unknown wallet name: "${rawDest}"`);
        }

        const destinationAddress = resolved.address;
        const asset = String(args.asset || "SOL").trim();
        const sendAll = Boolean(args.sendAll);
        const amountToken =
          typeof args.amountToken === "number" && Number.isFinite(args.amountToken) && args.amountToken > 0
            ? args.amountToken
            : undefined;

        if (!sendAll && !amountToken) {
          throw new Error("Transfer amountToken must be a positive number when sendAll is false");
        }

        const transferRes = await this.deps.walletTransfer.transferAsset({
          fromKeypair: keypair,
          destinationAddress,
          asset,
          amountToken,
          sendAll,
        });

        const updatedBalance = await this.deps.faucetService.getBalance(summary.agentAddress);
        const splBalances = await this.deps.walletTransfer.getSplBalances(summary.agentAddress).catch(() => null);

        return {
          tool: name,
          category,
          args: {
            ownerAddress: owner,
            destinationAddress,
            asset: transferRes.asset,
            amountToken: transferRes.amount,
            sendAll,
          },
          result: {
            ...transferRes,
            updatedBalance,
            splBalances,
          },
          summary: `TRANSFER ${transferRes.amount} ${transferRes.asset} -> ${destinationAddress.slice(0, 6)}...${destinationAddress.slice(-4)}`,
          timestamp,
        };
      }

      case "buy_ai_credits": {
        if (!this.deps.creditService) {
          throw new Error("CreditService is not configured");
        }
        if (!this.deps.walletTransfer) {
          throw new Error("WalletTransferService is required for AI credit payment");
        }
        const { owner, summary, keypair } = this.ensureAgentWallet(ownerInput);
        const paymentAsset =
          args.paymentAsset === "USDC" || args.paymentAsset === "dUSDC" ? args.paymentAsset : "SOL";
        const pkg = this.deps.creditService.resolvePackage({
          packageId: typeof args.packageId === "string" ? args.packageId : undefined,
          credits: typeof args.credits === "number" ? args.credits : undefined,
          amountSol: typeof args.amountSol === "number" ? args.amountSol : undefined,
          amountUsd: typeof args.amountUsd === "number" ? args.amountUsd : undefined,
        });

        const { purchase, account } = await this.deps.creditService.purchaseWithAgentWallet({
          ownerAddress: owner,
          packageId: pkg.id,
          credits: pkg.credits,
          paymentAsset,
          agentKeypair: keypair,
          walletTransfer: this.deps.walletTransfer,
        });

        const updatedBalance = await this.deps.faucetService.getBalance(summary.agentAddress);
        const paidLabel =
          paymentAsset === "SOL"
            ? `${purchase.amountSol} SOL`
            : `${purchase.amountToken ?? pkg.priceUsd ?? 0} ${paymentAsset}`;
        return {
          tool: name,
          category,
          args: {
            ownerAddress: owner,
            packageId: pkg.id,
            credits: pkg.credits,
            amountSol: pkg.priceSol,
            paymentAsset,
            paymentSource: "agent_wallet",
          },
          result: {
            ...purchase,
            creditsBalance: account,
            updatedBalance,
          },
          summary: `TOP UP +${purchase.credits} AI Credits (${paidLabel})`,
          timestamp,
        };
      }

      case "rebalance_portfolio": {
        const { owner, summary, keypair } = this.ensureAgentWallet(ownerInput);
        const rawWeights = (args.targetWeights && typeof args.targetWeights === "object"
          ? args.targetWeights
          : { SOL: 50, dUSDC: 50 }) as Record<string, number>;
        const driftThresholdPct = Number(args.driftThresholdPct) > 0 ? Number(args.driftThresholdPct) : 5;
        const slippageBps = Math.min(Math.max(Number(args.slippageBps) || 50, 5), 500);
        const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
        const executeLive = args.executeLive !== undefined ? Boolean(args.executeLive) : !isTestEnv;

        const bal = await this.deps.faucetService.getBalance(summary.agentAddress);
        const spl = this.deps.walletTransfer
          ? await this.deps.walletTransfer.getSplBalances(summary.agentAddress).catch(() => null)
          : null;
        const solPrice = await this.deps.paperEngine.getLatestPrice("SOL").catch(() => 150);
        const balances: Record<string, number> = {
          SOL: bal.solBalance,
          dUSDC: spl?.dUSDC ?? bal.usdcBalance,
          USDC: spl?.usdc ?? 0,
          dRAY: spl?.dRAY ?? 0,
        };
        const pricesUsd: Record<string, number> = {
          SOL: solPrice,
          dUSDC: 1,
          USDC: 1,
          dRAY: 2.5,
        };

        const rebalancer = this.deps.rebalancer || new PortfolioRebalancer();
        const plan = rebalancer.computePlan({
          balances,
          pricesUsd,
          targetWeights: rawWeights,
          driftThresholdPct,
          maxSlippageBps: slippageBps,
        });

        const execution = await rebalancer.executePlan({
          ownerAddress: owner,
          plan,
          executeLive,
          signerKeypair: keypair,
          checkPermit: (addr, usd, bps) => {
            const check = this.deps.permitService.checkTradeAllowance(addr, usd, bps);
            return {
              allowed: check.allowed,
              effectiveSlippageBps: check.effectiveSlippageBps,
              reason: check.reason,
            };
          },
          executeSpotTrade: async (swapParams) => {
            const res = await this.deps.raydiumClient.executeSpotTrade({
              ...swapParams,
              signerKeypair: keypair,
              executeLive,
              strictLive: false,
            });
            const usd = res.amountUsd || swapParams.amountUsd;
            this.deps.permitService.recordSpendUsd(owner, usd);
            this.deps.paperEngine.addTrade({
              id: res.txSignature.slice(0, 14),
              strategyId: (args.strategyId as string) || `rebalance-${owner.slice(0, 8)}`,
              timestamp,
              type: "rebalance",
              asset: res.asset,
              entryPrice: res.fillPriceUsd,
              currentPrice: res.fillPriceUsd,
              amount: usd,
              pnlUsd: 0,
              pnlPercent: 0,
              status: "CLOSED",
              venue: "raydium",
              liveExecution: res.mode === "live",
              inputToken: res.inputToken,
              outputToken: res.outputToken,
              inputAmount: res.inputAmount,
              outputAmount: res.outputAmount,
            });
            return res;
          },
        });

        const firstTx = execution.legResults.find((l) => l.trade?.txSignature)?.trade;
        return {
          tool: name,
          category,
          args: { ownerAddress: owner, targetWeights: rawWeights, driftThresholdPct, slippageBps },
          result: {
            plan,
            execution,
            txSignature: firstTx?.txSignature,
            explorerUrl: firstTx?.explorerUrl,
          },
          summary: execution.executed
            ? `REBALANCE ${execution.legsSucceeded} leg(s) ($${execution.totalExecutedUsd.toFixed(2)}, drift ${plan.snapshot.maxDriftPct.toFixed(1)}%)`
            : `REBALANCE skipped: ${execution.reason}`,
          timestamp,
        };
      }

      case "execute_perp_order": {
        const { owner, summary, keypair } = this.ensureAgentWallet(ownerInput);
        const side = (args.side as "long" | "short" | "close") || "long";
        const asset = ((args.asset as string) || "SOL").toUpperCase();
        const existingPositions = this.getPositionsForOwner(owner).filter(
          (p) => p.asset === asset && p.venue === "pacifica"
        );
        const openPos = existingPositions[0];
        const leverage = Math.min(Math.max(Number(args.leverage) || openPos?.leverage || 2, 1), 2);
        const slippageBps = Math.min(Math.max(Number(args.slippageBps) || 50, 5), 500);

        const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
        const executeLive = args.executeLive !== undefined ? Boolean(args.executeLive) : !isTestEnv;
        const strictLive = args.strictLive !== undefined ? Boolean(args.strictLive) : executeLive && !isTestEnv;

        let exactSizeAsset: number | undefined;
        let resolvedOpenSide: "long" | "short" = openPos?.side === "short" ? "short" : "long";
        let resolvedAmountUsd = Math.max(1, Number(args.amountUsd) || openPos?.sizeUsd || 50);

        if (side === "close" && executeLive && !isTestEnv) {
          const livePositions = await this.deps.pacificaClient.getPositions(summary.agentAddress).catch(() => []);
          const liveMatch = livePositions.find(
            (lp: any) => String(lp.symbol || "").toUpperCase() === asset && Math.abs(Number(lp.amount || 0)) > 0
          );
          if (liveMatch) {
            exactSizeAsset = Math.abs(Number(liveMatch.amount));
            resolvedOpenSide = liveMatch.side === "ask" ? "short" : "long";
            const entryPx = Number(liveMatch.entry_price || 0);
            if (!args.amountUsd && entryPx > 0) {
              resolvedAmountUsd = Math.max(1, Number(((exactSizeAsset * entryPx) / leverage).toFixed(2)));
            }
          }
        }

        const amountUsd = resolvedAmountUsd;

        const orderRes = await this.deps.pacificaClient.executePerpOrderWithAgent({
          agentKeypair: keypair,
          symbol: asset,
          side,
          amountUsd,
          exactSizeAsset,
          leverage,
          slippageBps,
          openSideToClose: resolvedOpenSide,
          executeLive,
          strictLive,
        });

        let postPacificaPosition: { side: "long" | "short"; sizeAsset: number; entryPrice: number } | null = null;
        if (orderRes.mode === "live" && !isTestEnv) {
          const postLive = await this.deps.pacificaClient.getPositions(summary.agentAddress).catch(() => null);
          if (Array.isArray(postLive)) {
            const postMatch = postLive.find(
              (lp: any) => String(lp.symbol || "").toUpperCase() === asset && Math.abs(Number(lp.amount || 0)) > 0
            );
            if (postMatch) {
              postPacificaPosition = {
                side: postMatch.side === "ask" ? "short" : "long",
                sizeAsset: Math.abs(Number(postMatch.amount)),
                entryPrice: Number(postMatch.entry_price || orderRes.fillPriceUsd),
              };
            }
          }
        }

        let realizedPnl = 0;
        if (side === "close") {
          const closed = this.closePositions(owner, asset, "pacifica");
          if (closed.length > 0) {
            for (const pos of closed) {
              const priceDiffRatio =
                pos.side === "long"
                  ? (orderRes.fillPriceUsd - pos.entryPrice) / pos.entryPrice
                  : (pos.entryPrice - orderRes.fillPriceUsd) / pos.entryPrice;
              realizedPnl += priceDiffRatio * pos.sizeUsd * pos.leverage;
            }
            realizedPnl = Number(realizedPnl.toFixed(2));
            const returnedCollateral = closed.reduce((acc, p) => acc + p.sizeUsd, 0);
            this.deps.faucetService.adjustUsdcBalance(summary.agentAddress, returnedCollateral + realizedPnl);
          }
        } else {
          this.deps.faucetService.adjustUsdcBalance(summary.agentAddress, -amountUsd);
          this.closePositions(owner, asset, "pacifica");
          const syncedSide = postPacificaPosition ? postPacificaPosition.side : side;
          const syncedSizeUsd = postPacificaPosition
            ? Number(((postPacificaPosition.sizeAsset * postPacificaPosition.entryPrice) / leverage).toFixed(2))
            : amountUsd;
          const syncedEntry = postPacificaPosition ? postPacificaPosition.entryPrice : orderRes.fillPriceUsd;
          if (!postPacificaPosition || postPacificaPosition.sizeAsset > 0) {
            this.addPosition({
              id: crypto.randomUUID(),
              ownerAddress: owner,
              agentAddress: summary.agentAddress,
              asset,
              venue: "pacifica",
              side: syncedSide,
              sizeUsd: Math.max(1, syncedSizeUsd),
              leverage,
              entryPrice: syncedEntry,
              openedAt: timestamp,
            });
          }
        }

        const tradeRecord: PaperTradeRecord = {
          id: orderRes.orderId.slice(0, 14),
          strategyId: (args.strategyId as string) || `chat-perp-${owner.slice(0, 8)}`,
          timestamp,
          type: side === "close" ? "perp_close" : side === "short" ? "perp_short" : "perp_long",
          asset,
          entryPrice: orderRes.fillPriceUsd,
          currentPrice: orderRes.fillPriceUsd,
          amount: amountUsd,
          pnlUsd: realizedPnl,
          pnlPercent: amountUsd > 0 ? Number(((realizedPnl / amountUsd) * 100).toFixed(2)) : 0,
          status: side === "close" ? "CLOSED" : "OPEN",
          venue: "pacifica",
          liveExecution: orderRes.mode === "live",
          leverage,
          inputToken: "USDP",
          outputToken: asset,
          outputAmount: orderRes.sizeAsset,
        };
        this.deps.paperEngine.addTrade(tradeRecord);

        const updatedBalance = await this.deps.faucetService.getBalance(summary.agentAddress);

        return {
          tool: name,
          category,
          args: { ownerAddress: owner, side, asset, amountUsd, leverage },
          result: { ...orderRes, realizedPnl, updatedBalance, postPacificaPosition },
          summary: `PERP ${side.toUpperCase()} $${amountUsd} ${asset} (${leverage}x) @ $${orderRes.fillPriceUsd} (${orderRes.mode})`,
          timestamp,
        };
      }

      case "mint_testnet_usdp": {
        const { owner, summary, keypair } = this.ensureAgentWallet(ownerInput);
        const amountUsdp = Math.min(5000, Math.max(1, Number(args.amountUsdp) || 500));
        const mintRes = await this.deps.pacificaClient.mintAndDepositTestUsdp(keypair, amountUsdp);
        const accountInfo = await this.deps.pacificaClient.getAccountInfo(summary.agentAddress).catch(() => null);
        return {
          tool: name,
          category,
          args: { ownerAddress: owner, amountUsdp },
          result: {
            ...mintRes,
            agentAddress: summary.agentAddress,
            accountInfo,
          },
          summary: `MINT +${mintRes.amount} Testnet USDP (Pacifica Margin)`,
          timestamp,
        };
      }

      case "create_automated_strategy": {
        const { owner, summary } = this.ensureAgentWallet(ownerInput);
        const targetAsset = ((args.targetAsset as string) || "SOL").toUpperCase();
        const entryActionType = (args.entryActionType as "spot_swap" | "perp_long" | "perp_short") || "spot_swap";
        const venue = entryActionType === "spot_swap" ? "raydium" : "pacifica";
        const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
        const amountUsd = Math.max(1, Number(args.amountUsd) || 50);
        const leverage = entryActionType === "spot_swap" ? 1 : Math.min(Math.max(Number(args.leverage) || 2, 1), 2);
        const activateCron = args.activateCron !== false;
        const draftOnly = Boolean(args.draftOnly);
        const isActiveNow = !draftOnly && activateCron;
        const intervalSeconds = Math.max(1, Number(args.intervalSeconds) || 30);
        const maxExecutions = args.maxExecutions !== undefined ? Math.max(1, Number(args.maxExecutions)) : undefined;
        const entryTriggerType = (args.entryTriggerType as any) || "funding_rate";

        const hasExit = args.exitTriggerType && args.exitOperator && args.exitValue !== undefined;

        const candidate: Strategy = {
          id: crypto.randomUUID(),
          title: (args.title as string) || `Auto ${targetAsset} ${entryActionType.replace("_", " ").toUpperCase()}`,
          description:
            entryTriggerType === "schedule"
              ? `Every ${intervalSeconds}s: ${entryActionType} $${amountUsd} ${targetAsset}${maxExecutions ? ` (max ${maxExecutions}x)` : ""}`
              : hasExit
                ? `Enter ${entryActionType} $${amountUsd} ${targetAsset} when ${entryTriggerType} ${args.entryOperator} ${args.entryValue}; exit when ${args.exitTriggerType} ${args.exitOperator} ${args.exitValue}`
                : `Enter ${entryActionType} $${amountUsd} ${targetAsset} when ${entryTriggerType} ${args.entryOperator} ${args.entryValue}`,
          walletAddress: owner,
          isLive: !isTestEnv,
          triggers: [
            {
              type: entryTriggerType,
              targetAsset,
              operator: (args.entryOperator as any) || "<=",
              value: Number(args.entryValue ?? (entryTriggerType === "schedule" ? intervalSeconds : -0.05)),
              intervalHours: Number((intervalSeconds / 3600).toFixed(4)),
            },
          ],
          actions: [
            {
              type: entryActionType,
              inputToken: args.inputToken ? String(args.inputToken) : "USDC",
              outputToken: args.outputToken ? String(args.outputToken) : targetAsset,
              amount: amountUsd,
              maxSlippageBps: 50,
              leverage,
              venue,
            },
          ],
          ...(hasExit
            ? {
                exitTriggers: [
                  {
                    type: args.exitTriggerType as any,
                    targetAsset,
                    operator: args.exitOperator as any,
                    value: Number(args.exitValue),
                    intervalHours: 1,
                  },
                ],
                exitAction: {
                  type: entryActionType === "spot_swap" ? "spot_swap" : "perp_short",
                  inputToken: targetAsset,
                  outputToken: "USDC",
                  amount: amountUsd,
                  maxSlippageBps: 50,
                  leverage,
                  venue,
                },
              }
            : {}),
          cronStatus: isActiveNow ? "active" : "paused",
          positionState: "idle",
          intervalSeconds,
          ...(maxExecutions ? { maxExecutions } : {}),
          ...(isActiveNow ? { cronStartedAt: timestamp } : {}),
          executionCount: 0,
          riskLimits: {
            maxDailyBudgetUsd: Math.max(500, amountUsd * 5),
            stopLossPercent: 5,
            takeProfitPercent: 10,
            reduceOnly: true,
          },
          createdAt: timestamp,
        };

        const parsed = StrategySchema.parse(candidate);
        if (!draftOnly) {
          this.deps.strategiesStore.set(parsed.id, parsed);
          if (activateCron && this.cronDelegate) {
            this.cronDelegate.startStrategyCron(parsed.id);
          }
        }

        return {
          tool: name,
          category,
          args,
          result: { strategy: parsed, agentAddress: summary.agentAddress, isDraft: draftOnly },
          summary: draftOnly
            ? `Draft strategy "${parsed.title}" ready for confirmation`
            : `Strategy "${parsed.title}" created (${parsed.cronStatus}) on Agent Wallet`,
          timestamp,
        };
      }

      case "manage_strategy_cronjob": {
        const action = args.action as string;
        if (action === "list") {
          const all = Array.from(this.deps.strategiesStore.values());
          const filtered = ownerInput
            ? all.filter((s) => s.walletAddress === this.resolveOwnerAddress(ownerInput))
            : all;
          const summaryList = filtered.map((s) => ({
            id: s.id,
            title: s.title,
            cronStatus: s.cronStatus || "paused",
            positionState: s.positionState || "idle",
            executionCount: s.executionCount || 0,
          }));
          return {
            tool: name,
            category,
            args,
            result: summaryList,
            summary: `${summaryList.length} strategy job(s) listed`,
            timestamp,
          };
        }

        const strategyId = args.strategyId as string;
        if (!strategyId || !this.cronDelegate) {
          throw new Error("Missing strategyId or cron runner unavailable");
        }

        if (action === "start") {
          const strat = this.cronDelegate.startStrategyCron(strategyId);
          return {
            tool: name,
            category,
            args,
            result: strat,
            summary: strat ? `Cronjob started for ${strat.title}` : `Strategy ${strategyId} not found`,
            timestamp,
          };
        }

        if (action === "pause") {
          const strat = this.cronDelegate.stopStrategyCron(strategyId);
          return {
            tool: name,
            category,
            args,
            result: strat,
            summary: strat ? `Cronjob paused for ${strat.title}` : `Strategy ${strategyId} not found`,
            timestamp,
          };
        }

        if (action === "run_now") {
          const tickRes = await this.cronDelegate.tickStrategy(strategyId);
          return {
            tool: name,
            category,
            args,
            result: tickRes,
            summary: `Evaluated cronjob ${strategyId}: ${tickRes.actionTaken || "no trigger"}`,
            timestamp,
          };
        }

        throw new Error(`Unsupported cronjob action: ${action}`);
      }

      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  evaluateTriggerValue(actual: number, operator: string, target: number): boolean {
    return this.compareCondition(actual, operator, target);
  }

  /**
   * Formats a concise, user-facing assistant message summarizing an executed MCP tool call.
   */
  formatExecutionReply(record: McpToolExecutionRecord): string {
    const r = record.result || {};

    if (record.tool === "execute_spot_trade") {
      const explorerLine = r.explorerUrl ? `\n- Explorer: ${r.explorerUrl}` : "";
      const splBalLine = r.splBalances
        ? `\n- Devnet SPL Balances: **${r.splBalances.usdc} USDC** | **${r.splBalances.dUSDC} dUSDC** | **${r.splBalances.dRAY} dRAY** | **${r.updatedBalance?.solBalance ?? 0} SOL**`
        : r.updatedBalance
          ? `\n- Agent Balance: **${r.updatedBalance.solBalance} SOL** | **$${r.updatedBalance.usdcBalance} USDC**`
          : "";
      const noteLine = r.note ? `\n- Note: ${r.note}` : "";
      const venueLabel =
        r.quoteSource === "raydium_mainnet"
          ? "Raydium Mainnet"
          : r.quoteSource === "raydium_devnet"
            ? "Raydium Devnet"
            : "Pacifica Oracle";
      const addrShort = r.agentAddress
        ? ` (\`${r.agentAddress.slice(0, 6)}...${r.agentAddress.slice(-4)}\`)`
        : "";
      const impactText =
        typeof r.priceImpactPct === "number" ? ` | Impact: **${r.priceImpactPct}%**` : "";
      const poolLine = r.poolId ? `\n- CLMM Pool: \`${r.poolId}\`` : "";
      return `Swap **${r.inputAmount} ${r.inputToken} -> ${r.outputAmount} ${r.outputToken}** executed via ${venueLabel}${addrShort}.\n- Mode: **${r.mode}** | Value: **$${r.amountUsd}** @ **$${r.fillPriceUsd}**${impactText}\n- Tx: \`${r.txSignature}\`${poolLine}${explorerLine}${noteLine}${splBalLine}`;
    }

    if (record.tool === "transfer_token") {
      const explorerLine = r.explorerUrl ? `\n- Explorer: ${r.explorerUrl}` : "";
      const splBalLine = r.splBalances
        ? `\n- Devnet SPL Balances: **${r.splBalances.usdc} USDC** | **${r.splBalances.dUSDC} dUSDC** | **${r.splBalances.dRAY} dRAY** | **${r.updatedBalance?.solBalance ?? 0} SOL**`
        : "";
      return `Transferred **${r.amount} ${r.asset}** to \`${r.destinationAddress}\`.\n- Tx: \`${r.txSignature}\`${explorerLine}${splBalLine}`;
    }

    if (record.tool === "buy_ai_credits") {
      const explorerLine = r.explorerUrl ? `\n- Explorer: ${r.explorerUrl}` : "";
      const totalCr = r.creditsBalance?.credits ?? r.credits;
      const assetLabel = r.paymentAsset && r.paymentAsset !== "SOL"
        ? `${r.amountToken ?? r.amountSol} ${r.paymentAsset}`
        : `${r.amountSol} SOL`;
      return `Top-up **+${r.credits} AI Credits** (${assetLabel}) succeeded.\n- Total AI Credits: **${totalCr} credits**\n- Tx: \`${r.txSignature}\`${explorerLine}`;
    }

    if (record.tool === "rebalance_portfolio") {
      const explorerLine = r.explorerUrl ? `\n- Explorer: ${r.explorerUrl}` : "";
      return `${record.summary}${explorerLine}`;
    }

    if (record.tool === "mint_testnet_usdp") {
      const explorerLine = r.explorerUrl ? `\n- Explorer: ${r.explorerUrl}` : "";
      const marginLine =
        r.accountInfo?.available_to_spend != null
          ? `\n- Available Pacifica Margin: **$${Number(r.accountInfo.available_to_spend).toFixed(2)} USDP** (Equity: **$${Number(r.accountInfo.account_equity || r.accountInfo.balance || 0).toFixed(2)}**)`
          : "";
      return `Minted & deposited **+${r.amount} Testnet USDP** into your Pacifica Testnet margin vault.\n- Note: This app runs on Solana Devnet / Pacifica Testnet, so perpetual margin is provisioned by minting Testnet USDP rather than swapping on a DEX.\n- Tx: \`${r.txSignature}\`${explorerLine}${marginLine}`;
    }

    if (record.tool === "execute_perp_order") {
      const r = record.result || {};
      const addrShort = r.agentAddress
        ? ` (\`${r.agentAddress.slice(0, 6)}...${r.agentAddress.slice(-4)}\`)`
        : "";
      const venueLabel = r.mode === "live" ? "Pacifica Testnet" : "Pacifica Paper";
      const depositLine = r.depositExplorerUrl
        ? `\n- Auto Deposit USDP: ${r.depositExplorerUrl}`
        : "";
      const marginLine =
        typeof r.availableToSpend === "number"
          ? `\n- Available Pacifica Margin: **$${r.availableToSpend.toFixed(2)} USDP** (Equity: **$${Number(r.accountEquity ?? r.availableToSpend).toFixed(2)}**)`
          : `\n- Remaining Agent Balance: **$${r.updatedBalance?.usdcBalance ?? 0} USDC**`;
      const netPosLine = r.postPacificaPosition
        ? `\n- Net Pacifica Position: **${String(r.postPacificaPosition.side).toUpperCase()} ${r.postPacificaPosition.sizeAsset} ${r.symbol}** @ **$${r.postPacificaPosition.entryPrice}**`
        : "";
      return `Perp **${String(r.side || "long").toUpperCase()} ${r.sizeAsset ?? ""} ${r.symbol}** executed via ${venueLabel}${addrShort}.\n- Mode: **${r.mode}** | Collateral: **$${r.amountUsd} USDP** (${r.leverage}x) @ **$${r.fillPriceUsd}**\n- Order ID: \`${r.orderId}\`${depositLine}${marginLine}${netPosLine}`;
    }

    return record.summary;
  }
}
