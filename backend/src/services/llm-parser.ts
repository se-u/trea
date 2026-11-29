import { Strategy, StrategySchema } from "../schemas/strategy.js";
import crypto from "crypto";
import { PublicKey } from "@solana/web3.js";
import type { McpToolExecutionRecord, McpToolService } from "./mcp-tools.js";
import { AI_CREDIT_PACKAGES, LAMPORTS_PER_CREDIT, SOL_PER_CREDIT, type CreditPackage } from "./credit-service.js";

export interface ParseResult {
  success: boolean;
  strategy?: Strategy;
  error?: string;
  previewSummary: string;
}

export interface PendingTradeAction {
  id: string;
  tool:
    | "execute_spot_trade"
    | "execute_perp_order"
    | "transfer_token"
    | "buy_ai_credits"
    | "mint_testnet_usdp"
    | "rebalance_portfolio";
  args: Record<string, any>;
  summary: string;
  inputToken: string;
  outputToken: string;
  amountLabel: string;
  slippageBps: number;
}

export interface ChatResult {
  reply: string;
  hasStrategy: boolean;
  strategy?: Strategy;
  toolCalls?: McpToolExecutionRecord[];
  pendingActions?: PendingTradeAction[];
  executionMode?: "ask" | "auto";
}

const CEREBRAS_MODELS = ["gpt-oss-120b", "qwen-3.8-27b"] as const;

export class StrategyLLMParser {
  private apiKey: string;
  private cerebrasApiKey: string;

  constructor(apiKey?: string, cerebrasApiKey?: string) {
    this.apiKey = apiKey ?? process.env.GEMINI_API_KEY ?? "";
    // Preserve explicit mock-key isolation in unit tests when apiKey is overridden manually
    this.cerebrasApiKey =
      cerebrasApiKey ?? (apiKey !== undefined ? "" : process.env.CEREBRAS_API_KEY ?? "");
  }

  private stripThinkingTags(text: string): string {
    return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  }

  private buildPendingAction(
    tool:
      | "execute_spot_trade"
      | "execute_perp_order"
      | "transfer_token"
      | "buy_ai_credits"
      | "mint_testnet_usdp"
      | "rebalance_portfolio",
    args: Record<string, any>,
    walletAddress: string,
    mcpTools?: McpToolService
  ): PendingTradeAction {
    const cleanArgs: Record<string, any> = { ...args, ownerAddress: args.ownerAddress || walletAddress };
    if (tool === "rebalance_portfolio") {
      const weights = (cleanArgs.targetWeights && typeof cleanArgs.targetWeights === "object"
        ? cleanArgs.targetWeights
        : { SOL: 60, dUSDC: 40 }) as Record<string, number>;
      const weightSummary = Object.entries(weights)
        .map(([k, v]) => `${v}% ${k}`)
        .join(" / ");
      const slippageBps = Math.min(Math.max(Number(cleanArgs.slippageBps) || 50, 5), 500);
      return {
        id: `act-${crypto.randomUUID().slice(0, 8)}`,
        tool,
        args: cleanArgs,
        summary: `REBALANCE ${weightSummary}`,
        inputToken: Object.keys(weights)[0] || "SOL",
        outputToken: Object.keys(weights)[1] || "dUSDC",
        amountLabel: weightSummary,
        slippageBps,
      };
    }
    if (tool === "buy_ai_credits") {
      const requestedId = typeof cleanArgs.packageId === "string" ? cleanArgs.packageId.toLowerCase() : "";
      const requestedCredits =
        typeof cleanArgs.credits === "number" && Number.isFinite(cleanArgs.credits) && cleanArgs.credits > 0
          ? Math.max(10, Math.round(cleanArgs.credits))
          : undefined;
      const requestedSol = typeof cleanArgs.amountSol === "number" ? cleanArgs.amountSol : undefined;
      const preset =
        (requestedCredits ? AI_CREDIT_PACKAGES.find((p) => p.credits === requestedCredits) : undefined) ||
        AI_CREDIT_PACKAGES.find((p) => p.id === requestedId);

      const pkg: CreditPackage = preset
        ? preset
        : requestedCredits
          ? {
              id: `custom-${requestedCredits}`,
              name: `+${requestedCredits}`,
              credits: requestedCredits,
              priceSol: Number((requestedCredits * SOL_PER_CREDIT).toFixed(6)),
            }
          : requestedSol && requestedSol > 0
            ? (() => {
                const cr = Math.max(10, Math.floor((requestedSol * 1_000_000_000) / LAMPORTS_PER_CREDIT));
                return {
                  id: `custom-${cr}`,
                  name: `+${cr}`,
                  credits: cr,
                  priceSol: Number((cr * SOL_PER_CREDIT).toFixed(6)),
                };
              })()
            : AI_CREDIT_PACKAGES[0];

      const paymentSource =
        cleanArgs.paymentSource === "main_wallet" ? "main_wallet" : "agent_wallet";
      const paymentAsset =
        cleanArgs.paymentAsset === "USDC" || cleanArgs.paymentAsset === "dUSDC"
          ? cleanArgs.paymentAsset
          : "SOL";
      cleanArgs.packageId = pkg.id;
      cleanArgs.credits = pkg.credits;
      cleanArgs.amountSol = pkg.priceSol;
      cleanArgs.paymentSource = paymentSource;
      cleanArgs.paymentAsset = paymentAsset;

      const priceUsd = Number((pkg.credits * 0.02).toFixed(2));
      const costText = paymentAsset === "SOL" ? `${pkg.priceSol} SOL` : `${priceUsd} ${paymentAsset}`;
      const sourceLabel = paymentSource === "main_wallet" ? "Main Wallet / Pollar" : "Agent Wallet";
      return {
        id: `act-${crypto.randomUUID().slice(0, 8)}`,
        tool,
        args: cleanArgs,
        summary: `TOP UP +${pkg.credits} AI Credits (${costText} · ${sourceLabel})`,
        inputToken: paymentAsset,
        outputToken: `${pkg.credits} CR`,
        amountLabel: `${costText} -> ${pkg.credits} Credits`,
        slippageBps: 0,
      };
    }

    if (tool === "mint_testnet_usdp") {
      const amountUsdp = Math.min(5000, Math.max(1, Number(cleanArgs.amountUsdp) || 500));
      cleanArgs.amountUsdp = amountUsdp;
      return {
        id: `act-${crypto.randomUUID().slice(0, 8)}`,
        tool,
        args: cleanArgs,
        summary: `MINT +${amountUsdp} USDP (Pacifica Testnet Margin)`,
        inputToken: "SOL",
        outputToken: "USDP",
        amountLabel: `${amountUsdp} USDP`,
        slippageBps: 0,
      };
    }

    if (tool === "transfer_token") {
      const asset = String(cleanArgs.asset || "SOL");
      const rawDest = String(cleanArgs.destinationAddress || "").trim();
      const aliasResolved = mcpTools?.resolveTransferDestination(walletAddress, rawDest);
      const isMainAlias =
        aliasResolved?.kind === "main" ||
        /^(main_wallet|main|my_wallet|my wallet|wallet utama|owner)$/i.test(rawDest) ||
        (Boolean(walletAddress) && rawDest === walletAddress);
      const resolvedDest =
        aliasResolved?.address || (isMainAlias && walletAddress ? walletAddress : rawDest);
      if (resolvedDest) {
        cleanArgs.destinationAddress = resolvedDest;
      }
      const shortDest =
        resolvedDest.length > 10 ? `${resolvedDest.slice(0, 4)}...${resolvedDest.slice(-4)}` : resolvedDest || "External";
      const destLabel =
        aliasResolved?.kind === "agent_wallet" && aliasResolved.label
          ? `${aliasResolved.label} (${shortDest})`
          : isMainAlias
            ? `Main Wallet (${shortDest})`
            : shortDest;
      const amountLabel = cleanArgs.sendAll
        ? `ALL ${asset}`
        : `${Number(cleanArgs.amountToken) || 0} ${asset}`;
      return {
        id: `act-${crypto.randomUUID().slice(0, 8)}`,
        tool,
        args: cleanArgs,
        summary: `TRANSFER ${amountLabel} -> ${destLabel}`,
        inputToken: asset,
        outputToken: destLabel,
        amountLabel,
        slippageBps: 0,
      };
    }

    const inputToken = String(
      cleanArgs.inputToken || (cleanArgs.side === "sell" ? cleanArgs.asset || "SOL" : "USDC")
    );
    const outputToken = String(
      cleanArgs.outputToken || (cleanArgs.side === "sell" ? "USDC" : cleanArgs.asset || "SOL")
    );
    if (
      (tool === "execute_spot_trade" || tool === "execute_perp_order") &&
      cleanArgs.executeLive === undefined
    ) {
      cleanArgs.executeLive = !Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    }
    const amountLabel = cleanArgs.swapAll
      ? `ALL ${inputToken}`
      : cleanArgs.amountToken
        ? `${cleanArgs.amountToken} ${inputToken}`
        : `$${Number(cleanArgs.amountUsd) || 50}`;
    const summary =
      tool === "execute_perp_order"
        ? `PERP ${String(cleanArgs.side || "long").toUpperCase()} $${Number(cleanArgs.amountUsd) || 50} USDP ${cleanArgs.asset || "SOL"} (${cleanArgs.leverage || 2}x)`
        : `SWAP ${amountLabel} -> ${outputToken}`;
    return {
      id: `act-${crypto.randomUUID().slice(0, 8)}`,
      tool,
      args: cleanArgs,
      summary,
      inputToken,
      outputToken,
      amountLabel,
      slippageBps: Math.min(Math.max(Number(cleanArgs.slippageBps) || 50, 5), 500),
    };
  }

