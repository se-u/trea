#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../.env") });

import { PacificaClient } from "./services/pacifica-client.js";
import { RaydiumClient } from "./services/raydium-client.js";
import { StrategyLLMParser } from "./services/llm-parser.js";
import { PaperTradingEngine } from "./services/paper-engine.js";
import { PermitService } from "./services/permit-service.js";
import { FaucetService } from "./services/faucet.js";
import { AgentWalletService } from "./services/agent-wallet.js";
import { WalletTransferService } from "./services/wallet-transfer.js";
import { McpToolService } from "./services/mcp-tools.js";
import { StrategyRunner } from "./services/strategy-runner.js";
import { PersistentStrategyStore, getSharedDatabase } from "./services/sqlite-db.js";

const db = getSharedDatabase();
const parser = new StrategyLLMParser();
const paperEngine = new PaperTradingEngine(undefined, db);
const faucetService = new FaucetService(undefined, db);
const permitService = new PermitService(undefined, db);
const pacificaClient = new PacificaClient();
const walletTransfer = new WalletTransferService();
const raydiumClient = new RaydiumClient(undefined, pacificaClient);
const agentWalletService = new AgentWalletService(db);
const strategiesStore = new PersistentStrategyStore(db);

const mcpTools = new McpToolService({
  agentWalletService,
  pacificaClient,
  raydiumClient,
  paperEngine,
  faucetService,
  permitService,
  walletTransfer,
  strategiesStore,
  db,
});

const strategyRunner = new StrategyRunner({
  strategiesStore,
  mcpTools,
  paperEngine,
  permitService,
  db,
});

const SHARED_TOOLS: Tool[] = mcpTools.getToolDefinitions().map((def) => ({
  name: def.name,
  description: def.description,
  inputSchema: def.parameters as unknown as Tool["inputSchema"],
}));

const EXTRA_TOOLS: Tool[] = [
  {
    name: "parse_trading_strategy",
    description:
      "Translate a natural language trading thesis (English or Indonesian) into a deterministic, Zod-validated trading strategy schema.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Natural language trading instruction" },
        walletAddress: { type: "string", description: "User main Solana wallet public key" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "chat_treasol_copilot",
    description:
      "Have a conversation with Treasol AI Copilot using MCP read/transaction tools via the user's embedded Agent Wallet.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "User message to Treasol" },
        walletAddress: { type: "string", description: "User main wallet address" },
      },
      required: ["message"],
    },
  },
];

const server = new Server(
  {
    name: "treasol-solana-trading-mcp",
    version: "0.2.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: [...SHARED_TOOLS, ...EXTRA_TOOLS] };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    if (name === "parse_trading_strategy") {
      const prompt = args.prompt as string;
      const walletAddress = (args.walletAddress as string) || "DemoOwner111111111111111111111111111111111";
      const result = await parser.parsePrompt(prompt, walletAddress);
      if (result.success && result.strategy) {
        strategiesStore.set(result.strategy.id, result.strategy);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }

    if (name === "chat_treasol_copilot") {
      const message = args.message as string;
      const walletAddress = (args.walletAddress as string) || "DemoOwner111111111111111111111111111111111";
      const result = await parser.chat(message, [], walletAddress, mcpTools);
      if (result.hasStrategy && result.strategy) {
        strategiesStore.set(result.strategy.id, result.strategy);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }

    const record = await mcpTools.executeTool(name, args as Record<string, any>);
    return {
      content: [{ type: "text", text: JSON.stringify(record, null, 2) }],
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ error: err.message || "Internal tool execution error" }),
        },
      ],
      isError: true,
    };
  }
});

async function main() {
  strategyRunner.start(15000);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Treasol Solana Trading MCP Server running on stdio.");
}

main().catch((error) => {
  console.error("Fatal error starting Treasol MCP server:", error);
  process.exit(1);
});
