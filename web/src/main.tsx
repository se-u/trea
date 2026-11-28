import "./polyfills";
import React, { useState, useEffect, useMemo, useRef } from "react";
import ReactDOM from "react-dom/client";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { clusterApiUrl, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./index.css";

import { Navbar } from "./components/Navbar";
import { HeroGateView } from "./components/HeroGateView";
import { PollarAuthBridge, usePollarAuth } from "./components/PollarAuthBridge";
import { LeftSidebar } from "./components/LeftSidebar";
import { AgentDetailPanel } from "./components/AgentDetailPanel";
import { MainViewport, useAppRouter } from "./router";

import {
  MOCK_SHORTCUTS,
  MOCK_GRID_AGENTS,
  MOCK_COMMUNITY_AGENTS,
} from "./data/mockAgents";
import {
  AgentItem,
  AiCreditBalance,
  AppNotification,
  CreditPurchaseRecord,
  ExecutionMode,
  PaperTrade,
  PendingTradeAction,
  StrategyPreview,
  PromptShortcut,
  WalletBalance,
  OnChainPermitInfo,
  ChatMessage,
  ChatSession,
  AgentWalletInfo,
  CronTickLog,
} from "./types";
import { DEVNET_SPL_MINTS, PROGRAM_ID } from "./config";

const API_BASE = "http://localhost:3001";
const SPL_TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SPL_ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

function deriveSplAta(mint: PublicKey, owner: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), SPL_TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    SPL_ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

function createAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey
): TransactionInstruction {
  return new TransactionInstruction({
    programId: SPL_ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

function createSplTransferIx(
  sourceAta: PublicKey,
  destinationAta: PublicKey,
  owner: PublicKey,
  atomicAmount: bigint
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data[0] = 3;
  let remaining = atomicAmount;
  for (let i = 1; i < 9; i++) {
    data[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return new TransactionInstruction({
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

function formatStrategyActionLabel(action: any, fallback: string, includeDollarPrefix = false): string {
  if (!action) return fallback;
  if (action.type === "rebalance") {
    const keys =
      action.targetWeights && typeof action.targetWeights === "object"
        ? Object.keys(action.targetWeights).filter(Boolean)
        : [];
    const pair =
      keys.length > 0
        ? keys.join("/")
        : `${action.inputToken || "SOL"}/${action.outputToken || "dUSDC"}`;
    return `REBALANCE: ${pair}`;
  }
  if (action.type === "spl_transfer") {
    const token = action.inputToken || action.outputToken || "USDC";
    return `PAYOUT: ${action.amount} ${token}`;
  }
  const prefix = includeDollarPrefix ? "$" : "";
  return `${String(action.type || "TRADE").toUpperCase()}: ${prefix}${action.amount} ${action.inputToken} -> ${action.outputToken}`;
}

function formatStrategyVenueLabel(action: any, defaultRaydiumLabel: string): string {
  if (action?.venue === "pacifica") return "Pacifica Perpetuals";
  if (action?.venue === "spl" || action?.type === "spl_transfer") return "Solana SPL";
  return defaultRaydiumLabel;
}

function mapStrategyToAgent(strat: any, index: number): AgentItem {
  const trigger = strat.triggers?.[0];
  const action = strat.actions?.[0];
  const venue = formatStrategyVenueLabel(action, "Raydium CLMM DEX");
  const themes: AgentItem["theme"][] = ["amber", "teal", "blue", "green", "purple", "olive"];
  const theme = strat.theme || themes[index % themes.length];
  const category: "treasol" | "community" = strat.category === "community" ? "community" : "treasol";

  const triggerStr = trigger
    ? trigger.type === "schedule"
      ? `Every ${strat.intervalSeconds || 60}s${strat.maxExecutions ? ` (max ${strat.maxExecutions}x)` : ""}`
      : `${trigger.targetAsset} ${trigger.type.replace(/_/g, " ")} ${trigger.operator} ${trigger.value}${trigger.type === "funding_rate" ? "%" : " USD"}`
    : "SOL funding rate <= 0.05%";

  const actionStr = formatStrategyActionLabel(action, "PERP LONG 15 USDP", true);

  const tokenList = Array.from(
    new Set(
      [action?.outputToken?.toLowerCase(), action?.inputToken?.toLowerCase()].filter(
        (t): t is string => Boolean(t && t !== "usdp")
      )
    )
  );

  return {
    id: strat.id,
    title: strat.title || `Strategy #${index + 1}`,
    description: strat.description || "Automated algorithmic trading strategy",
    author:
      strat.author ||
      (strat.walletAddress
        ? `@${strat.walletAddress.slice(0, 4)}...${strat.walletAddress.slice(-4)}`
        : "@treasol"),
    category,
    theme,
    tokens: tokenList.length > 0 ? tokenList : ["sol"],
    paperBalance: 500,
    returnUsd: 0,
    returnPercent: 0,
    thesis: strat.description,
    strategyParams: {
      venue,
      trigger: triggerStr,
      action: actionStr,
      leverage: `${action?.leverage || 1}x`,
      maxSlippage: `${((action?.maxSlippageBps || 50) / 100).toFixed(2)}%`,
      budget: `$${strat.riskLimits?.maxDailyBudgetUsd || 250} / day`,
    },
    cronStatus: strat.cronStatus,
    nextRunAt: strat.nextRunAt,
    executionCount: strat.executionCount,
    maxExecutions: strat.maxExecutions,
    sparklineData: [500, 502, 504, 503, 508, 512, 515],
  };
}

function App() {
  const { publicKey, connected: walletAdapterConnected, sendTransaction } = useWallet();
  const { connection } = useConnection();
  const pollarAuth = usePollarAuth();
  const { route, isWalletSecurity, tokenSymbol, navigate } = useAppRouter();
  const [selectedModel, setSelectedModel] = useState<string>("gpt-oss-120b");
  const [loadingAgents, setLoadingAgents] = useState<boolean>(true);
  const [treasolAgents, setTreasolAgents] = useState<AgentItem[]>([]);
  const [communityAgents, setCommunityAgents] = useState<AgentItem[]>([]);
  const [selectedAgent, setSelectedAgent] = useState<AgentItem | null>(null);
  const [drawerState, setDrawerState] = useState<{
    agent: AgentItem;
    messageId?: string;
    draftStatus?: "pending" | "confirmed" | "cancelled";
    strategyPreview?: StrategyPreview;
  } | null>(null);
  const [prompt, setPrompt] = useState("");
  const walletAdapterAddress = publicKey ? publicKey.toBase58() : "";
  const walletAddress = walletAdapterAddress || (pollarAuth.isAuthenticated ? pollarAuth.solanaAddress : "");
  const connected = Boolean(walletAddress) && (walletAdapterConnected || pollarAuth.isAuthenticated);
  const [walletBalance, setWalletBalance] = useState<WalletBalance | null>(null);
  const [agentWallet, setAgentWallet] = useState<AgentWalletInfo | null>(null);
  const [preview, setPreview] = useState<StrategyPreview | null>(null);
  const [paperTrades, setPaperTrades] = useState<PaperTrade[]>([]);
  const [drawerCronLogs, setDrawerCronLogs] = useState<CronTickLog[]>([]);
  const [permitActive, setPermitActive] = useState(false);
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("ask");
  const [onChainPermit, setOnChainPermit] = useState<OnChainPermitInfo | null>(null);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [toastNotification, setToastNotification] = useState<AppNotification | null>(null);
  const [securitySaving, setSecuritySaving] = useState(false);
  const [creditBalance, setCreditBalance] = useState<AiCreditBalance | null>(null);
  const [creditLoading, setCreditLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const toastTimerRef = useRef<number | null>(null);

  const makeWelcomeMsg = (): ChatMessage => ({
    id: `welcome-${Date.now()}`,
    sender: "treasol",
    text: "Welcome to Treasol! I'm your AI Trading Copilot on Solana.\n\nChat to inspect Pacifica prices/funding, execute direct trades via your embedded Wallet 1, or define scheduled/conditional strategies.",
    timestamp: "Just now",
  });

  const makeNewSession = (): ChatSession => ({
    id: `sess-${Date.now()}`,
    title: "New Chat",
    messages: [makeWelcomeMsg()],
    archived: false,
    updatedAt: new Date().toISOString(),
  });

  const [chatSessions, setChatSessions] = useState<ChatSession[]>(() => [makeNewSession()]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [messages, setMessages] = useState<ChatMessage[]>([makeWelcomeMsg()]);

  // Load saved chat sessions for connected wallet
  useEffect(() => {
    const storageKey = `treasol_chat_sessions_${walletAddress || "anon"}`;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed: ChatSession[] = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setChatSessions(parsed);
          const firstActive = parsed.find((s) => !s.archived) || parsed[0];
          setActiveSessionId(firstActive.id);
          setMessages(firstActive.messages);
          return;
        }
      }
    } catch {}
    const fresh = makeNewSession();
    setChatSessions([fresh]);
    setActiveSessionId(fresh.id);
    setMessages(fresh.messages);
  }, [walletAddress]);

  // Persist active chat messages into chatSessions + localStorage
  useEffect(() => {
    if (!activeSessionId) return;
    setChatSessions((prev) => {
      const firstUser = messages.find((m) => m.sender === "user");
      const updated = prev.map((s) => {
        if (s.id !== activeSessionId) return s;
        const autoTitle =
          s.title === "New Chat" && firstUser
            ? firstUser.text.slice(0, 32) + (firstUser.text.length > 32 ? "..." : "")
            : s.title;
        return {
          ...s,
          title: autoTitle,
          messages,
          updatedAt: new Date().toISOString(),
        };
      });
      try {
        localStorage.setItem(
          `treasol_chat_sessions_${walletAddress || "anon"}`,
          JSON.stringify(updated)
        );
      } catch {}
      return updated;
    });
  }, [messages, activeSessionId, walletAddress]);

  const handleNewSession = () => {
    const fresh = makeNewSession();
    setChatSessions((prev) => [fresh, ...prev]);
    setActiveSessionId(fresh.id);
    setMessages(fresh.messages);
  };

  const handleSelectSession = (sessionId: string) => {
    const found = chatSessions.find((s) => s.id === sessionId);
    if (!found) return;
    setActiveSessionId(found.id);
    setMessages(found.messages);
  };

  const handleRenameSession = (sessionId: string, title: string) => {
    setChatSessions((prev) => {
      const next = prev.map((s) => (s.id === sessionId ? { ...s, title } : s));
      try {
        localStorage.setItem(`treasol_chat_sessions_${walletAddress || "anon"}`, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const handleToggleArchiveSession = (sessionId: string) => {
    setChatSessions((prev) => {
      const next = prev.map((s) => (s.id === sessionId ? { ...s, archived: !s.archived } : s));
      try {
        localStorage.setItem(`treasol_chat_sessions_${walletAddress || "anon"}`, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const handleDeleteSession = (sessionId: string) => {
    setChatSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== sessionId);
      const next = remaining.length > 0 ? remaining : [makeNewSession()];
      if (activeSessionId === sessionId) {
        setActiveSessionId(next[0].id);
        setMessages(next[0].messages);
      }
      try {
        localStorage.setItem(`treasol_chat_sessions_${walletAddress || "anon"}`, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const mapBackendTrade = (t: any): PaperTrade => {
    const cleanType = String(t.type || "TRADE").toUpperCase().replace(/_/g, " ");
    const assetSym = String(t.asset || "SOL");
    return {
      id: t.id || `trade-${t.timestamp}`,
      timestamp: new Date(t.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      type: cleanType,
      pair: t.venue === "pacifica" ? `${assetSym}-PERP` : assetSym,
      price: Number(t.entryPrice ?? 0),
      amount: Number(t.amount ?? 0),
      venue: t.venue === "jupiter" ? "raydium" : t.venue || "raydium",
      pnlUsd: Number(t.pnlUsd ?? 0),
      pnlPercent: Number(t.pnlPercent ?? 0),
    };
  };

  const fetchPaperTradesForStrategy = async (strategyId: string) => {
    try {
      const res = await fetch(`${API_BASE}/strategy/${strategyId}/paper-trades`);
      if (res.ok) {
        const records = await res.json();
        if (Array.isArray(records)) {
          setPaperTrades(records.map(mapBackendTrade));
        }
      }
    } catch {
      // Keep existing trades if offline
    }
  };

  const fetchCronLogsForStrategy = async (strategyId: string) => {
    try {
      const res = await fetch(`${API_BASE}/strategy/${strategyId}/cron/logs`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.logs)) {
          setDrawerCronLogs(data.logs);
        }
      }
    } catch {
      // Ignore offline error
    }
  };

  const refreshAgentWallet = async (ownerAddr: string) => {
    try {
      const res = await fetch(`${API_BASE}/agent-wallet/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ownerAddress: ownerAddr }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.balance) {
          const bal: WalletBalance = {
            sol: data.balance.solBalance,
            usdc: data.balance.usdcBalance,
            isLiveRpc: data.balance.isLiveRpc,
          };
          setAgentWallet({
            ownerAddress: data.ownerAddress,
            agentAddress: data.agentAddress,
            label: data.label,
            shortTag: data.shortTag,
            isActive: data.isActive,
            isNew: data.isNew,
            balance: bal,
            splBalances: data.splBalances || null,
            pacificaAccount: data.pacificaAccount || null,
          });
          setWalletBalance(bal);
          return data;
        }
      }
    } catch {}
    return null;
  };

  useEffect(() => {
    async function loadBackendData() {
      if (!walletAddress) {
        setWalletBalance(null);
        setAgentWallet(null);
        setOnChainPermit(null);
        setPermitActive(false);
        setNotifications([]);
        setUnreadCount(0);
        setCreditBalance(null);
        setCreditLoading(false);
        setLoadingAgents(false);
        return;
      }
      setLoadingAgents(true);
      setCreditLoading(true);
      try {
        const [stratRes, agentData] = await Promise.all([
          fetch(`${API_BASE}/strategy/list`),
          refreshAgentWallet(walletAddress),
        ]);

        if (stratRes.ok) {
          const strats = await stratRes.json();
          if (Array.isArray(strats)) {
            const liveAgents = strats.map((s, idx) => mapStrategyToAgent(s, idx));
            const treasolList = liveAgents.filter((a) => a.category !== "community");
            const communityList = liveAgents.filter((a) => a.category === "community");
            setTreasolAgents(treasolList);
            setCommunityAgents(communityList);
            if (liveAgents.length > 0) {
              setSelectedAgent(treasolList[0] || liveAgents[0]);
              fetchPaperTradesForStrategy((treasolList[0] || liveAgents[0]).id);
              fetchCronLogsForStrategy((treasolList[0] || liveAgents[0]).id);
            } else {
              setSelectedAgent(null);
              setPaperTrades([]);
              setDrawerCronLogs([]);
            }
          }
        }

        // Fetch Security & on-chain permit status + notifications + AI Credits
        try {
          const [permitRes, notifRes, creditRes] = await Promise.all([
            fetch(`${API_BASE}/permit/${walletAddress}`),
            fetch(`${API_BASE}/notifications?walletAddress=${encodeURIComponent(walletAddress)}`),
            fetch(`${API_BASE}/credits/${encodeURIComponent(walletAddress)}`),
          ]);
          if (permitRes.ok) {
            const permitData = await permitRes.json();
            if (permitData.success) {
              setOnChainPermit(permitData);
              setPermitActive(Boolean(permitData.exists && permitData.isActive));
              setExecutionMode(permitData.executionMode === "auto" ? "auto" : "ask");
            }
          }
          if (notifRes.ok) {
            const notifData = await notifRes.json();
            if (Array.isArray(notifData.notifications)) {
              setNotifications(notifData.notifications);
              setUnreadCount(Number(notifData.unreadCount) || 0);
            }
          }
          if (creditRes.ok) {
            const creditData = await creditRes.json();
            if (creditData.success) {
              setCreditBalance(creditData);
            }
          }
        } catch {
          setOnChainPermit(null);
          setPermitActive(false);
        } finally {
          setCreditLoading(false);
        }
      } catch {
        setWalletBalance({ sol: 0, usdc: 0, isLiveRpc: false });
      } finally {
        setLoadingAgents(false);
      }
    }

    loadBackendData();
  }, [walletAddress]);

  const handleAgentWalletChange = (nextWallet: AgentWalletInfo) => {
    setAgentWallet(nextWallet);
    if (nextWallet.balance) {
      setWalletBalance(nextWallet.balance);
    }
  };

  const showToast = (notif: AppNotification) => {
    setToastNotification(notif);
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastNotification(null);
    }, 4500);
  };

  // Real-time SSE stream for strategy status transitions & deduplicated execution notifications
  useEffect(() => {
    if (!connected) return;
    const source = new EventSource(`${API_BASE}/events`);

    const onStrategyStatus = (ev: MessageEvent) => {
      try {
        const data = JSON.parse(ev.data);
        const patchStatus = (prev: AgentItem[]) =>
          prev.map((a) =>
            a.id === data.strategyId
              ? {
                  ...a,
                  cronStatus: data.status,
                  nextRunAt: data.nextRunAt,
                  executionCount: data.executionCount ?? a.executionCount,
                }
              : a
          );
        setTreasolAgents(patchStatus);
        setCommunityAgents(patchStatus);
        setDrawerState((prev) =>
          prev && prev.agent.id === data.strategyId
            ? {
                ...prev,
                agent: {
                  ...prev.agent,
                  cronStatus: data.status,
                  nextRunAt: data.nextRunAt,
                  executionCount: data.executionCount ?? prev.agent.executionCount,
                },
              }
            : prev
        );
        if (data.status === "failed" || data.status === "completed") {
          setIsRunning(false);
        } else if (data.status === "active" || data.status === "executing") {
          setIsRunning(true);
        }
        if (drawerState?.agent?.id === data.strategyId) {
          fetchCronLogsForStrategy(data.strategyId);
          fetchPaperTradesForStrategy(data.strategyId);
        }
        if (data.status === "active" || data.status === "completed" || data.status === "failed") {
          if (walletAddress) refreshAgentWallet(walletAddress);
        }
      } catch {}
    };

    const onNotification = (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(ev.data);
        const notif: AppNotification | undefined = payload?.notification;
        if (!notif) return;
        setNotifications((prev) => {
          if (prev.some((x) => x.id === notif.id)) return prev;
          return [notif, ...prev].slice(0, 60);
        });
        setUnreadCount((c) => c + 1);
        showToast(notif);
        if (notif.status === "executed" && walletAddress) {
          refreshAgentWallet(walletAddress);
        }
        if (drawerState?.agent?.id === notif.strategyId) {
          fetchCronLogsForStrategy(notif.strategyId);
          fetchPaperTradesForStrategy(notif.strategyId);
        }
      } catch {}
    };

    source.addEventListener("strategy_status", onStrategyStatus);
    source.addEventListener("notification", onNotification);

    return () => {
      source.removeEventListener("strategy_status", onStrategyStatus);
      source.removeEventListener("notification", onNotification);
      source.close();
    };
  }, [connected, walletAddress, drawerState?.agent?.id]);

  const handleMarkAllNotificationsRead = async () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    setUnreadCount(0);
    try {
      await fetch(`${API_BASE}/notifications/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ walletAddress }),
      });
    } catch {}
  };

  const handleChangeExecutionMode = async (mode: ExecutionMode) => {
    setExecutionMode(mode);
    if (!walletAddress) return;
    try {
      const res = await fetch(`${API_BASE}/security/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ walletAddress, mode }),
      });
      if (res.ok) {
        const data = await res.json();
        setExecutionMode(data.executionMode === "auto" ? "auto" : "ask");
      }
    } catch {}
  };

  const handlePurchaseCredits = async (
    creditsCount: number,
    paymentSource: "agent_wallet" | "main_wallet",
    paymentAsset: "SOL" | "USDC" | "dUSDC" = "SOL"
  ): Promise<{ purchase: CreditPurchaseRecord; credits: AiCreditBalance }> => {
    if (!walletAddress) {
      throw new Error("Connect a wallet or Pollar session first.");
    }
    const cleanCredits = Math.min(50_000, Math.max(10, Math.round(creditsCount)));
    const priceSol = Number((cleanCredits * 0.0002).toFixed(6));
    const priceUsd = Number((cleanCredits * 0.02).toFixed(2));

    if (paymentSource === "agent_wallet") {
      const res = await fetch(`${API_BASE}/credits/purchase-agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ownerAddress: walletAddress,
          credits: cleanCredits,
          paymentAsset,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to pay AI credits with Agent Wallet ${paymentAsset}`);
      }
      setCreditBalance(data.credits);
      refreshAgentWallet(walletAddress);
      return { purchase: data.purchase, credits: data.credits };
    }

    const activeAccount =
      creditBalance ||
      (await fetch(`${API_BASE}/credits/${encodeURIComponent(walletAddress)}`).then((r) => r.json()));
    const treasury = activeAccount.treasuryAddress;
    if (!treasury) {
      throw new Error("Treasury address unavailable");
    }

    let txSignature = "";

    if (paymentAsset === "SOL") {
      const lamports = Math.round(priceSol * LAMPORTS_PER_SOL);
      if (walletAdapterConnected && publicKey && sendTransaction) {
        const tx = new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: publicKey,
            toPubkey: new PublicKey(treasury),
            lamports,
          })
        );
        txSignature = await sendTransaction(tx, connection);
        await connection.confirmTransaction(txSignature, "confirmed");
      } else if (pollarAuth.isAuthenticated && pollarAuth.sendPayment) {
        const outcome = await pollarAuth.sendPayment({
          chain: "SOLANA",
          destination: treasury,
          amount: String(lamports),
        });
        if (outcome.status === "error") {
          throw new Error(outcome.details || outcome.message || "Pollar SOL payment failed");
        }
        if (outcome.status === "cosign_pending") {
          throw new Error("Payment requires Pollar cosign approval.");
        }
        txSignature = outcome.hash || "";
      } else {
        throw new Error("Main wallet signer is unavailable for native SOL transfer.");
      }
    } else {
      const mintAddress = DEVNET_SPL_MINTS[paymentAsset];
      const atomicAmount = BigInt(Math.round(priceUsd * 1_000_000));

      if (walletAdapterConnected && publicKey && sendTransaction) {
        const mintPubkey = new PublicKey(mintAddress);
        const treasuryPubkey = new PublicKey(treasury);
        const sourceAta = deriveSplAta(mintPubkey, publicKey);
        const treasuryAta = deriveSplAta(mintPubkey, treasuryPubkey);

        const [sourceAtaInfo, treasuryAtaInfo] = await Promise.all([
          connection.getAccountInfo(sourceAta),
          connection.getAccountInfo(treasuryAta),
        ]);
        if (!sourceAtaInfo) {
          throw new Error(`No ${paymentAsset} token account found in connected main wallet.`);
        }

        const tx = new Transaction();
        if (!treasuryAtaInfo) {
          tx.add(createAtaIdempotentIx(publicKey, treasuryAta, treasuryPubkey, mintPubkey));
        }
        tx.add(createSplTransferIx(sourceAta, treasuryAta, publicKey, atomicAmount));
        txSignature = await sendTransaction(tx, connection);
        await connection.confirmTransaction(txSignature, "confirmed");
      } else if (pollarAuth.isAuthenticated && pollarAuth.sendPayment) {
        const outcome = await pollarAuth.sendPayment({
          chain: "SOLANA",
          destination: treasury,
          amount: atomicAmount.toString(),
          mint: mintAddress,
        });
        if (outcome.status === "error") {
          throw new Error(outcome.details || outcome.message || `Pollar ${paymentAsset} payment failed`);
        }
        if (outcome.status === "cosign_pending") {
          throw new Error("Payment requires Pollar cosign approval.");
        }
        txSignature = outcome.hash || "";
      } else {
        throw new Error(`Main wallet signer is unavailable for ${paymentAsset} SPL transfer.`);
      }
    }

    if (!txSignature) {
      throw new Error("No transaction signature returned from wallet.");
    }

    const verifyRes = await fetch(`${API_BASE}/credits/verify-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ownerAddress: walletAddress,
        txSignature,
        credits: cleanCredits,
        paymentAsset,
      }),
    });
    const verifyData = await verifyRes.json();
    if (!verifyRes.ok || !verifyData.success) {
      throw new Error(verifyData.error || `Failed to verify ${paymentAsset} payment on-chain`);
    }
    setCreditBalance(verifyData.credits);
    return { purchase: verifyData.purchase, credits: verifyData.credits };
  };

  const handleApprovePendingAction = async (messageId: string, action: PendingTradeAction) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId
          ? {
              ...m,
              pendingActions: m.pendingActions?.map((a) =>
                a.id === action.id ? { ...a, status: "executing" } : a
              ),
            }
          : m
      )
    );
    try {
      if (action.tool === "buy_ai_credits") {
        const creditQty = Number(action.args?.credits || 50);
        const source: "agent_wallet" | "main_wallet" =
          action.args?.paymentSource === "main_wallet" ? "main_wallet" : "agent_wallet";
        const rawAsset = action.args?.paymentAsset;
        const paymentAsset: "SOL" | "USDC" | "dUSDC" =
          rawAsset === "USDC" || rawAsset === "dUSDC" ? rawAsset : "SOL";
        const { purchase, credits } = await handlePurchaseCredits(creditQty, source, paymentAsset);
        const paidLabel =
          (purchase.paymentAsset || paymentAsset) === "SOL"
            ? `${purchase.amountSol} SOL`
            : `${purchase.amountToken ?? Number((creditQty * 0.02).toFixed(2))} ${purchase.paymentAsset || paymentAsset}`;
        const execReplyMsg: ChatMessage = {
          id: `exec-res-${Date.now()}`,
          sender: "treasol",
          text: `Top-up **+${purchase.credits} AI Credits** (${paidLabel}) berhasil.\n- Saldo AI Credits sekarang: **${credits.credits} cr**\n- Tx: \`${purchase.txSignature}\`\n- Explorer: ${purchase.explorerUrl}`,
          timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        };
        setMessages((prev) => [
          ...prev.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  pendingActions: m.pendingActions?.map((a) =>
                    a.id === action.id
                      ? { ...a, status: "executed" as const, explorerUrl: purchase.explorerUrl }
                      : a
                  ),
                }
              : m
          ),
          execReplyMsg,
        ]);
        return;
      }

      const res = await fetch(`${API_BASE}/mcp/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: action.tool,
          arguments: action.args,
          walletAddress,
        }),
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Order execution failed");
      }
      const replyText =
        typeof data.reply === "string" && data.reply.trim()
          ? data.reply
          : `Eksekusi **${action.summary}** selesai (${data.result?.mode || "live"}).${data.result?.txSignature ? `\n- Tx: \`${data.result.txSignature}\`` : ""}${data.result?.explorerUrl ? `\n- Explorer: ${data.result.explorerUrl}` : ""}`;
      const execReplyMsg: ChatMessage = {
        id: `exec-res-${Date.now()}`,
        sender: "treasol",
        text: replyText,
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        toolCalls: [data],
        provenance: data.result?.provenance,
      };
      setMessages((prev) => [
        ...prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                pendingActions: m.pendingActions?.map((a) =>
                  a.id === action.id
                    ? { ...a, status: "executed" as const, explorerUrl: data.result?.explorerUrl }
                    : a
                ),
              }
            : m
        ),
        execReplyMsg,
      ]);
      if (walletAddress) refreshAgentWallet(walletAddress);
    } catch (err: any) {
      const errMsg = err?.message || "Order execution failed";
      const errReplyMsg: ChatMessage = {
        id: `exec-err-${Date.now()}`,
        sender: "treasol",
        text: `Eksekusi **${action.summary}** gagal: ${errMsg}`,
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      };
      setMessages((prev) => [
        ...prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                pendingActions: m.pendingActions?.map((a) =>
                  a.id === action.id ? { ...a, status: "failed" as const, error: errMsg } : a
                ),
              }
            : m
        ),
        errReplyMsg,
      ]);
    }
  };

  const handleCancelPendingAction = (messageId: string, actionId: string) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId
          ? {
              ...m,
              pendingActions: m.pendingActions?.map((a) =>
                a.id === actionId ? { ...a, status: "cancelled" } : a
              ),
            }
          : m
      )
    );
  };

  const handleSaveSecuritySettings = async (settings: { dailyBudgetUsd: number; slippageBps: number }) => {
    if (!walletAddress) {
      throw new Error("Connect a wallet or sign in via Pollar before updating security limits.");
    }
    setSecuritySaving(true);
    try {
      const res = await fetch(`${API_BASE}/permit/grant`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          walletAddress,
          maxSpendUsd: settings.dailyBudgetUsd,
          dailyBudgetUsd: settings.dailyBudgetUsd,
          slippageBps: settings.slippageBps,
        }),
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to save security settings");
      }
      setPermitActive(true);
      setOnChainPermit({
        exists: true,
        programId: PROGRAM_ID,
        pdaAddress: data.pdaAddress,
        isActive: true,
        maxSpendPerTradeUsd: data.maxSpendPerTradeUsd ?? settings.dailyBudgetUsd,
        maxDailyBudgetUsd: data.maxDailyBudgetUsd ?? settings.dailyBudgetUsd,
        spentTodayUsd: data.spentTodayUsd ?? 0,
        maxSlippageBps: data.maxSlippageBps ?? settings.slippageBps,
        explorerUrl: data.explorerUrl,
      });
    } finally {
      setSecuritySaving(false);
    }
  };

  const handleRevokeSecurity = async () => {
    if (!walletAddress) {
      throw new Error("Connect a wallet or sign in via Pollar before revoking security limits.");
    }
    setSecuritySaving(true);
    try {
      const res = await fetch(`${API_BASE}/permit/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ walletAddress }),
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to disable security");
      }
      setPermitActive(false);
      setOnChainPermit((prev) =>
        prev
          ? { ...prev, isActive: false }
          : {
              exists: true,
              programId: PROGRAM_ID,
              pdaAddress: data.pdaAddress,
              isActive: false,
              maxDailyBudgetUsd: 200,
              maxSlippageBps: 50,
              spentTodayUsd: 0,
              explorerUrl: data.explorerUrl,
            }
      );
    } finally {
      setSecuritySaving(false);
    }
  };

  const handleSendMessage = async (msgText: string) => {
    const textToSend = msgText.trim();
    if (!textToSend || loading) return;

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      sender: "user",
      text: textToSend,
      timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    };

    setMessages((prev) => [...prev, userMsg]);
    setPrompt("");
    setLoading(true);

    try {
      const historyPayload = messages.slice(-10).map((m) => ({
        role: m.sender === "user" ? "user" : "model",
        text: m.text,
        content: m.text,
      }));

      const res = await fetch(`${API_BASE}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: textToSend,
          history: historyPayload,
          walletAddress,
          model: selectedModel,
          executionMode,
        }),
      });

      if (res.status === 402) {
        const data = await res.json().catch(() => null);
        if (data?.credits) setCreditBalance(data.credits);
        const starterPkg = (Array.isArray(data?.packages) ? data.packages[0] : null) || {
          id: "starter",
          credits: 50,
          priceSol: 0.01,
        };
        const quickTopup: PendingTradeAction = {
          id: `act-credit-${Date.now()}`,
          tool: "buy_ai_credits",
          args: {
            ownerAddress: walletAddress,
            packageId: starterPkg.id,
            credits: starterPkg.credits,
            amountSol: starterPkg.priceSol,
            paymentSource: "agent_wallet",
          },
          summary: `TOP UP +${starterPkg.credits} AI Credits (${starterPkg.priceSol} SOL · Agent Wallet)`,
          inputToken: "SOL",
          outputToken: `${starterPkg.credits} CR`,
          amountLabel: `${starterPkg.priceSol} SOL -> ${starterPkg.credits} Credits`,
          slippageBps: 0,
          status: "pending",
        };
        const lowCreditMsg: ChatMessage = {
          id: `credit-empty-${Date.now()}`,
          sender: "treasol",
          text: `${data?.error || "Saldo AI Credit Anda habis."} Klik **Approve & Pay SOL** di bawah untuk isi **+${starterPkg.credits} AI Credits** (${starterPkg.priceSol} SOL), atau klik badge **Credits** di bar input untuk pilih paket & sumber wallet lain.`,
          timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
          pendingActions: [quickTopup],
        };
        setMessages((prev) => [...prev, lowCreditMsg]);
        return;
      }

      if (res.ok) {
        const data = await res.json();
        if (data.credits) setCreditBalance(data.credits);
        let attachedPreview: StrategyPreview | undefined = undefined;

        if (data.hasStrategy && data.strategy) {
          const strat = data.strategy;
          const trigger = strat.triggers?.[0];
          const exitTrigger = strat.exitTriggers?.[0];
          const action = strat.actions?.[0];
          attachedPreview = {
            id: strat.id,
            trigger: trigger
              ? trigger.type === "schedule"
                ? `Every ${strat.intervalSeconds || 60}s${strat.maxExecutions ? ` (max ${strat.maxExecutions}x)` : ""}`
                : `${trigger.targetAsset} ${trigger.type.replace(/_/g, " ")} ${trigger.operator} ${trigger.value}${trigger.type === "funding_rate" ? "%" : " USD"}`
              : "SOL funding rate <= -0.05%",
            exitTrigger: exitTrigger
              ? `${exitTrigger.targetAsset} ${exitTrigger.type.replace(/_/g, " ")} ${exitTrigger.operator} ${exitTrigger.value}${exitTrigger.type === "funding_rate" ? "%" : " USD"}`
              : undefined,
            action: formatStrategyActionLabel(action, "PERP LONG 50 USDC", false),
            venue: formatStrategyVenueLabel(action, "Raydium DEX"),
            leverage: `${action?.leverage || 1}x`,
            slippage: `${((action?.maxSlippageBps || 50) / 100).toFixed(2)}% cap`,
            dailyBudget: `$${strat.riskLimits?.maxDailyBudgetUsd || 500}`,
            cronStatus: strat.cronStatus || "paused",
            rawStrategy: strat,
          };

          setPreview(attachedPreview);
        }

        const confirmedToolProvenance = Array.isArray(data.toolCalls)
          ? [...data.toolCalls]
              .reverse()
              .find((tc: any) => tc?.result?.provenance?.onChainStatus === "confirmed")
              ?.result?.provenance
          : undefined;

        const isDraftStrategy =
          Array.isArray(data.toolCalls) &&
          data.toolCalls.some(
            (tc: { tool?: string; result?: { isDraft?: boolean } } | null | undefined) =>
              tc?.tool === "create_automated_strategy" && tc?.result?.isDraft === true
          );

        const aiMsg: ChatMessage = {
          id: `ai-${Date.now()}`,
          sender: "treasol",
          text: data.reply || "Strategy formulated.",
          timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
          strategy: attachedPreview,
          strategyStatus: attachedPreview
            ? !isDraftStrategy && attachedPreview.cronStatus === "active"
              ? "confirmed"
              : "pending"
            : undefined,
          pendingActions: Array.isArray(data.pendingActions)
            ? data.pendingActions.map((a: PendingTradeAction) => ({ ...a, status: "pending" }))
            : undefined,
          toolCalls: Array.isArray(data.toolCalls) ? data.toolCalls : undefined,
          provenance: confirmedToolProvenance || data.provenance,
        };

        setMessages((prev) => [...prev, aiMsg]);

        if (attachedPreview && !isDraftStrategy && attachedPreview.cronStatus === "active" && data.strategy) {
          const autoAgent = mapStrategyToAgent(data.strategy, treasolAgents.length);
          setTreasolAgents((prev) => [autoAgent, ...prev]);
        }

        if (Array.isArray(data.toolCalls) && data.toolCalls.some((t: any) => t.category === "tx") && walletAddress) {
          refreshAgentWallet(walletAddress);
        }

        return;
      }
      throw new Error("Chat response failed");
    } catch {
      const errorMsg: ChatMessage = {
        id: `err-${Date.now()}`,
        sender: "treasol",
        text: "Maaf, terjadi kendala saat menghubungkan ke Treasol AI. Silakan coba kembali atau gunakan prompt shortcut di atas.",
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      };
      setMessages((prev) => [...prev, errorMsg]);
    } finally {
      setLoading(false);
    }
  };

  const handleClearChat = () => {
    setMessages([
      {
        id: `welcome-${Date.now()}`,
        sender: "treasol",
        text: "Conversation reset. How can Treasol help you trade on Solana today?",
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      },
    ]);
  };

  const buildAgentFromPreview = (stratPreview: StrategyPreview): AgentItem => {
    if (stratPreview.rawStrategy) {
      return mapStrategyToAgent(stratPreview.rawStrategy, treasolAgents.length);
    }
    return {
      id: stratPreview.id,
      title: "AI Custom Strategy",
      description: stratPreview.trigger,
      category: "treasol",
      theme: "amber",
      tokens: ["sol", "usdc"],
      paperBalance: 2500,
      returnUsd: 0,
      returnPercent: 0,
      thesis: stratPreview.exitTrigger
        ? `${stratPreview.action} | Exit: ${stratPreview.exitTrigger}`
        : stratPreview.action,
      strategyParams: {
        venue: stratPreview.venue,
        trigger: stratPreview.trigger,
        action: stratPreview.action,
        leverage: stratPreview.leverage,
        maxSlippage: stratPreview.slippage,
        budget: stratPreview.dailyBudget,
      },
      sparklineData: [2000, 2050, 2100, 2200, 2350, 2500],
    };
  };

  const handleOpenStrategyDrawer = (
    stratPreview: StrategyPreview,
    messageId: string,
    status: "pending" | "confirmed" | "cancelled" = "pending"
  ) => {
    const existing = treasolAgents.find((a) => a.id === stratPreview.id);
    const agentObj = existing || buildAgentFromPreview(stratPreview);
    setSelectedAgent(agentObj);
    fetchPaperTradesForStrategy(agentObj.id);
    fetchCronLogsForStrategy(agentObj.id);
    setDrawerState({
      agent: agentObj,
      messageId,
      draftStatus: status,
      strategyPreview: stratPreview,
    });
  };

  const handleConfirmStrategy = async (messageId: string, stratPreview: StrategyPreview) => {
    setLoading(true);
    try {
      let savedStrat = stratPreview.rawStrategy;
      if (savedStrat) {
        const res = await fetch(`${API_BASE}/strategy/confirm`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ strategy: savedStrat, activateCron: true }),
        });
        if (res.ok) {
          const json = await res.json();
          if (json.success && json.strategy) {
            savedStrat = json.strategy;
          }
        }
      }

      const confirmedAgent = savedStrat
        ? mapStrategyToAgent(savedStrat, treasolAgents.length)
        : buildAgentFromPreview(stratPreview);

      setTreasolAgents((prev) =>
        prev.some((a) => a.id === confirmedAgent.id) ? prev : [confirmedAgent, ...prev]
      );
      setCommunityAgents((prev) =>
        prev.some((a) => a.id === confirmedAgent.id) ? prev : [confirmedAgent, ...prev]
      );
      setSelectedAgent(confirmedAgent);
      setMessages((prev) => [
        ...prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                strategyStatus: "confirmed" as const,
                strategy: m.strategy
                  ? { ...m.strategy, cronStatus: "active" as const, rawStrategy: savedStrat }
                  : undefined,
              }
            : m
        ),
        {
          id: `strat-confirm-${Date.now()}`,
          sender: "treasol",
          text: `Strategi **${confirmedAgent.title}** berhasil disimpan dan cronjob diaktifkan di **${confirmedAgent.strategyParams.venue}** (${confirmedAgent.strategyParams.trigger}).`,
          timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        },
      ]);
      setDrawerState((prev) =>
        prev && prev.messageId === messageId
          ? { ...prev, agent: confirmedAgent, draftStatus: "confirmed" }
          : prev
      );
    } finally {
      setLoading(false);
    }
  };

  const handleCancelStrategy = (messageId: string) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, strategyStatus: "cancelled" } : m))
    );
    setDrawerState((prev) => (prev && prev.messageId === messageId ? null : prev));
  };

  const handleDeployFromChat = async (stratPreview: StrategyPreview) => {
    let targetAgent = treasolAgents.find((a) => a.id === stratPreview.id);
    if (!targetAgent) {
      targetAgent = buildAgentFromPreview(stratPreview);
      setTreasolAgents((prev) => [targetAgent!, ...prev]);
    }
    setSelectedAgent(targetAgent);
    await handleStartAgent(targetAgent);
  };

  const handleSelectShortcut = (shortcut: PromptShortcut) => {
    setPrompt(shortcut.prompt);
    handleSendMessage(shortcut.prompt);
  };

  const handleParsePrompt = (p?: string) => {
    handleSendMessage(p || prompt);
  };

  const handleStartAgent = async (agent: AgentItem) => {
    if (isRunning) {
      setIsRunning(false);
      await fetch(`${API_BASE}/strategy/${agent.id}/cron/stop`, { method: "POST" }).catch(() => {});
      await fetchCronLogsForStrategy(agent.id);
      return;
    }

    setIsRunning(true);

    try {
      const startBody = JSON.stringify({ walletAddress });
      await fetch(`${API_BASE}/strategy/${agent.id}/cron/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: startBody,
      }).catch(() => {});
      const tickRes = await fetch(`${API_BASE}/strategy/${agent.id}/cron/tick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: startBody,
      });
      if (tickRes.ok) {
        const tickData = await tickRes.json();
        const log: CronTickLog | undefined = tickData.log;
        if (log && (log.status === "failed" || log.error)) {
          setIsRunning(false);
        } else if (log?.status === "executed" && walletAddress) {
          refreshAgentWallet(walletAddress);
        }
        if (tickData.strategy) {
          const updatedStrat = mapStrategyToAgent(tickData.strategy, 0);
          const mergeStrat = (prev: AgentItem[]) =>
            prev.map((a) => (a.id === agent.id ? { ...a, ...updatedStrat, theme: a.theme } : a));
          setTreasolAgents(mergeStrat);
          setCommunityAgents(mergeStrat);
          setDrawerState((prev) =>
            prev && prev.agent.id === agent.id
              ? { ...prev, agent: { ...prev.agent, ...updatedStrat, theme: prev.agent.theme } }
              : prev
          );
        }
        await Promise.all([
          fetchPaperTradesForStrategy(agent.id),
          fetchCronLogsForStrategy(agent.id),
        ]);
        return;
      }
    } catch {
      setIsRunning(false);
    }
  };

  const handleSelectAgent = (agent: AgentItem) => {
    setSelectedAgent(agent);
    fetchPaperTradesForStrategy(agent.id);
    fetchCronLogsForStrategy(agent.id);
    setDrawerState({ agent, draftStatus: "confirmed" });
  };

  return (
    <div className="treasol-app-layout">
      {/* Top Navbar with route links, notifications & live Balance */}
      <Navbar
        activeRoute={route}
        onNavigate={navigate}
        balance={walletBalance}
        agentWallet={agentWallet}
        onChainPermit={onChainPermit}
        permitActive={permitActive}
        notifications={notifications}
        unreadCount={unreadCount}
        onMarkAllNotificationsRead={handleMarkAllNotificationsRead}
        toastNotification={toastNotification}
        onDismissToast={() => setToastNotification(null)}
        pollarAuth={pollarAuth}
      />

      {!connected ? (
        <HeroGateView pollarAuth={pollarAuth} />
      ) : (
        /* Main Split Layout */
        <div className="treasol-body">
          {/* Left Sidebar */}
          <LeftSidebar
            shortcuts={MOCK_SHORTCUTS}
            currentPrompt={prompt}
            onPromptChange={setPrompt}
            onSubmitMessage={handleSendMessage}
            onSelectShortcut={handleSelectShortcut}
            onWhatCanDoClick={() => {
              handleSendMessage("Explain automated funding rate arbitrage and trading agents on Solana");
            }}
            loading={loading}
            messages={messages}
            onClearChat={handleClearChat}
            onDeployStrategy={handleDeployFromChat}
            onOpenStrategyDrawer={handleOpenStrategyDrawer}
            onConfirmStrategy={handleConfirmStrategy}
            onCancelStrategy={handleCancelStrategy}
            onApproveAction={handleApprovePendingAction}
            onCancelAction={handleCancelPendingAction}
            executionMode={executionMode}
            onChangeExecutionMode={handleChangeExecutionMode}
            selectedModel={selectedModel}
            onSelectModel={setSelectedModel}
            creditBalance={creditBalance}
            creditLoading={creditLoading}
            agentSolBalance={agentWallet?.balance?.sol ?? walletBalance?.sol ?? 0}
            agentSplBalances={agentWallet?.splBalances ?? null}
            canUseMainWallet={Boolean(walletAdapterConnected || (pollarAuth.isAuthenticated && pollarAuth.sendPayment))}
            onPurchaseCredits={handlePurchaseCredits}
            sessions={chatSessions}
            activeSessionId={activeSessionId}
            onSelectSession={handleSelectSession}
            onNewSession={handleNewSession}
            onRenameSession={handleRenameSession}
            onToggleArchiveSession={handleToggleArchiveSession}
            onDeleteSession={handleDeleteSession}
            strategyPreview={preview}
          />

          {/* Center / Main Viewport */}
          <main className="treasol-main-viewport">
            <MainViewport
              route={route}
              isWalletSecurity={isWalletSecurity}
              tokenSymbol={tokenSymbol}
              navigate={navigate}
              mainWalletAddress={walletAddress}
              agentWallet={agentWallet}
              onAgentWalletChange={handleAgentWalletChange}
              permitActive={permitActive}
              executionMode={executionMode}
              onChangeExecutionMode={handleChangeExecutionMode}
              onChainPermit={onChainPermit}
              paperTrades={paperTrades}
              onRefreshWallet={() => walletAddress && refreshAgentWallet(walletAddress)}
              onSendPrompt={(p) => {
                setPrompt(p);
                handleSendMessage(p);
              }}
              onSaveSecuritySettings={handleSaveSecuritySettings}
              onRevokeSecurity={handleRevokeSecurity}
              securitySaving={securitySaving}
              loadingAgents={loadingAgents}
              treasolAgents={treasolAgents}
              communityAgents={communityAgents}
              selectedAgent={selectedAgent}
              onSelectAgent={handleSelectAgent}
              onBuildYourOwnClick={() => {
                // TODO
                setPrompt("Build custom agent:");
                handleParsePrompt("Build custom agent:");
              }}
            />
          </main>

          {/* Floating Agent / Strategy Detail Drawer */}
          {drawerState && (
            <div className="agent-detail-backdrop" onClick={() => setDrawerState(null)}>
              <div className="agent-detail-floating-wrap" onClick={(e) => e.stopPropagation()}>
                <AgentDetailPanel
                  agent={drawerState.agent}
                  onClose={() => setDrawerState(null)}
                  onStartAgent={handleStartAgent}
                  isRunning={isRunning}
                  paperTrades={paperTrades}
                  cronLogs={drawerCronLogs}
                  draftStatus={drawerState.draftStatus}
                  onConfirmDraft={
                    drawerState.messageId && drawerState.strategyPreview
                      ? () => handleConfirmStrategy(drawerState.messageId!, drawerState.strategyPreview!)
                      : undefined
                  }
                  onCancelDraft={
                    drawerState.messageId
                      ? () => handleCancelStrategy(drawerState.messageId!)
                      : undefined
                  }
                />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function Root() {
  const endpoint = useMemo(() => clusterApiUrl("devnet"), []);

  return (
    <PollarAuthBridge>
      <ConnectionProvider endpoint={endpoint}>
        <WalletProvider wallets={[]} autoConnect>
          <WalletModalProvider>
            <App />
          </WalletModalProvider>
        </WalletProvider>
      </ConnectionProvider>
    </PollarAuthBridge>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Root />);