  private isCerebrasModel(model?: string): boolean {
    if (!model) return false;
    return /^(gpt-oss-|qwen-)/i.test(model) || CEREBRAS_MODELS.includes(model as any);
  }

  /**
   * OpenAI-compatible caller for Cerebras (ultra-fast free tier with reasoning + tool calls).
   */
  private async requestCerebrasRaw(
    payload: {
      messages: Array<Record<string, any>>;
      tools?: any[];
      tool_choice?: string;
      response_format?: { type: string };
      temperature?: number;
      max_tokens?: number;
    },
    preferredModel?: string
  ): Promise<{ model: string; message: any } | null> {
    if (!this.cerebrasApiKey) return null;
    const isTest = Boolean(process.env.VITEST);
    const timeoutMs = isTest ? 4000 : 12000;
    const candidateModels =
      preferredModel && this.isCerebrasModel(preferredModel)
        ? [preferredModel, ...CEREBRAS_MODELS.filter((m) => m !== preferredModel)]
        : [...CEREBRAS_MODELS];

    for (const model of candidateModels) {
      try {
        const res = await fetch("https://api.cerebras.ai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.cerebrasApiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: payload.messages,
            ...(payload.tools ? { tools: payload.tools, tool_choice: payload.tool_choice || "auto" } : {}),
            ...(payload.response_format ? { response_format: payload.response_format } : {}),
            temperature: payload.temperature ?? 0.15,
            max_tokens: payload.max_tokens ?? 1200,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok) {
          const data = await res.json();
          const message = data?.choices?.[0]?.message;
          if (message) {
            return { model, message };
          }
        } else {
          const errBody = await res.text().catch(() => "");
          console.warn(`[Cerebras API ${model} Status ${res.status}]:`, errBody.slice(0, 150));
        }
      } catch (err: any) {
        console.warn(`[Cerebras API ${model} Network Err]:`, err.message);
      }
    }
    return null;
  }

  /**
   * Robust multi-model Gemini caller with automated fallback.
   * Prioritizes active working models first so free-tier requests avoid hanging on dead previews.
   */
  private async requestGeminiRaw(payload: any, preferredModel?: string): Promise<any> {
    if (!this.apiKey) return null;
    const isTest = Boolean(process.env.VITEST);
    const timeoutMs = isTest ? 3500 : 9000;
    const baseModels = isTest
      ? ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-flash-lite-latest"]
      : [
          "gemini-3-flash-preview",
          "gemini-2.5-flash",
          "gemini-2.5-flash-lite",
          "gemini-flash-lite-latest",
          "gemini-3.1-flash-lite-preview",
        ];
    const candidateModels =
      preferredModel && /^gemini-/i.test(preferredModel)
        ? [preferredModel, ...baseModels.filter((m) => m !== preferredModel)]
        : baseModels;

    for (const model of candidateModels) {
      try {
        const supportsThinking =
          !isTest && /^(gemini-3|gemini-2\.5|gemini-flash)/i.test(model);
        const requestBody =
          supportsThinking && !payload?.generationConfig?.thinkingConfig
            ? {
                ...payload,
                generationConfig: {
                  ...(payload?.generationConfig || {}),
                  thinkingConfig: { thinkingBudget: 512 },
                },
              }
            : payload;

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${this.apiKey}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok) {
          const data = await res.json();
          if (data?.candidates?.[0]?.content) {
            return data;
          }
        } else {
          const errBody = await res.text().catch(() => "");
          console.warn(`[Gemini API ${model} Quota/Status ${res.status}]:`, errBody.slice(0, 150));
        }
      } catch (err: any) {
        console.warn(`[Gemini API ${model} Network Err]:`, err.message);
      }
    }
    return null;
  }

  private async requestGemini(payload: any): Promise<any> {
    const data = await this.requestGeminiRaw(payload);
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return null;
    try {
      return JSON.parse(this.stripThinkingTags(text));
    } catch {
      return null;
    }
  }

  /**
   * Real LLM Parsing (Cerebras Thinker primary when configured, Gemini multi-model fallback).
   */
  async parseWithGemini(prompt: string, walletAddress: string): Promise<Strategy | null> {
    if (!this.apiKey && !this.cerebrasApiKey) return null;

    try {
      const systemInstruction = `You are Treasol AI Trading Parser on Solana.
Translate the user's trading thesis (English or Indonesian) into a deterministic JSON trading strategy.
Rules:
- targetAsset: Usually "SOL", "BTC", or "dRAY".
- inputToken / outputToken: e.g. "USDC", "dUSDC", "SOL", "dRAY", "BTC".
- triggerType: "funding_rate", "price_threshold", or "schedule".
- For recurring/DCA/time-interval prompts ("tiap 2 menit", "every 5 min", "dalam 2x gap 2 menit", "sekali saja"), use triggerType="schedule", operator=">=", triggerValue=intervalSeconds (e.g. 2 min = 120), intervalSeconds=number, and maxExecutions=count when specified ("2x" -> 2, "sekali" -> 1).
- operator: "<=", ">=", "==", "<", ">". For negative funding arbitrage (e.g. <= -0.05%), use operator "<=" and negative value (e.g. -0.05).
- actionType: "spot_swap", "perp_long", or "perp_short". Default to "spot_swap" for buy/beli/swap/transfer unless perpetual long/short is requested.
- amount: The numeric USDC/USD spend amount (default 50 if unspecified).
- leverage: integer (1 for spot_swap, 2 for perps, max 2).
- venue: "pacifica" for perpetuals, "raydium" for spot_swap.
- maxSlippageBps: integer in basis points (default 50 for 0.5%).
- maxDailyBudgetUsd: number (default 500).

Examples:
- "swap BTC dalam 2x tiap dengan gap 2 menit" -> {"title":"DCA Swap BTC (2x)","description":"Swap USDC to BTC 2x every 120s","targetAsset":"BTC","inputToken":"USDC","outputToken":"BTC","triggerType":"schedule","operator":">=","triggerValue":120,"intervalSeconds":120,"maxExecutions":2,"actionType":"spot_swap","amount":50,"leverage":1,"venue":"raydium","maxSlippageBps":50,"maxDailyBudgetUsd":500}
- "perp short SOL 2x when funding rate > 0.08%" -> {"title":"Perp Short SOL Funding Arb","description":"Short SOL 2x when funding rate >= 0.08%","targetAsset":"SOL","inputToken":"USDC","outputToken":"SOL","triggerType":"funding_rate","operator":">=","triggerValue":0.08,"actionType":"perp_short","amount":50,"leverage":2,"venue":"pacifica","maxSlippageBps":50,"maxDailyBudgetUsd":500}

Output strictly valid JSON only.`;

      let parsed: any = null;
      if (this.cerebrasApiKey) {
        const cb = await this.requestCerebrasRaw({
          messages: [
            { role: "system", content: systemInstruction },
            { role: "user", content: prompt },
          ],
          response_format: { type: "json_object" },
          temperature: 0.1,
          max_tokens: 700,
        });
        const content = cb?.message?.content ? this.stripThinkingTags(cb.message.content) : "";
        if (content) {
          try {
            parsed = JSON.parse(content);
          } catch {}
        }
      }

      if (!parsed && this.apiKey) {
        parsed = await this.requestGemini({
          contents: [{ parts: [{ text: prompt }] }],
          systemInstruction: { parts: [{ text: systemInstruction }] },
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.1,
            thinkingConfig: { thinkingBudget: 0 },
          },
        });
      }

      if (!parsed) return null;

      const actionType = parsed.actionType || "spot_swap";
      const triggerType = parsed.triggerType || "price_threshold";
      const intervalSeconds = Number(parsed.intervalSeconds) || (triggerType === "schedule" ? Number(parsed.triggerValue) || 60 : 3600);
      const maxExecutions = parsed.maxExecutions ? Math.max(1, Number(parsed.maxExecutions)) : undefined;
      const targetAsset = String(parsed.targetAsset || "SOL").toUpperCase() || "SOL";
      const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
      const candidate: Strategy = {
        id: crypto.randomUUID(),
        title: parsed.title || `Automated ${targetAsset} Strategy`,
        description: parsed.description || prompt,
        walletAddress,
        isLive: !isTestEnv,
        triggers: [
          {
            type: triggerType,
            targetAsset,
            operator: parsed.operator || (triggerType === "schedule" ? ">=" : "<="),
            value: Number(parsed.triggerValue) || (triggerType === "schedule" ? intervalSeconds : 180),
            intervalHours: Number((intervalSeconds / 3600).toFixed(4)),
          },
        ],
        actions: [
          {
            type: actionType,
            inputToken: parsed.inputToken || "USDC",
            outputToken: parsed.outputToken || targetAsset,
            amount: Number(parsed.amount) || 50,
            maxSlippageBps: Math.min(Number(parsed.maxSlippageBps) || 50, 500),
            leverage: actionType.startsWith("perp") ? Math.min(Number(parsed.leverage) || 2, 2) : 1,
            venue: parsed.venue === "pacifica" ? "pacifica" : actionType.startsWith("perp") ? "pacifica" : "raydium",
          },
        ],
        ...(triggerType === "schedule" ? { intervalSeconds } : {}),
        ...(maxExecutions ? { maxExecutions } : {}),
        riskLimits: {
          maxDailyBudgetUsd: Number(parsed.maxDailyBudgetUsd) || 500,
          stopLossPercent: 5,
          takeProfitPercent: 10,
          reduceOnly: true,
        },
        createdAt: new Date().toISOString(),
      };

      const val = StrategySchema.safeParse(candidate);
      return val.success ? val.data : null;
    } catch {
      return null;
    }
  }

  /**
   * Parses natural language trading description into Schema-validated Strategy.
   */
  async parsePrompt(prompt: string, walletAddress: string): Promise<ParseResult> {
    const geminiStrategy = await this.parseWithGemini(prompt, walletAddress);
    if (geminiStrategy) {
      const trigger = geminiStrategy.triggers[0];
      const action = geminiStrategy.actions[0];
      const previewSummary = `[Gemini AI] If ${trigger.targetAsset} ${trigger.type.replace("_", " ")} ${trigger.operator} ${trigger.value}, execute ${action.type.replace("_", " ")} of ${action.amount} USDC on ${action.venue} with max ${(action.maxSlippageBps / 100).toFixed(2)}% slippage.`;
      return {
        success: true,
        strategy: geminiStrategy,
        previewSummary,
      };
    }

    const lower = prompt.toLowerCase();
    let triggerType: "funding_rate" | "price_threshold" | "schedule" = "price_threshold";
    let operator: "<=" | ">=" | "==" | "<" | ">" = "<=";
    let triggerValue = 180;
    const targetAsset = lower.includes("btc") ? "BTC" : "SOL";
    let actionType: "spot_swap" | "perp_long" | "perp_short" = "spot_swap";
    let amount = 50;

    const matchAmount =
      lower.match(/(?:buy|beli|long|short|sell|jual|with|for)\s+(\d+(?:\.\d+)?)\s*(?:usdc|sol|btc|\$)?/i) ||
      lower.match(/(\d+(?:\.\d+)?)\s*(?:usdc|sol|btc)/i);
    if (matchAmount) {
      amount = parseFloat(matchAmount[1]);
    }

    if (lower.includes("funding") || lower.includes("rate")) {
      triggerType = "funding_rate";
      const matchFunding = lower.match(/(?:funding|rate)[^-\d]*(-?\d+(?:\.\d+)?)\s*%?/i);
      triggerValue = matchFunding ? parseFloat(matchFunding[1]) : -0.05;
      operator = lower.includes(">") ? ">=" : "<=";
    } else if (lower.includes("price") || lower.includes("harga") || lower.includes("$") || lower.includes("di bawah")) {
      triggerType = "price_threshold";
      const matchPrice = lower.match(/(?:\$|harga|price|bawah|under|above|over|di bawah)\s*\$?(\d+(?:\.\d+)?)/i);
      triggerValue = matchPrice ? parseFloat(matchPrice[1]) : 180;
      operator = lower.includes("di bawah") || lower.includes("under") || lower.includes("<") ? "<=" : ">=";
    }

    if (lower.includes("short") || (lower.includes("perp") && lower.includes("jual"))) {
      actionType = "perp_short";
    } else if (lower.includes("long") || lower.includes("perp")) {
      actionType = "perp_long";
    } else {
      actionType = "spot_swap";
    }

    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    const candidateStrategy: Strategy = {
      id: crypto.randomUUID(),
      title: `Automated ${targetAsset} ${actionType.replace("_", " ").toUpperCase()}`,
      description: prompt,
      walletAddress,
      isLive: !isTestEnv,
      triggers: [
        {
          type: triggerType,
          targetAsset,
          operator,
          value: triggerValue,
          intervalHours: 1,
        },
      ],
      actions: [
        {
          type: actionType,
          inputToken: "USDC",
          outputToken: targetAsset,
          amount,
          maxSlippageBps: 50,
          leverage: actionType.startsWith("perp") ? 2 : 1,
          venue: actionType.startsWith("perp") ? "pacifica" : "raydium",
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

    const validation = StrategySchema.safeParse(candidateStrategy);
    if (!validation.success) {
      return {
        success: false,
        error: validation.error.message,
        previewSummary: "Failed to parse strategy",
      };
    }

    const previewSummary = `If ${targetAsset} ${triggerType.replace("_", " ")} ${operator} ${triggerValue}, execute ${actionType} of ${amount} USDC with max 0.5% slippage.`;

    return {
      success: true,
      strategy: validation.data,
      previewSummary,
    };
  }

  private buildGeminiContents(
    message: string,
    history: Array<{ role: "user" | "model"; text: string }>
  ) {
    const rawHistory = history
      .map((h: any) => {
        const rawRole = (h.role || "").toLowerCase();
        const role =
          rawRole === "model" || rawRole === "assistant" || rawRole === "treasol" ? "model" : "user";
        const text = (h.text || h.content || "").trim();
        return { role, text };
      })
      .filter((h: any) => h.text.length > 0);

    rawHistory.push({ role: "user", text: message.trim() });
    const sliced = rawHistory.slice(-8);
    while (sliced.length > 0 && sliced[0].role !== "user") {
      sliced.shift();
    }

    const contents: Array<{ role: "user" | "model" | "function"; parts: any[] }> = [];
    for (const item of sliced) {
      if (contents.length > 0 && contents[contents.length - 1].role === item.role) {
        contents[contents.length - 1].parts[0].text += `\n${item.text}`;
      } else {
        contents.push({
          role: item.role as "user" | "model",
          parts: [{ text: item.text }],
        });
      }
    }
    return contents;
  }

  private extractExplicitSolanaAddress(text: string): string | null {
    const candidates = text.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g) || [];
    for (const candidate of candidates) {
      try {
        const pk = new PublicKey(candidate);
        if (pk.toBase58() === candidate) {
          return candidate;
        }
      } catch {
        // Not a valid Solana base58 public key
      }
    }
    return null;
  }

  private findMentionedAgentWallet(
    text: string,
    ownerAddress: string,
    mcpTools: McpToolService
  ): { agentAddress: string; label: string; shortTag: string; matchedPhrase: string } | null {
    const wallets = mcpTools.listAgentWallets(ownerAddress);
    if (wallets.length === 0) return null;

    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const candidates: Array<{
      wallet: (typeof wallets)[number];
      pattern: RegExp;
    }> = [];

    for (const w of wallets) {
      const labelTrimmed = w.label.trim();
      if (labelTrimmed) {
        candidates.push({
          wallet: w,
          pattern: new RegExp(`\\b${escapeRegex(labelTrimmed).replace(/\s+/g, "\\s*")}\\b`, "i"),
        });
      }
      if (w.shortTag.trim()) {
        candidates.push({
          wallet: w,
          pattern: new RegExp(`\\b${escapeRegex(w.shortTag.trim())}\\b`, "i"),
        });
      }
    }

    // Prefer longer exact labels before short tags (e.g. "Wallet 2" before "W2")
    candidates.sort((a, b) => b.wallet.label.length - a.wallet.label.length);
    for (const c of candidates) {
      const m = text.match(c.pattern);
      if (m) {
        return {
          agentAddress: c.wallet.agentAddress,
          label: c.wallet.label,
          shortTag: c.wallet.shortTag,
          matchedPhrase: m[0],
        };
      }
    }

    const indexMatch = text.match(/(?:ke|to|into|toward)\s+((?:wallet|akun|dompet|account)\s*#?(\d+))\b/i);
    if (indexMatch) {
      const num = parseInt(indexMatch[2], 10);
      const target =
        wallets.find((w) => w.shortTag.toLowerCase() === `w${num}`) ||
        (num >= 1 && num <= wallets.length ? wallets[num - 1] : undefined);
      if (target) {
        return {
          agentAddress: target.agentAddress,
          label: target.label,
          shortTag: target.shortTag,
          matchedPhrase: indexMatch[1],
        };
      }
    }

    return null;
  }

  /**
   * Deterministic MCP intent router used when Gemini API key is absent or rate-limited.
   * Ensures read, buy/long/sell execution, and conditional strategy cronjob tools always function.
   */
  private async handleDeterministicMcpChat(
    message: string,
    walletAddress: string,
    mcpTools?: McpToolService,
    executionMode: "ask" | "auto" = "auto"
  ): Promise<ChatResult> {
    if (!mcpTools) {
      return {
        reply: `Hello! I'm Treasol, your AI trading copilot on Solana. You can ask for live prices and funding rates, execute spot swaps or perps directly in chat, or create automated cronjob strategies.`,
        hasStrategy: false,
      };
    }

    const lower = message.toLowerCase();
    const isConditional =
      lower.includes("ketika") ||
      lower.includes("kalau") ||
      lower.includes("jika") ||
      lower.includes("saat") ||
      lower.includes("when") ||
      lower.includes("whenever") ||
      lower.includes("cron") ||
      lower.includes("otomatis") ||
      lower.includes("strategi") ||
      lower.includes("strategy") ||
      lower.includes("dca") ||
      /\b(tiap|setiap|every|gap|interval|selang|menit|mnites?|mnits?|minutes?|mins?|detik|seconds?|secs?|jam|hours?|hrs?|hanya sekali|sekali saja|once|max\s*\d+)\b/i.test(lower) ||
      /\b(?:dalam|sebanyak)\s+\d+\s*x\b|\b\d+\s*(?:kali|times?|runs?)\b/i.test(lower);

    // 1. Conditional or scheduled strategy stays a single multi-trigger strategy
    if (isConditional) {
      const hasTradeVerb =
        /\b(buy|beli|long|short|sell|jual|close|tutup|swap|tukar|convert|transfer|trasnfer|tranfer|trf|kirim|send|withdraw|tarik|wd|ubah|rebalance)\b/i.test(lower);
      if (hasTradeVerb || lower.includes("funding") || lower.includes("harga") || lower.includes("price")) {
        return this.executeDeterministicClause(message, walletAddress, mcpTools, true);
      }
    }

    // 2. Multi-call support: split prompt on connectors ("dan", "lalu", "terus", "then", ";")
    // when distinct actions/queries exist, otherwise run as one clause.
    const rawClauses = message
      .split(/\s*(?:\b(?:lalu|terus|kemudian|and then|then|dan)\b|[;\n]+)\s*/i)
      .map((c) => c.trim())
      .filter(Boolean);

    if (rawClauses.length > 1) {
      const allToolCalls: McpToolExecutionRecord[] = [];
      const allReplies: string[] = [];
      let ranMarketTelemetry = false;
      let ranWalletInfo = false;
      let lastAsset = lower.includes("btc") ? "BTC" : "SOL";

      for (const clause of rawClauses) {
        const clauseLower = clause.toLowerCase();
        if (clauseLower.includes("btc")) lastAsset = "BTC";
        else if (clauseLower.includes("sol")) lastAsset = "SOL";

        const isTrade = /\b(buy|beli|long|short|sell|jual|close|tutup|swap|tukar|convert|transfer|kirim|send|withdraw|tarik|wd|ubah)\b/i.test(clauseLower);
        const isWallet = /\b(wallet|saldo|balance|posisi|position)\b/i.test(clauseLower);
        const isMarket = /\b(harga|price|funding|market|cek|sol|btc)\b/i.test(clauseLower);

        if (!isTrade && !isWallet && !isMarket) continue;

        if (!isTrade && isWallet) {
          if (ranWalletInfo && !allToolCalls.some((t) => t.category === "tx")) continue;
          ranWalletInfo = true;
        } else if (!isTrade && !isWallet && isMarket) {
          if (ranMarketTelemetry) continue;
          ranMarketTelemetry = true;
        }

        const effectiveClause =
          !clauseLower.includes("sol") && !clauseLower.includes("btc") && !isWallet
            ? `${clause} ${lastAsset}`
            : clause;

        const res = await this.executeDeterministicClause(effectiveClause, walletAddress, mcpTools, false, executionMode);
        if (res.toolCalls && res.toolCalls.length > 0) {
          allToolCalls.push(...res.toolCalls);
        }
        if (res.pendingActions && res.pendingActions.length > 0) {
          return {
            reply: [...allReplies, res.reply].filter(Boolean).join("\n\n"),
            hasStrategy: false,
            toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
            pendingActions: res.pendingActions,
            executionMode,
          };
        }
        if (res.reply) {
          allReplies.push(res.reply);
        }
      }

      if (allToolCalls.length > 0) {
        return {
          reply: allReplies.join("\n\n"),
          hasStrategy: false,
          toolCalls: allToolCalls,
          executionMode,
        };
      }
    }

    return this.executeDeterministicClause(message, walletAddress, mcpTools, isConditional, executionMode);
  }

  private async executeDeterministicClause(
    message: string,
    walletAddress: string,
    mcpTools: McpToolService,
    isConditional: boolean,
    executionMode: "ask" | "auto" = "auto"
  ): Promise<ChatResult> {
    const lower = message.toLowerCase();
    const asset = lower.includes("dray") ? "dRAY" : lower.includes("btc") ? "BTC" : "SOL";
    const symbolFilter = lower.includes("btc") && !lower.includes("sol") ? "BTC" : lower.includes("sol") && !lower.includes("btc") ? "SOL" : "ALL";
    const toolCalls: McpToolExecutionRecord[] = [];

    const hasTradeVerb =
      /\b(buy|beli|long|short|sell|jual|close|tutup|swap|tukar|convert|transfer|trasnfer|tranfer|trf|kirim|send|withdraw|tarik|wd|ubah|rebalance|mint|minting|faucet)\b/i.test(lower);

    const isRebalance = /\brebalance\b/i.test(lower);
    if (isRebalance) {
      const weightMatches = Array.from(
        message.matchAll(/(\d+(?:\.\d+)?)\s*%\s*(sol|dusdc|usdc|dray)\b/gi)
      );
      const targetWeights: Record<string, number> = {};
      for (const m of weightMatches) {
        const pct = parseFloat(m[1]);
        const rawTok = m[2].toLowerCase();
        const key = rawTok === "dusdc" ? "dUSDC" : rawTok === "dray" ? "dRAY" : rawTok.toUpperCase();
        if (pct >= 0) targetWeights[key] = pct;
      }
      if (Object.keys(targetWeights).length === 0) {
        targetWeights.SOL = 60;
        targetWeights.dUSDC = 40;
      }
      if (isConditional) {
        const strat: Strategy = {
          id: crypto.randomUUID(),
          title: `Rebalance ${Object.entries(targetWeights).map(([k, v]) => `${v}% ${k}`).join("/")}`,
          description: message,
          walletAddress,
          isLive: !Boolean(process.env.VITEST || process.env.NODE_ENV === "test"),
          triggers: [
            {
              type: "schedule",
              targetAsset: Object.keys(targetWeights)[0] || "SOL",
              operator: ">=",
              value: 3600,
              intervalHours: 1,
            },
          ],
          actions: [
            {
              type: "rebalance",
              inputToken: Object.keys(targetWeights)[1] || "dUSDC",
              outputToken: Object.keys(targetWeights)[0] || "SOL",
              amount: 0,
              maxSlippageBps: 50,
              leverage: 1,
              venue: "raydium",
              targetWeights,
              driftThresholdPct: 5,
            },
          ],
          cronStatus: "paused",
          positionState: "idle",
          intervalSeconds: 3600,
          executionCount: 0,
          riskLimits: {
            maxDailyBudgetUsd: 500,
            stopLossPercent: 5,
            takeProfitPercent: 10,
            reduceOnly: true,
          },
          createdAt: new Date().toISOString(),
        };
        return {
          reply: `Strategy draft **${strat.title}** is ready to save. Click **Confirm & Save** to activate automated rebalancing.`,
          hasStrategy: true,
          strategy: StrategySchema.parse(strat),
          executionMode,
        };
      }
      const rebArgs = { ownerAddress: walletAddress, targetWeights, driftThresholdPct: 5, slippageBps: 50 };
      if (executionMode === "ask") {
        const pending = this.buildPendingAction("rebalance_portfolio", rebArgs, walletAddress);
        return {
          reply: `Rebalance plan is ready for review (**${pending.summary}**). Click **Approve & Execute** below.`,
          hasStrategy: false,
          pendingActions: [pending],
          executionMode,
        };
      }
      const execRec = await mcpTools.executeTool("rebalance_portfolio", rebArgs, walletAddress);
      return {
        reply: mcpTools.formatExecutionReply(execRec),
        hasStrategy: false,
        toolCalls: [execRec],
        executionMode,
      };
    }

    // 1. Wallet / balance / position inspection
    if (
      !hasTradeVerb &&
      (lower.includes("wallet") || lower.includes("saldo") || lower.includes("balance") || lower.includes("posisi") || lower.includes("position"))
    ) {
      const infoCall = await mcpTools.executeTool("get_agent_wallet_info", { ownerAddress: walletAddress }, walletAddress);
      toolCalls.push(infoCall);
      const r = infoCall.result;
      const splLine = r.splBalances
        ? `\n- Devnet SPL: **${r.splBalances.usdc} USDC** | **${r.splBalances.dUSDC} dUSDC** | **${r.splBalances.dRAY} dRAY**`
        : "";
      const walletsLine =
        Array.isArray(r.wallets) && r.wallets.length > 0
          ? `\n- Agent Wallets (${r.wallets.length}):\n${r.wallets
              .map(
                (w: { label: string; shortTag: string; agentAddress: string; isActive: boolean }) =>
                  `  * **${w.label}** (${w.shortTag}${w.isActive ? ", active" : ""}): \`${w.agentAddress}\``
              )
              .join("\n")}`
          : "";
      return {
        reply: `Your active Agent Wallet (${r.activeLabel || "Wallet 1"}: \`${r.agentAddress}\`) is isolated from your main wallet.\n- Balance: **${r.balance.solBalance} SOL** | **$${r.balance.usdcBalance} USDC**${splLine}\n- Open positions: **${r.openPositionsCount}**${walletsLine}`,
        hasStrategy: false,
        toolCalls,
      };
    }

    // 2. Conditional or scheduled strategy -> create_automated_strategy (draft until confirmed)
    if (isConditional && (hasTradeVerb || lower.includes("funding") || lower.includes("harga") || lower.includes("price"))) {
      const payrollRecipient = this.extractExplicitSolanaAddress(message);
      const isTransferSchedule =
        Boolean(payrollRecipient) && /\b(transfer|kirim|send|payroll|gaji|subscription|langganan|bayar)\b/i.test(lower);
      if (isTransferSchedule && payrollRecipient) {
        const cleaned = message.replace(payrollRecipient, " ").toLowerCase();
        const payAsset: "SOL" | "USDC" | "dUSDC" | "dRAY" = /\bdusdc\b/i.test(cleaned)
          ? "dUSDC"
          : /\busdc\b/i.test(cleaned)
            ? "USDC"
            : /\bdray\b/i.test(cleaned)
              ? "dRAY"
              : "dUSDC";
        const amtMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:dusdc|usdc|dray|sol|dollar|usd)?\b/i);
        const payAmount = amtMatch ? Math.max(0.01, parseFloat(amtMatch[1])) : 10;
        const unitMatch = cleaned.match(/\b(\d+)\s*(detik|sec|menit|min|jam|hour|hr|hari|day|minggu|week)\b/i);
        let intervalSec = 86400;
        if (unitMatch) {
          const n = parseInt(unitMatch[1], 10);
          const u = unitMatch[2].toLowerCase();
          intervalSec = u.startsWith("detik") || u.startsWith("sec")
            ? n
            : u.startsWith("menit") || u.startsWith("min")
              ? n * 60
              : u.startsWith("jam") || u.startsWith("hour") || u.startsWith("hr")
                ? n * 3600
                : u.startsWith("minggu") || u.startsWith("week")
                  ? n * 604800
                  : n * 86400;
        } else if (/\b(minggu|weekly|week)\b/i.test(cleaned)) {
          intervalSec = 604800;
        }
        const strat: Strategy = StrategySchema.parse({
          id: crypto.randomUUID(),
          title: `Payroll ${payAmount} ${payAsset} -> ${payrollRecipient.slice(0, 4)}...${payrollRecipient.slice(-4)}`,
          description: message,
          walletAddress,
          isLive: !Boolean(process.env.VITEST || process.env.NODE_ENV === "test"),
          triggers: [
            {
              type: "schedule",
              targetAsset: payAsset,
              operator: ">=",
              value: Math.min(86400, intervalSec),
              intervalHours: Number((intervalSec / 3600).toFixed(4)),
            },
          ],
          actions: [
            {
              type: "spl_transfer",
              inputToken: payAsset,
              outputToken: payAsset,
              amount: payAmount,
              maxSlippageBps: 50,
              leverage: 1,
              venue: "spl",
              recipientAddress: payrollRecipient,
              tokenMint: payAsset,
            },
          ],
          cronStatus: "paused",
          positionState: "idle",
          intervalSeconds: Math.min(86400, Math.max(1, intervalSec)),
          executionCount: 0,
          riskLimits: { maxDailyBudgetUsd: Math.max(500, payAmount * 5), stopLossPercent: 5, takeProfitPercent: 10, reduceOnly: true },
          createdAt: new Date().toISOString(),
        });
        return {
          reply: `Scheduled transfer draft **${strat.title}** is ready to save. Click **Confirm & Save** to enable automated payouts.`,
          hasStrategy: true,
          strategy: strat,
          executionMode,
        };
      }

      const amountMatch =
        lower.match(/(\d+(?:\.\d+)?)\s*(?:dusdc|usdc|dollar|dolar|usd|\$)/i) ||
        lower.match(/(?:buy|beli|long|short|swap)\s+\$?(\d+(?:\.\d+)?)\b/i);
      const amountUsd = amountMatch ? parseFloat(amountMatch[1]) : 50;

      const scheduleMatch =
        lower.match(/\b(?:tiap|setiap|every|gap|interval|selang)\b(?:\s+[a-z]+){0,3}?\s+(\d+)\s*(detik|seconds?|secs?|menit|mnites?|mnits?|minutes?|mins?|jam|hours?|hrs?)\b/i) ||
        lower.match(/\b(\d+)\s*(detik|seconds?|secs?|menit|mnites?|mnits?|minutes?|mins?|jam|hours?|hrs?)\b/i);
      const isSchedule =
        Boolean(scheduleMatch) ||
        lower.includes("dca") ||
        /\b(?:tiap|setiap|every|gap|interval|selang)\b/i.test(lower);
      let intervalSeconds = 60;
      if (scheduleMatch) {
        const num = parseInt(scheduleMatch[1], 10);
        const unit = scheduleMatch[2].toLowerCase();
        const mult = unit.startsWith("detik") || unit.startsWith("sec")
          ? 1
          : unit.startsWith("jam") || unit.startsWith("hour") || unit.startsWith("hr")
            ? 3600
            : 60;
        intervalSeconds = Math.max(1, num * mult);
      }

      const isOneShot = /\b(hanya sekali|sekali saja|1\s*kali|one\s*time|once)\b/i.test(lower);
      const repeatMatch = lower.match(
        /\b(?:max(?:imum)?\s*(?:of\s*)?|up\s*to\s*)(\d+)(?:\s*(?:x|times?|runs?|kali))?\b|\b(?:dalam\s+|sebanyak\s+)(\d+)\s*x\b|\b(\d+)\s*(?:kali|times?|runs?)\b/i
      );
      const repeatCount = repeatMatch ? parseInt(repeatMatch[1] || repeatMatch[2] || repeatMatch[3], 10) : undefined;
      const maxExecutions = isOneShot
        ? 1
        : repeatCount
          ? Math.max(1, repeatCount)
          : undefined;

      const hasExplicitPerpVerb = /\b(long|short|perp|leverage|leveraged)\b/i.test(lower);
      const hasExplicitSwapVerb = /\b(swap|tukar|dca)\b/i.test(lower);

      const entryActionType: "spot_swap" | "perp_long" | "perp_short" =
        hasExplicitPerpVerb && !hasExplicitSwapVerb
          ? /\bshort\b/i.test(lower)
            ? "perp_short"
            : "perp_long"
          : /\b(swap|beli|buy|dca)\b/i.test(lower)
            ? "spot_swap"
            : /\bshort\b/i.test(lower)
              ? "perp_short"
              : hasExplicitPerpVerb
                ? "perp_long"
                : "spot_swap";

      const levMatch = lower.match(/\b([12])\s*x\b/i);
      const parsedLeverage =
        entryActionType === "spot_swap" ? 1 : levMatch ? Number(levMatch[1]) : 2;

      const isFunding = !isSchedule && (lower.includes("funding") || lower.includes("rate"));
      const entryNumMatch = lower.match(/(?:<=|>=|<|>|di bawah|di atas|menyentuh|is|at)?\s*(-?\d+(?:\.\d+)?)\s*%?/g);
      const numbers = (entryNumMatch || [])
        .map((m) => parseFloat(m.replace(/[^-\d.]/g, "")))
        .filter((n) => !isNaN(n) && n !== amountUsd && n !== 2);

      const entryValue = isSchedule
        ? intervalSeconds
        : numbers[0] ?? (isFunding ? -0.05 : 180);
      const entryOperator = lower.includes(">=") || lower.includes("di atas") ? ">=" : "<=";

      const hasExitClause = /(?:dan|and|lalu|then)\s+(?:sell|jual|close|tutup)/i.test(lower);
      let exitValue: number | undefined;
      let exitOperator: ">=" | "<=" | undefined;
      if (hasExitClause) {
        exitValue = numbers[1] ?? (isFunding ? 0.02 : 200);
        exitOperator = ">=";
      }

      const entryTriggerType = isSchedule ? "schedule" : isFunding ? "funding_rate" : "price_threshold";

      const stratCall = await mcpTools.executeTool(
        "create_automated_strategy",
        {
          ownerAddress: walletAddress,
          title: isSchedule
            ? `${isOneShot ? "One-Shot" : "Schedule"} ${asset} ($${amountUsd})`
            : `Cron ${asset} ${entryActionType.replace("_", " ").toUpperCase()}`,
          targetAsset: asset,
          entryTriggerType,
          entryOperator,
          entryValue,
          entryActionType,
          amountUsd,
          leverage: parsedLeverage,
          intervalSeconds,
          ...(maxExecutions ? { maxExecutions } : {}),
          ...(hasExitClause
            ? {
                exitTriggerType: isFunding ? "funding_rate" : "price_threshold",
                exitOperator,
                exitValue,
              }
            : {}),
          activateCron: true,
          draftOnly: true,
        },
        walletAddress
      );
      toolCalls.push(stratCall);
      const strat = stratCall.result.strategy as Strategy;
      const entrySummary = isSchedule
        ? `Every ${intervalSeconds}s${maxExecutions ? ` (max ${maxExecutions}x)` : ""}`
        : `${strat.triggers[0].targetAsset} ${strat.triggers[0].type} ${strat.triggers[0].operator} ${strat.triggers[0].value}`;
      return {
        reply: `Strategy draft **${strat.title}** is ready on Agent Wallet (\`${stratCall.result.agentAddress.slice(0, 6)}...${stratCall.result.agentAddress.slice(-4)}\`).\n- Entry: \`${entrySummary}\` -> **${entryActionType.toUpperCase()} $${amountUsd} ${asset}**${strat.exitTriggers?.length ? `\n- Exit/Sell: \`${strat.exitTriggers[0].type} ${strat.exitTriggers[0].operator} ${strat.exitTriggers[0].value}\`` : ""}\nClick the card to inspect details in the drawer, then select **Confirm** to save or **Cancel** to discard.`,
        hasStrategy: true,
        strategy: strat,
        toolCalls,
      };
    }

    // 3. Direct chat execution: outbound transfer OR buy / long / short / sell / close / swap
    if (hasTradeVerb) {
      const explicitRecipient = this.extractExplicitSolanaAddress(message);
      const hasTransferVerb = /\b(transfer|trasnfer|tranfer|trf|kirim|send|withdraw|tarik|wd)\b/i.test(lower);
      const hasMainWalletTarget =
        /\b(wallet\s+utama|main\s+wallet|my\s+(?:main\s+)?wallet|wallet\s+saya|dompet\s+utama|dompet\s+saya|owner\s+wallet|main_wallet)\b/i.test(
          lower
        ) || /\b(?:ke|to)\s+main\b/i.test(lower);
      const matchedAgentWallet =
        hasTransferVerb && !explicitRecipient && !hasMainWalletTarget
          ? this.findMentionedAgentWallet(message, walletAddress, mcpTools)
          : null;

      if (explicitRecipient || (hasTransferVerb && (hasMainWalletTarget || matchedAgentWallet))) {
        let cleanedMsg = explicitRecipient ? message.replace(explicitRecipient, " ") : message;
        if (matchedAgentWallet?.matchedPhrase) {
          const esc = matchedAgentWallet.matchedPhrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          cleanedMsg = cleanedMsg.replace(new RegExp(esc, "gi"), " ");
        }
        const cleanedLower = cleanedMsg.toLowerCase();

        let transferAsset: "SOL" | "USDC" | "dUSDC" | "dRAY" | "USDP" = "SOL";
        if (/\busdp\b/i.test(cleanedLower)) transferAsset = "USDP";
        else if (/\bdusdc\b/i.test(cleanedLower)) transferAsset = "dUSDC";
        else if (/\busdc\b/i.test(cleanedLower)) transferAsset = "USDC";
        else if (/\bdray\b/i.test(cleanedLower)) transferAsset = "dRAY";
        else if (/\bsol\b/i.test(cleanedLower)) transferAsset = "SOL";

        const sendAll = /\b(semua|seluruh|all|habiskan|max)\b/i.test(cleanedLower);
        const qtyMatch =
          cleanedMsg.match(/(\d+(?:\.\d+)?)\s*(?:usdp|dusdc|usdc|dray|sol)\b/i) ||
          cleanedMsg.match(/(?:transfer|trasnfer|tranfer|trf|kirim|send|withdraw|tarik|wd)\s+(\d+(?:\.\d+)?)\b/i);
        const amountToken = sendAll ? undefined : qtyMatch ? parseFloat(qtyMatch[1]) : undefined;

        if (!sendAll && (!amountToken || amountToken <= 0)) {
          return {
            reply: `Specify the amount of **${transferAsset}** to transfer or withdraw (for example, *"transfer 0.5 SOL to Wallet 2"* or *"withdraw all USDC to main wallet"*).`,
            hasStrategy: false,
          };
        }

        const destinationAddress =
          explicitRecipient ||
          matchedAgentWallet?.agentAddress ||
          walletAddress ||
          "MAIN_WALLET";
        const transferArgs = {
          ownerAddress: walletAddress,
          destinationAddress,
          asset: transferAsset,
          ...(amountToken !== undefined ? { amountToken } : {}),
          ...(sendAll ? { sendAll: true } : {}),
        };

        // Mandatory FloatingApprovalDock confirmation for all outbound transfers regardless of Ask/Auto mode.
        const pending = this.buildPendingAction("transfer_token", transferArgs, walletAddress, mcpTools);
        return {
          reply: `Outbound transfer confirmation required (**${pending.summary}**). Transfers out of an Agent Wallet always require manual approval via **Approve & Execute** below.`,
          hasStrategy: false,
          pendingActions: [pending],
          executionMode,
        };
      }

      const mentionsUsdp = /\busdp\b/i.test(lower);
      const isPerpVerb = /\b(long|short|perp|leverage|close|tutup)\b/i.test(lower);
      const wantsUsdpMint =
        mentionsUsdp && /\b(mint(?:ing)?|faucet)\b/i.test(lower);
      const wantsUsdpSwap =
        mentionsUsdp &&
        !wantsUsdpMint &&
        !isPerpVerb &&
        /\b(swap|tukar|convert|buy|beli|get|dapat|isi|top\s*up)\b/i.test(lower);

      if (wantsUsdpMint || wantsUsdpSwap) {
        const usdpAmtMatch = message.match(/(\d+(?:\.\d+)?)\s*usdp\b/i);
        const amountUsdp = usdpAmtMatch
          ? Math.min(5000, Math.max(1, parseFloat(usdpAmtMatch[1])))
          : 500;
        const mintArgs = { ownerAddress: walletAddress, amountUsdp };

        if (wantsUsdpSwap) {
          const pending = this.buildPendingAction("mint_testnet_usdp", mintArgs, walletAddress, mcpTools);
          return {
            reply: `Swapping into **USDP** is not available because this environment runs on **Solana Devnet / Pacifica Testnet**. To fund perpetual futures margin on Pacifica Testnet, you must **mint Testnet USDP** directly instead (free on Testnet; requires at least \`0.003 SOL\` Devnet for gas).\n\nClick **Approve & Execute** below to mint **+${amountUsdp} Testnet USDP** into your Pacifica margin vault.`,
            hasStrategy: false,
            pendingActions: [pending],
            executionMode,
          };
        }

        if (executionMode === "ask") {
          const pending = this.buildPendingAction("mint_testnet_usdp", mintArgs, walletAddress, mcpTools);
          return {
            reply: `Ready to mint **+${amountUsdp} Testnet USDP** into your Pacifica Testnet margin vault (**${pending.summary}**). Click **Approve & Execute** below.`,
            hasStrategy: false,
            pendingActions: [pending],
            executionMode,
          };
        }

        try {
          const mintCall = await mcpTools.executeTool("mint_testnet_usdp", mintArgs, walletAddress);
          toolCalls.push(mintCall);
          return {
            reply: mcpTools.formatExecutionReply(mintCall),
            hasStrategy: false,
            toolCalls,
            executionMode,
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Ensure your Agent Wallet has at least 0.003 Devnet SOL for gas.";
          return {
            reply: `Testnet USDP mint failed: ${msg}`,
            hasStrategy: false,
          };
        }
      }

      const normalizeTok = (raw: string): string => {
        const clean = raw.toLowerCase();
        if (clean === "dusdc") return "dUSDC";
        if (clean === "usdc") return "USDC";
        if (clean === "dray") return "dRAY";
        if (clean === "btc") return "BTC";
        return "SOL";
      };

      const pairMatch = lower.match(
        /(?:dari\s+|from\s+)?(dusdc|usdc|dray|btc|sol)\s*(?:ke|to|->|into|menjadi)\s*(dusdc|usdc|dray|btc|sol)\b/i
      );
      const usdMatch =
        lower.match(/(\d+(?:\.\d+)?)\s*(?:dusdc|usdc|dollar|dolar|usd|\$)/i) ||
        lower.match(/(?:buy|beli|long|short|sell|jual|swap|transfer)\s+\$?(\d+(?:\.\d+)?)\s*(?:dollar|dolar|usd|usdc|dusdc)?\b/i) ||
        lower.match(/\$\s*(\d+(?:\.\d+)?)/i);
      const tokenQtyMatch = lower.match(
        /(\d+(?:\.\d+)?)\s*(sol|dray|btc)\b/i
      );

      let inputToken: string | undefined;
      let outputToken: string | undefined;
      let targetAsset = asset;

      if (pairMatch) {
        inputToken = normalizeTok(pairMatch[1]);
        outputToken = normalizeTok(pairMatch[2]);
        targetAsset = outputToken === "USDC" || outputToken === "dUSDC" ? inputToken : outputToken;
      }

      const amountUsd = usdMatch ? parseFloat(usdMatch[1]) : undefined;
      const amountToken = !usdMatch && tokenQtyMatch ? parseFloat(tokenQtyMatch[1]) : undefined;
      const swapAll = /\b(semua|seluruh|all|habiskan)\b/i.test(lower);
      const finalAmountUsd = amountUsd ?? 50;

      const levMatch = lower.match(/(\d+)x/i);
      const leverage = levMatch ? Math.min(Math.max(parseInt(levMatch[1], 10), 1), 2) : 2;

      const isCloseOrSell = /\b(sell|jual|close|tutup)\b/i.test(lower);
      const isPerp = /\b(long|short|perp|close|tutup)\b/i.test(lower);

      if (isPerp) {
        const side = lower.includes("short") ? "short" : isCloseOrSell ? "close" : "long";
        const perpArgs: Record<string, any> = {
          ownerAddress: walletAddress,
          side,
          asset,
          leverage,
          executeLive: !Boolean(process.env.VITEST || process.env.NODE_ENV === "test"),
        };
        if (side !== "close" || amountUsd !== undefined) {
          perpArgs.amountUsd = finalAmountUsd;
        }
        if (executionMode === "ask") {
          const pending = this.buildPendingAction("execute_perp_order", perpArgs, walletAddress);
          return {
            reply: `Perp order draft is ready for review (**${pending.summary}**). Click **Approve & Execute** or **Cancel** below.`,
            hasStrategy: false,
            pendingActions: [pending],
            executionMode,
          };
        }
        try {
          const txCall = await mcpTools.executeTool("execute_perp_order", perpArgs, walletAddress);
          toolCalls.push(txCall);
          return {
            reply: mcpTools.formatExecutionReply(txCall),
            hasStrategy: false,
            toolCalls,
            executionMode,
          };
        } catch (err: any) {
          return {
            reply: `Perp execution failed: ${err?.message || "Pacifica Testnet execution error."}`,
            hasStrategy: false,
          };
        }
      }

      const side = outputToken === "USDC" || outputToken === "dUSDC" || isCloseOrSell ? "sell" : "buy";
      const spotArgs = {
        ownerAddress: walletAddress,
        side,
        asset: targetAsset,
        inputToken,
        outputToken,
        amountUsd: amountToken || swapAll ? 1 : finalAmountUsd,
        amountToken,
        swapAll,
        executeLive: !Boolean(process.env.VITEST || process.env.NODE_ENV === "test"),
      };
      if (executionMode === "ask") {
        const pending = this.buildPendingAction("execute_spot_trade", spotArgs, walletAddress);
        return {
          reply: `Swap order is ready for approval (**${pending.summary}**). Click **Approve & Execute** or **Cancel** on the order card below.`,
          hasStrategy: false,
          pendingActions: [pending],
          executionMode,
        };
      }
      try {
        const txCall = await mcpTools.executeTool("execute_spot_trade", spotArgs, walletAddress);
        toolCalls.push(txCall);
        return {
          reply: mcpTools.formatExecutionReply(txCall),
          hasStrategy: false,
          toolCalls,
        };
      } catch (err: any) {
        return {
          reply: `Execution failed: ${err?.message || "Swap error occurred."}`,
          hasStrategy: false,
        };
      }
    }

    // 4. Market telemetry queries or general greeting
    if (
      lower.includes("harga") ||
      lower.includes("price") ||
      lower.includes("funding") ||
      lower.includes("market") ||
      lower.includes("cek") ||
      lower.includes("sol") ||
      lower.includes("btc")
    ) {
      const mktCall = await mcpTools.executeTool("get_market_telemetry", { symbol: symbolFilter }, walletAddress);
      toolCalls.push(mktCall);
      const lines = (mktCall.result as any[]).map(
        (m) => `- **${m.symbol}**: $${m.markPriceUsd} | Funding 1h: \`${m.fundingRate1hPercent}%\``
      );
      return {
        reply: `Latest Pacifica market data (via MCP):\n${lines.join("\n")}`,
        hasStrategy: false,
        toolCalls,
      };
    }

    return {
      reply: `Hello! I'm Treasol AI Copilot. Your Agent Wallet is ready to execute via MCP.\nExample commands:\n- *"Check SOL price and funding rate"*\n- *"Buy 25 USDC of SOL now"* / *"Long SOL 2x $50"* / *"Close SOL position"*\n- *"Buy $50 SOL when funding rate <= -0.05% and sell when funding >= 0.02%"*`,
      hasStrategy: false,
    };
  }

  /**
   * Conversational Chat with real Thinker Function Calling (Cerebras primary + Gemini fallback).
   */
  private async chatWithCerebras(
    message: string,
    history: Array<{ role: "user" | "model"; text: string }>,
    walletAddress: string,
    mcpTools: McpToolService,
    systemInstruction: string,
    functionDeclarations: Array<{ name: string; description: string; parameters: any }>,
    preferredModel?: string,
    executionMode: "ask" | "auto" = "auto",
    explicitModeRequested: boolean = false
  ): Promise<ChatResult | null> {
    if (!this.cerebrasApiKey) return null;

    const openAiTools = functionDeclarations.map((fn) => ({
      type: "function",
      function: {
        name: fn.name,
        description: fn.description,
        parameters: fn.parameters,
      },
    }));

    const cleanHistory = history
      .map((h: any) => {
        const rawRole = (h.role || "").toLowerCase();
        const role =
          rawRole === "model" || rawRole === "assistant" || rawRole === "treasol"
            ? "assistant"
            : "user";
        const content = (h.text || h.content || "").trim();
        return { role, content };
      })
      .filter((h) => h.content.length > 0)
      .slice(-8);

    const messages: Array<Record<string, any>> = [
      { role: "system", content: systemInstruction },
      ...cleanHistory,
      { role: "user", content: message.trim() },
    ];

    const toolCalls: McpToolExecutionRecord[] = [];
    const pendingActions: PendingTradeAction[] = [];
    let attachedStrategy: Strategy | undefined;

    for (let round = 0; round < 4; round++) {
      const resp = await this.requestCerebrasRaw(
        {
          messages,
          tools: openAiTools,
          tool_choice: "auto",
          temperature: 0.15,
          max_tokens: 1400,
        },
        preferredModel
      );

      if (!resp) {
        return toolCalls.length > 0 || pendingActions.length > 0
          ? {
              reply: toolCalls.map((t) => t.summary).join("\n") || pendingActions.map((p) => p.summary).join("\n"),
              hasStrategy: Boolean(attachedStrategy),
              strategy: attachedStrategy,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
              pendingActions: pendingActions.length > 0 ? pendingActions : undefined,
              executionMode,
            }
          : null;
      }

      const assistantMsg = resp.message;
      const calls: any[] = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];

      if (calls.length === 0) {
        const replyText = this.stripThinkingTags(String(assistantMsg.content || ""));
        return {
          reply:
            replyText ||
            (toolCalls.length > 0 ? toolCalls.map((t) => t.summary).join("\n") : "Request processed via MCP."),
          hasStrategy: Boolean(attachedStrategy),
          strategy: attachedStrategy,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          pendingActions: pendingActions.length > 0 ? pendingActions : undefined,
          executionMode,
        };
      }

      messages.push({
        role: "assistant",
        content: assistantMsg.content ?? null,
        tool_calls: calls,
      });

      for (const tc of calls) {
        const fnName = tc.function?.name;
        let parsedArgs: Record<string, any> = {};
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = {};
        }

        if (
          fnName === "transfer_token" ||
          fnName === "buy_ai_credits" ||
          (executionMode === "ask" &&
            (fnName === "execute_spot_trade" ||
              fnName === "execute_perp_order" ||
              fnName === "rebalance_portfolio" ||
              fnName === "mint_testnet_usdp"))
        ) {
          const pending = this.buildPendingAction(fnName, parsedArgs, walletAddress, mcpTools);
          pendingActions.push(pending);
          messages.push({
            role: "tool",
            tool_call_id: tc.id || `call_${Date.now()}`,
            content: JSON.stringify({
              status: "pending_user_approval",
              pendingOrder: pending,
              instruction:
                fnName === "transfer_token" || fnName === "buy_ai_credits"
                  ? "SOL/token payments ALWAYS require manual approval. Tell user to click Approve & Execute or Cancel on the Pending Approval card."
                  : "Tell user to click Approve & Execute or Cancel on the Draft Order card.",
            }),
          });
          continue;
        }

        try {
          const autoActivateStrategy = explicitModeRequested && executionMode === "auto";
          const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
          const toolArgs =
            fnName === "create_automated_strategy"
              ? { ...parsedArgs, draftOnly: !autoActivateStrategy }
              : (fnName === "execute_spot_trade" || fnName === "execute_perp_order") &&
                  parsedArgs.executeLive === undefined
                ? { ...parsedArgs, executeLive: !isTestEnv }
                : parsedArgs;
          const execRecord = await mcpTools.executeTool(fnName, toolArgs, walletAddress);
          toolCalls.push(execRecord);
          if (fnName === "create_automated_strategy" && execRecord.result?.strategy) {
            attachedStrategy = execRecord.result.strategy;
          }
          messages.push({
            role: "tool",
            tool_call_id: tc.id || `call_${Date.now()}`,
            content: JSON.stringify({ result: execRecord.result }),
          });
        } catch (toolErr: any) {
          messages.push({
            role: "tool",
            tool_call_id: tc.id || `call_${Date.now()}`,
            content: JSON.stringify({ error: toolErr?.message || "Tool execution failed" }),
          });
        }
      }
    }

    return {
      reply:
        toolCalls.length > 0
          ? toolCalls.map((t) => t.summary).join("\n")
          : pendingActions.length > 0
            ? `Order ready for approval: ${pendingActions.map((p) => p.summary).join(", ")}`
            : "Finished processing your request.",
      hasStrategy: Boolean(attachedStrategy),
      strategy: attachedStrategy,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      pendingActions: pendingActions.length > 0 ? pendingActions : undefined,
      executionMode,
    };
  }

  detectBuyCreditsChatAction(message: string, walletAddress: string = ""): ChatResult | null {
    const lower = message.trim().toLowerCase();
    const hasBuyVerb = /\b(beli|buy|top\s*up|topup|isi|bayar|pay|purchase|upgrade)\b/i.test(lower);
    const hasCreditTarget = /\b(credit|credits|kredit|starter\s*pack|trader\s*pack|pro\s*pack|pro\s*desk)\b/i.test(lower);
    if (!hasBuyVerb || !hasCreditTarget) return null;

    let packageId: string | undefined;
    let credits: number | undefined;
    let amountSol: number | undefined;

    const crMatch = lower.match(/(\d+)\s*(?:ai\s*)?(?:credit|credits|kredit)/i);
    const solMatch = lower.match(/(\d+(?:\.\d+)?)\s*sol\b/i);
    if (crMatch) {
      credits = Math.max(10, parseInt(crMatch[1], 10));
    } else if (solMatch) {
      amountSol = parseFloat(solMatch[1]);
    } else if (/\bpro\b/i.test(lower)) {
      packageId = "pro";
    } else if (/\bgrowth\b/i.test(lower)) {
      packageId = "growth";
    } else if (/\btrader\b/i.test(lower)) {
      packageId = "trader";
    } else {
      packageId = "starter";
    }

    const paymentSource =
      /\b(main\s*wallet|wallet\s*utama|dompet\s*utama|pollar|phantom|solflare)\b/i.test(lower)
        ? "main_wallet"
        : "agent_wallet";
    const paymentAsset = /\bdusdc\b/i.test(lower)
      ? "dUSDC"
      : /\busdc\b/i.test(lower)
        ? "USDC"
        : "SOL";

    const pending = this.buildPendingAction(
      "buy_ai_credits",
      {
        ...(packageId ? { packageId } : {}),
        ...(credits ? { credits } : {}),
        ...(amountSol ? { amountSol } : {}),
        paymentSource,
        paymentAsset,
        ownerAddress: walletAddress,
      },
      walletAddress
    );
    const paidLabel =
      paymentAsset === "SOL"
        ? `${pending.args.amountSol} SOL`
        : `${Number((pending.args.credits * 0.02).toFixed(2))} ${paymentAsset}`;
    return {
      reply: `Top up **+${pending.args.credits} AI Credits** (${paidLabel} · ${paymentSource === "main_wallet" ? "Main Wallet" : "Agent Wallet"}).\nClick **Approve & Pay ${paymentAsset}** to continue.`,
      hasStrategy: false,
      pendingActions: [pending],
      executionMode: "ask",
    };
  }

  async chat(
    message: string,
    history: Array<{ role: "user" | "model"; text: string }> = [],
    walletAddress: string = "",
    mcpTools?: McpToolService,
    preferredModel?: string,
    options?: { executionMode?: "ask" | "auto" }
  ): Promise<ChatResult> {
    const explicitModeRequested = Boolean(options?.executionMode);
    const executionMode: "ask" | "auto" = options?.executionMode || "auto";

    const buyCreditAction = this.detectBuyCreditsChatAction(message, walletAddress);
    if (buyCreditAction) {
      return buyCreditAction;
    }

    if ((!this.apiKey && !this.cerebrasApiKey) || !mcpTools || preferredModel === "deterministic-mcp") {
      return this.handleDeterministicMcpChat(message, walletAddress, mcpTools, executionMode);
    }

    try {
      const agentInfo = mcpTools.getToolDefinitions();
      const functionDeclarations = agentInfo.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));

      const userWallets = mcpTools.listAgentWallets(walletAddress);
      const walletDirectory =
        userWallets.length > 0
          ? userWallets
              .map(
                (w) =>
                  `  * "${w.label}" (${w.shortTag}${w.isActive ? ", ACTIVE source wallet" : ""}): ${w.agentAddress}`
              )
              .join("\n")
          : "  * (Default Agent Wallet will be provisioned automatically)";

      const systemInstruction = `You are Treasol Thinker, an AI trading copilot and strategist on Solana.
The user logs in with their main wallet (${walletAddress || "connected user"}), and you operate through embedded Agent Wallets provisioned for them so their main wallet private key is never exposed.
Known Agent Wallets for this user:
${walletDirectory}
Current permission mode: ${executionMode.toUpperCase()} (${executionMode === "ask" ? "user must click Approve on trade/strategy cards before execution" : "execute within Security Limits"}).
Reason carefully about the user's natural language intent (English or Indonesian) and call the appropriate MCP tool(s) — calling multiple tools in one turn or across turns when the user asks multiple actions/queries:
- Market price / funding rate questions -> call get_market_telemetry.
- Wallet balance / agent address / list of agent wallets / open positions -> call get_agent_wallet_info or get_open_positions.
- Immediate spot swap ("buy SOL 20 USDC", "swap 5 dollar dari sol ke usdc", "swap 2 sol ke dUSDC", "swap semua dRAY saya ke SOL", "beli 25 USDC dRAY", "sell dRAY") -> call execute_spot_trade immediately. Use inputToken, outputToken (ONLY 'SOL', 'USDC', 'dUSDC', 'dRAY', 'BTC' — NEVER 'USDP'), and either swapAll=true (for "semua"/"all") or amountToken (when quantity is in SOL/dRAY/BTC) or amountUsd.
- Minting Pacifica Testnet USDP margin OR when user tries to swap/buy USDP ("mint 500 USDP", "faucet USDP", "swap SOL to USDP", "swap dUSDC ke USDP", "beli USDP", "get USDP margin") -> NEVER call execute_spot_trade for USDP. Explain clearly in English that this environment runs on Solana Devnet / Pacifica Testnet so there is no DEX swap pool for USDP and perpetual trading requires minting Testnet USDP, and call mint_testnet_usdp(amountUsdp).
- Immediate perpetual futures order ("long SOL 2x 50 USDC", "short BTC 20 USDC", "close posisi SOL") -> call execute_perp_order immediately (live on Pacifica Testnet with automatic Testnet USDP margin provisioning on first trade; leverage capped at 2x).
- Outbound transfer / withdraw to external Solana address, user's main wallet, OR another named Agent Wallet ("kirim 0.5 SOL ke <base58>", "transfer 0.5 sol ke wallet 2", "trasnfer 0.5 sol ke wallet 2", "kirim 1 SOL ke W2", "tarik semua dUSDC ke wallet utama", "withdraw 1 SOL to my wallet") -> call transfer_token immediately (NEVER execute_spot_trade for transfers, and NEVER ask the user for a base58 address if the target matches one of their Known Agent Wallets above or their Main Wallet). Pass destinationAddress (the exact base58 pubkey from Known Agent Wallets above, the label like "Wallet 2", "MAIN_WALLET", or explicit base58), asset ("SOL" | "USDC" | "dUSDC" | "dRAY" | "USDP"), and amountToken (or sendAll=true). Outbound transfers ALWAYS require user confirmation in FloatingApprovalDock regardless of permission mode.
- Top up / buy AI Credits with native SOL ("beli 50 ai credit", "top up 200 credit pakai SOL", "buy pro pack") -> call buy_ai_credits with packageId ("starter" | "trader" | "pro") and paymentSource ("agent_wallet" | "main_wallet"). Always requires user confirmation.
- Scheduled / recurring / conditional automated strategy ("tolong swap BTC dalam 2x tiap dengan gap 2 menit dari jam sekarang", "beli 1 dollar BTC tiap 2 menit sekali tetapi hanya sekali saja", "ketika harga SOL <= 140 swap $10...", "long SOL 2x ketika funding rate <= -0.05%") -> call create_automated_strategy with draftOnly=${!(explicitModeRequested && executionMode === "auto")}:
  * "spot_swap" executes on Raydium Devnet DEX; "perp_long" / "perp_short" executes on Pacifica Testnet Perpetuals.
  * For time-interval / DCA / "tiap dengan gap N menit", set entryTriggerType="schedule", entryOperator=">=", entryValue=intervalSeconds, intervalSeconds=N*60 (e.g. 2 menit = 120), and maxExecutions when a repeat count is given ("dalam 2x" -> maxExecutions=2, "sekali saja" / "one-shot" -> maxExecutions=1).
  * Respect explicit source/destination tokens via inputToken and outputToken if stated (e.g. swap dRAY -> inputToken="USDC", outputToken="dRAY", targetAsset="dRAY").
  * Perpetual orders (perp_long/perp_short) are live on Pacifica Testnet with leverage capped at 2x.
- Managing existing cronjobs -> call manage_strategy_cronjob.
Always pass ownerAddress="${walletAddress}" when calling tools that accept ownerAddress.
Always respond concisely in English (even if the user writes in Indonesian or another language), citing exact numbers, order/strategy details, tx hashes, or addresses returned by the tools.`;

      const preferGeminiFirst = Boolean(preferredModel && /^gemini-/i.test(preferredModel) && this.apiKey);

      if (!preferGeminiFirst && this.cerebrasApiKey) {
        const cbResult = await this.chatWithCerebras(
          message,
          history,
          walletAddress,
          mcpTools,
          systemInstruction,
          functionDeclarations,
          preferredModel,
          executionMode,
          explicitModeRequested
        );
        if (cbResult) return cbResult;
      }

      if (this.apiKey) {
        const contents: Array<{ role: string; parts: any[] }> = this.buildGeminiContents(message, history);
        const toolCalls: McpToolExecutionRecord[] = [];
        const pendingActions: PendingTradeAction[] = [];
        let attachedStrategy: Strategy | undefined;

        for (let round = 0; round < 4; round++) {
          const data = await this.requestGeminiRaw(
            {
              contents,
              systemInstruction: { parts: [{ text: systemInstruction }] },
              tools: [{ functionDeclarations }],
              generationConfig: { temperature: 0.2 },
            },
            preferredModel
          );

          if (!data) break;

          const candidateContent = data.candidates?.[0]?.content;
          const parts: any[] = candidateContent?.parts || [];
          const fnCalls = parts.filter((p) => p.functionCall);

          if (fnCalls.length === 0) {
            const replyText = parts
              .filter((p) => !p.thought && typeof p.text === "string")
              .map((p) => p.text)
              .join("\n")
              .trim();
            return {
              reply: this.stripThinkingTags(replyText) || "Request processed via MCP.",
              hasStrategy: Boolean(attachedStrategy),
              strategy: attachedStrategy,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
              pendingActions: pendingActions.length > 0 ? pendingActions : undefined,
              executionMode,
            };
          }

          contents.push({ role: "model", parts });

          const functionResponses: any[] = [];
          for (const part of fnCalls) {
            const { name, args = {} } = part.functionCall;
            if (
              name === "transfer_token" ||
              name === "buy_ai_credits" ||
              (executionMode === "ask" &&
                (name === "execute_spot_trade" ||
                  name === "execute_perp_order" ||
                  name === "rebalance_portfolio" ||
                  name === "mint_testnet_usdp"))
            ) {
              const pending = this.buildPendingAction(name, args, walletAddress, mcpTools);
              pendingActions.push(pending);
              functionResponses.push({
                functionResponse: {
                  name,
                  response: {
                    status: "pending_user_approval",
                    pendingOrder: pending,
                  },
                },
              });
              continue;
            }
            try {
              const autoActivateStrategy = explicitModeRequested && executionMode === "auto";
              const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
              const toolArgs =
                name === "create_automated_strategy"
                  ? { ...args, draftOnly: !autoActivateStrategy }
                  : (name === "execute_spot_trade" || name === "execute_perp_order") &&
                      args.executeLive === undefined
                    ? { ...args, executeLive: !isTestEnv }
                    : args;
              const execRecord = await mcpTools.executeTool(name, toolArgs, walletAddress);
              toolCalls.push(execRecord);
              if (name === "create_automated_strategy" && execRecord.result?.strategy) {
                attachedStrategy = execRecord.result.strategy;
              }
              functionResponses.push({
                functionResponse: {
                  name,
                  response: { result: execRecord.result },
                },
              });
            } catch (toolErr: any) {
              functionResponses.push({
                functionResponse: {
                  name,
                  response: { error: toolErr?.message || "Tool execution failed" },
                },
              });
            }
          }

          contents.push({ role: "user", parts: functionResponses });
        }

        if (toolCalls.length > 0 || pendingActions.length > 0) {
          return {
            reply:
              toolCalls.map((t) => t.summary).join("\n") ||
              `Order ready for approval: ${pendingActions.map((p) => p.summary).join(", ")}`,
            hasStrategy: Boolean(attachedStrategy),
            strategy: attachedStrategy,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            pendingActions: pendingActions.length > 0 ? pendingActions : undefined,
            executionMode,
          };
        }
      }

      if (preferGeminiFirst && this.cerebrasApiKey) {
        const cbFallback = await this.chatWithCerebras(
          message,
          history,
          walletAddress,
          mcpTools,
          systemInstruction,
          functionDeclarations,
          undefined,
          executionMode,
          explicitModeRequested
        );
        if (cbFallback) return cbFallback;
      }

      return this.handleDeterministicMcpChat(message, walletAddress, mcpTools, executionMode);
    } catch {
      return this.handleDeterministicMcpChat(message, walletAddress, mcpTools, executionMode);
    }
  }
}
