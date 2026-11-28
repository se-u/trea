import React, { useState, useEffect, useCallback, useRef } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { MetalFx } from "metal-fx";
import { AgentWalletInfo, ExecutionMode, OnChainPermitInfo, OpenPositionDetail, PaperTrade } from "../types";
import { useNowMs, formatWillRunIn } from "../hooks/useCountdown";
import { usePollarAuth } from "./PollarAuthBridge";
import { DEVNET_SPL_MINTS } from "../config";
import {
  CopyIcon,
  CheckIcon,
  SwapArrowsIcon,
  ShieldIcon,
  PlusIcon,
  RefreshIcon,
  SendIcon,
  DepositIcon,
  InfoIcon,
  WalletIcon,
  CloseIcon,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  EditIcon,
  TrashIcon,
  CheckCircleIcon,
  XCircleIcon,
  ClockIcon,
  ArrowRightIcon,
  SolanaMark,
  TokenBadge,
} from "./Icons";

const API_BASE = "http://localhost:3001";

type WalletBottomTab = "strategies" | "positions" | "activity" | "logs" | "security";

interface AgentWalletViewProps {
  mainWalletAddress: string;
  agentWallet: AgentWalletInfo | null;
  onAgentWalletChange?: (wallet: AgentWalletInfo) => void;
  permitActive: boolean;
  executionMode: ExecutionMode;
  onChangeExecutionMode: (mode: ExecutionMode) => void;
  onChainPermit?: OnChainPermitInfo | null;
  initialBottomTab?: WalletBottomTab;
  paperTrades: PaperTrade[];
  onSaveSecuritySettings: (settings: { dailyBudgetUsd: number; slippageBps: number }) => Promise<void>;
  onRevokeSecurity: () => Promise<void>;
  securitySaving?: boolean;
  onSendPrompt: (prompt: string) => void;
  onRefreshWallet: () => void;
  onOpenToken?: (symbol: string) => void;
}

interface BackendStrategy {
  id: string;
  title: string;
  description: string;
  walletAddress: string;
  isLive: boolean;
  cronStatus?: "active" | "paused" | "completed" | "failed" | "executing";
  nextRunAt?: string;
  maxExecutions?: number;
  positionState?: "idle" | "entered";
  executionCount?: number;
  triggers: Array<{
    type: string;
    targetAsset: string;
    operator: string;
    value: number;
  }>;
  exitTriggers?: Array<{
    type: string;
    targetAsset: string;
    operator: string;
    value: number;
  }>;
  actions: Array<{
    type: string;
    amount: number;
    inputToken: string;
    outputToken: string;
    leverage: number;
    venue: string;
  }>;
}

type OpenPosition = OpenPositionDetail;

interface CronLogItem {
  timestamp: string;
  strategyId: string;
  strategyTitle: string;
  phase: string;
  metric: string;
  observedValue: number;
  targetValue: number;
  triggered: boolean;
  status?: string;
  actionTaken: string;
  error?: string;
}

const DAILY_LIMIT_PRESETS = [50, 200, 500, 1000];
const SLIPPAGE_PCT_PRESETS = [0.3, 0.5, 1.0, 2.0];

type TransferAsset = "SOL" | "USDC" | "dUSDC" | "dRAY" | "USDP";

interface TransferResponse {
  success: boolean;
  asset: TransferAsset;
  amount: number;
  destinationAddress: string;
  agentAddress: string;
  txSignature: string;
  explorerUrl: string;
  mint?: string;
  error?: string;
}

const TRANSFER_ASSETS: Array<{
  symbol: TransferAsset;
  badge: string;
  decimals: number;
}> = [
  { symbol: "SOL", badge: "sol", decimals: 4 },
  { symbol: "USDC", badge: "usdc", decimals: 2 },
  { symbol: "dUSDC", badge: "dusdc", decimals: 2 },
  { symbol: "dRAY", badge: "dray", decimals: 4 },
  { symbol: "USDP", badge: "usdp", decimals: 2 },
];

const DEPOSIT_ASSETS: Array<{
  symbol: TransferAsset;
  badge: string;
  tokenDecimals: number;
  presets: string[];
}> = [
  { symbol: "SOL", badge: "sol", tokenDecimals: 9, presets: ["0.1", "0.5", "1", "2"] },
  { symbol: "USDC", badge: "usdc", tokenDecimals: 6, presets: ["10", "50", "100", "250"] },
  { symbol: "dUSDC", badge: "dusdc", tokenDecimals: 6, presets: ["10", "50", "100", "250"] },
  { symbol: "dRAY", badge: "dray", tokenDecimals: 6, presets: ["1", "5", "10", "25"] },
];

interface PollarDepositResult {
  status: "success" | "pending";
  asset: TransferAsset;
  humanAmount: string;
  atomicAmount: string;
  destination: string;
  hash: string;
  explorerUrl: string;
}

function toAtomicBaseUnits(
  rawAmount: string,
  decimals: number
): { atomic: string } | { error: string } {
  const trimmed = rawAmount.trim();
  if (!trimmed) {
    return { error: "Enter an amount to deposit." };
  }
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return { error: "Enter a valid positive numeric amount." };
  }
  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > decimals) {
    return { error: `Maximum ${decimals} decimal places allowed for this asset.` };
  }
  const paddedFrac = frac.padEnd(decimals, "0");
  const atomicBigInt = BigInt(`${whole}${paddedFrac}`);
  if (atomicBigInt <= BigInt(0)) {
    return { error: "Deposit amount must be greater than zero." };
  }
  return { atomic: atomicBigInt.toString() };
}

const CRON_KNOWN_TICKERS = [
  "dUSDC",
  "dRAY",
  "USDP",
  "USDC",
  "BTC",
  "SOL",
  "ETH",
  "HYPE",
  "AAVE",
  "BNB",
  "XRP",
  "DOGE",
  "SUI",
  "AVAX",
  "LINK",
  "TON",
  "UNI",
  "LTC",
  "ARB",
  "JUP",
  "NVDA",
  "AAPL",
  "GOOGL",
] as const;

function extractCronTicker(log: CronLogItem): string | null {
  const haystack = `${log.actionTaken || ""} ${log.strategyTitle || ""} ${log.metric || ""}`;
  for (const sym of CRON_KNOWN_TICKERS) {
    const rx = new RegExp(`\\b${sym}\\b`, "i");
    if (rx.test(haystack)) return sym;
  }
  return null;
}

function extractCronVenue(log: CronLogItem): "Pacifica" | "Raydium" | null {
  const lower = `${log.actionTaken || ""} ${log.strategyTitle || ""}`.toLowerCase();
  if (lower.includes("pacifica") || lower.includes("perp")) return "Pacifica";
  if (lower.includes("raydium") || lower.includes("swap") || lower.includes("clmm")) return "Raydium";
  return null;
}

function TableSkeletonRows({ cols, rows = 5 }: { cols: number; rows?: number }) {
  return (
    <div className="wallet-table-scroll" aria-hidden="true">
      <table className="wallet-data-table">
        <tbody>
          {Array.from({ length: rows }).map((_, rIdx) => (
            <tr key={`tbl-skel-${rIdx}`}>
              {Array.from({ length: cols }).map((__, cIdx) => (
                <td key={`cell-${cIdx}`}>
                  <span
                    className="sk-skeleton sk-skel-line"
                    style={{
                      width: cIdx === 0 ? 120 : cIdx === cols - 1 ? 82 : 70,
                      height: 13,
                    }}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AgentWalletView({
  mainWalletAddress,
  agentWallet,
  onAgentWalletChange,
  permitActive,
  executionMode,
  onChangeExecutionMode,
  onChainPermit,
  initialBottomTab = "strategies",
  paperTrades,
  onSaveSecuritySettings,
  onRevokeSecurity,
  securitySaving = false,
  onSendPrompt,
  onRefreshWallet,
  onOpenToken,
}: AgentWalletViewProps) {
  const pollarAuth = usePollarAuth();
  const { connected: walletAdapterConnected } = useWallet();
  const { setVisible: setWalletModalVisible } = useWalletModal();
  const isPollarSession = pollarAuth.isAuthenticated && Boolean(pollarAuth.solanaAddress);
  const isPollarOnlySession = isPollarSession && !walletAdapterConnected;

  const [bottomTab, setBottomTab] = useState<WalletBottomTab>(initialBottomTab);
  const [dailyLimitInput, setDailyLimitInput] = useState<string>(
    String(onChainPermit?.maxDailyBudgetUsd ?? 200)
  );
  const [slippagePctInput, setSlippagePctInput] = useState<string>(
    ((onChainPermit?.maxSlippageBps ?? 50) / 100).toFixed(2)
  );
  const [securityNotice, setSecurityNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [wallets, setWallets] = useState<AgentWalletInfo[]>([]);
  const [strategies, setStrategies] = useState<BackendStrategy[]>([]);
  const [positions, setPositions] = useState<OpenPosition[]>([]);
  const [activityTrades, setActivityTrades] = useState<PaperTrade[]>(paperTrades);
  const [cronLogs, setCronLogs] = useState<CronLogItem[]>([]);
  const [markPrices, setMarkPrices] = useState<{ sol: number; btc: number }>({ sol: 70, btc: 59000 });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadingPortfolio, setLoadingPortfolio] = useState(true);
  const [creatingWallet, setCreatingWallet] = useState(false);
  const [switchingWalletAddr, setSwitchingWalletAddr] = useState<string | null>(null);
  const [walletMenuAddr, setWalletMenuAddr] = useState<string | null>(null);
  const [renamingWalletAddr, setRenamingWalletAddr] = useState<string | null>(null);
  const [walletRenameDraft, setWalletRenameDraft] = useState("");
  const [walletActionError, setWalletActionError] = useState<string | null>(null);
  const walletListRef = useRef<HTMLDivElement>(null);
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferAsset, setTransferAsset] = useState<TransferAsset>("SOL");
  const [transferDest, setTransferDest] = useState("");
  const [transferAmount, setTransferAmount] = useState("");
  const [transferSendAll, setTransferSendAll] = useState(false);
  const [transferStep, setTransferStep] = useState<"edit" | "confirm">("edit");
  const [transferLoading, setTransferLoading] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferResult, setTransferResult] = useState<TransferResponse | null>(null);
  const [depositOpen, setDepositOpen] = useState(false);
  const [depositAsset, setDepositAsset] = useState<TransferAsset>("USDC");
  const [depositAmount, setDepositAmount] = useState("10");
  const [depositLoading, setDepositLoading] = useState(false);
  const [depositError, setDepositError] = useState<string | null>(null);
  const [depositResult, setDepositResult] = useState<PollarDepositResult | null>(null);
  const hasActiveCountdown = strategies.some((s) => s.cronStatus === "active" && Boolean(s.nextRunAt));
  const nowMs = useNowMs(hasActiveCountdown);

  const loadPortfolioData = useCallback(async () => {
    try {
      const [walletsRes, stratRes, posRes, tradesRes, cronRes, priceRes] = await Promise.all([
        mainWalletAddress ? fetch(`${API_BASE}/agent-wallet/${mainWalletAddress}/list`) : Promise.resolve(null),
        fetch(`${API_BASE}/strategy/list`),
        mainWalletAddress ? fetch(`${API_BASE}/positions/${mainWalletAddress}`) : Promise.resolve(null),
        fetch(`${API_BASE}/paper-trades/all`),
        fetch(`${API_BASE}/cron/status`),
        fetch(`${API_BASE}/market/prices`),
      ]);

      if (walletsRes && walletsRes.ok) {
        const wData = await walletsRes.json();
        if (Array.isArray(wData.wallets)) {
          setWallets(
            wData.wallets.map((w: any) => ({
              ownerAddress: w.ownerAddress,
              agentAddress: w.agentAddress,
              label: w.label,
              shortTag: w.shortTag,
              isActive: w.isActive,
              balance: {
                sol: w.balance?.solBalance ?? 0,
                usdc: w.balance?.usdcBalance ?? 0,
                isLiveRpc: w.balance?.isLiveRpc,
              },
              splBalances: w.splBalances || null,
              pacificaAccount: w.pacificaAccount || null,
            }))
          );
        }
      }

      if (stratRes.ok) {
        const list = await stratRes.json();
        if (Array.isArray(list)) setStrategies(list);
      }
      if (posRes && posRes.ok) {
        const posData = await posRes.json();
        if (Array.isArray(posData.positions)) {
          setPositions(posData.positions.filter((p: OpenPositionDetail) => p.venue === "pacifica"));
        }
      }
      if (tradesRes.ok) {
        const raw = await tradesRes.json();
        if (Array.isArray(raw)) {
          setActivityTrades(
            raw.map((t: any) => ({
              id: t.id || `trade-${t.timestamp}`,
              timestamp: new Date(t.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
              type: (t.type || "TRADE").toString().toUpperCase().replace(/_/g, " "),
              pair: t.asset ? `${t.asset}` : "SOL",
              price: Number(t.entryPrice ?? 0),
              amount: Number(t.amount ?? 0),
              venue: t.venue === "pacifica" ? "Pacifica" : "Raydium",
              pnlUsd: Number(t.pnlUsd ?? 0),
              pnlPercent: Number(t.pnlPercent ?? 0),
            }))
          );
        }
      }
      if (cronRes.ok) {
        const cronData = await cronRes.json();
        if (Array.isArray(cronData.recentLogs)) setCronLogs(cronData.recentLogs);
      }
      if (priceRes.ok) {
        const pData = await priceRes.json();
        const solP = pData?.data?.sol?.mark ? parseFloat(pData.data.sol.mark) : 70;
        const btcP = pData?.data?.btc?.mark ? parseFloat(pData.data.btc.mark) : 59000;
        setMarkPrices({ sol: solP, btc: btcP });
      }
    } catch {
      // retain existing state
    } finally {
      setLoadingPortfolio(false);
    }
  }, [mainWalletAddress]);

  useEffect(() => {
    setBottomTab(initialBottomTab);
  }, [initialBottomTab]);

  useEffect(() => {
    if (onChainPermit?.maxDailyBudgetUsd != null) {
      setDailyLimitInput(String(onChainPermit.maxDailyBudgetUsd));
    }
    if (onChainPermit?.maxSlippageBps != null) {
      setSlippagePctInput((onChainPermit.maxSlippageBps / 100).toFixed(2));
    }
  }, [onChainPermit?.maxDailyBudgetUsd, onChainPermit?.maxSlippageBps]);

  const handleSaveSecurity = async (e: React.FormEvent) => {
    e.preventDefault();
    const daily = Number(dailyLimitInput);
    const slipPct = Number(slippagePctInput);
    if (!Number.isFinite(daily) || daily < 1 || daily > 100000) {
      setSecurityNotice({ kind: "err", text: "Daily limit must be between $1 and $100,000." });
      return;
    }
    if (!Number.isFinite(slipPct) || slipPct < 0.05 || slipPct > 5) {
      setSecurityNotice({ kind: "err", text: "Max slippage must be between 0.05% and 5.00%." });
      return;
    }
    setSecurityNotice(null);
    try {
      await onSaveSecuritySettings({
        dailyBudgetUsd: Number(daily.toFixed(2)),
        slippageBps: Math.round(slipPct * 100),
      });
      setSecurityNotice({
        kind: "ok",
        text: `Security active: max $${daily.toFixed(0)}/day · ${slipPct.toFixed(2)}% slippage.`,
      });
    } catch (err: any) {
      setSecurityNotice({ kind: "err", text: err?.message || "Failed to save security limits." });
    }
  };

  const handleDisableSecurity = async () => {
    setSecurityNotice(null);
    try {
      await onRevokeSecurity();
      setSecurityNotice({ kind: "ok", text: "Security protection disabled." });
    } catch (err: any) {
      setSecurityNotice({ kind: "err", text: err?.message || "Failed to disable security." });
    }
  };

  useEffect(() => {
    setLoadingPortfolio(true);
    loadPortfolioData();
    const timer = setInterval(loadPortfolioData, 8000);
    return () => clearInterval(timer);
  }, [loadPortfolioData]);

  useEffect(() => {
    if (!walletMenuAddr) return;
    const handleOutside = (e: MouseEvent) => {
      if (walletListRef.current && !walletListRef.current.contains(e.target as Node)) {
        setWalletMenuAddr(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setWalletMenuAddr(null);
    };
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [walletMenuAddr]);

  const handleCopy = (e: React.MouseEvent, addr: string) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(addr);
    setCopiedAddr(addr);
    setTimeout(() => setCopiedAddr(null), 1400);
  };

  const handleCreateWallet = async () => {
    if (!mainWalletAddress || creatingWallet) return;
    setCreatingWallet(true);
    setWalletActionError(null);
    try {
      const res = await fetch(`${API_BASE}/agent-wallet/${mainWalletAddress}/create`, { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        if (data?.wallet) {
          const w = data.wallet;
          const mapped: AgentWalletInfo = {
            ownerAddress: w.ownerAddress,
            agentAddress: w.agentAddress,
            label: w.label,
            shortTag: w.shortTag,
            isActive: true,
            isNew: true,
            balance: {
              sol: w.balance?.solBalance ?? 0,
              usdc: w.balance?.usdcBalance ?? 0,
              isLiveRpc: w.balance?.isLiveRpc,
            },
            splBalances: w.splBalances || null,
            pacificaAccount: w.pacificaAccount || null,
          };
          setWallets((prev) => [...prev.map((item) => ({ ...item, isActive: false })), mapped]);
          onAgentWalletChange?.(mapped);
        }
      }
    } finally {
      setCreatingWallet(false);
    }
  };

  const handleSelectWallet = async (agentAddr: string) => {
    if (!mainWalletAddress || renamingWalletAddr === agentAddr) return;
    const currentlyActive = wallets.find((w) => w.isActive)?.agentAddress;
    if (currentlyActive === agentAddr) return;

    setWalletActionError(null);
    setWalletMenuAddr(null);
    setSwitchingWalletAddr(agentAddr);

    // Optimistic active switch so UI reacts immediately without RPC waterfall lag
    const optimisticTarget = wallets.find((w) => w.agentAddress === agentAddr);
    setWallets((prev) => prev.map((w) => ({ ...w, isActive: w.agentAddress === agentAddr })));
    if (optimisticTarget) {
      onAgentWalletChange?.({ ...optimisticTarget, isActive: true });
    }

    try {
      const res = await fetch(`${API_BASE}/agent-wallet/${mainWalletAddress}/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentAddress: agentAddr }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.success && data.agentAddress) {
          const updated: AgentWalletInfo = {
            ownerAddress: data.ownerAddress,
            agentAddress: data.agentAddress,
            label: data.label,
            shortTag: data.shortTag,
            isActive: true,
            balance: {
              sol: data.balance?.solBalance ?? 0,
              usdc: data.balance?.usdcBalance ?? 0,
              isLiveRpc: data.balance?.isLiveRpc,
            },
            splBalances: data.splBalances || null,
            pacificaAccount: data.pacificaAccount || null,
          };
          setWallets((prev) =>
            prev.map((w) => (w.agentAddress === data.agentAddress ? updated : { ...w, isActive: false }))
          );
          onAgentWalletChange?.(updated);
        }
      }
    } catch {
      // keep optimistic active state; background poll reconciles
    } finally {
      setSwitchingWalletAddr(null);
    }
  };

  const commitRenameWallet = async (agentAddr: string) => {
    const trimmed = walletRenameDraft.trim();
    setRenamingWalletAddr(null);
    setWalletRenameDraft("");
    if (!trimmed || !mainWalletAddress) return;

    const existing = wallets.find((w) => w.agentAddress === agentAddr);
    if (existing && existing.label === trimmed) return;

    setWalletActionError(null);
    setWallets((prev) =>
      prev.map((w) => (w.agentAddress === agentAddr ? { ...w, label: trimmed } : w))
    );
    if (existing?.isActive || activeWallet?.agentAddress === agentAddr) {
      onAgentWalletChange?.({ ...(existing || activeWallet!), label: trimmed });
    }

    try {
      const res = await fetch(`${API_BASE}/agent-wallet/${mainWalletAddress}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentAddress: agentAddr, label: trimmed }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setWalletActionError(data?.error || "Failed to rename wallet");
        loadPortfolioData();
      }
    } catch {
      setWalletActionError("Failed to rename wallet");
      loadPortfolioData();
    }
  };

  const handleDeleteWallet = async (agentAddr: string) => {
    if (!mainWalletAddress || displayWallets.length <= 1) return;
    setWalletMenuAddr(null);
    setWalletActionError(null);

    try {
      const res = await fetch(
        `${API_BASE}/agent-wallet/${encodeURIComponent(mainWalletAddress)}/${encodeURIComponent(agentAddr)}`,
        { method: "DELETE" }
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setWalletActionError(data?.error || "Failed to delete wallet");
        return;
      }

      const nextActiveAddr: string | undefined = data.activeWallet?.agentAddress;
      const aw = data.activeWallet;
      const mappedActive: AgentWalletInfo | undefined = aw
        ? {
            ownerAddress: aw.ownerAddress,
            agentAddress: aw.agentAddress,
            label: aw.label,
            shortTag: aw.shortTag,
            isActive: true,
            balance: {
              sol: aw.balance?.solBalance ?? 0,
              usdc: aw.balance?.usdcBalance ?? 0,
              isLiveRpc: aw.balance?.isLiveRpc,
            },
            splBalances: aw.splBalances || null,
            pacificaAccount: aw.pacificaAccount || null,
          }
        : undefined;

      setWallets((prev) =>
        prev
          .filter((w) => w.agentAddress !== agentAddr)
          .map((w) =>
            nextActiveAddr && w.agentAddress === nextActiveAddr
              ? mappedActive || { ...w, isActive: true }
              : { ...w, isActive: false }
          )
      );
      if (mappedActive) {
        onAgentWalletChange?.(mappedActive);
      }
    } catch {
      setWalletActionError("Failed to delete wallet");
    }
  };

  const handleToggleCron = async (strat: BackendStrategy) => {
    setBusyId(strat.id);
    try {
      const endpoint = strat.cronStatus === "active" ? "stop" : "start";
      await fetch(`${API_BASE}/strategy/${strat.id}/cron/${endpoint}`, { method: "POST" });
      await loadPortfolioData();
    } finally {
      setBusyId(null);
    }
  };

  const handleTickCron = async (stratId: string) => {
    setBusyId(stratId);
    try {
      await fetch(`${API_BASE}/strategy/${stratId}/cron/tick`, { method: "POST" });
      await loadPortfolioData();
      onRefreshWallet();
    } finally {
      setBusyId(null);
    }
  };

  const displayWallets = wallets.length > 0 ? wallets : agentWallet ? [agentWallet] : [];
  const activeWallet = displayWallets.find((w) => w.isActive) || agentWallet || displayWallets[0] || null;

  const calcWalletUsd = (w: AgentWalletInfo) => {
    const usdc = w.splBalances?.usdc ?? w.balance.usdc;
    const dUsdc = w.splBalances?.dUSDC ?? 0;
    const usdp = (w.splBalances?.usdp ?? 0) + (w.pacificaAccount?.accountEquity ?? 0);
    return usdc + dUsdc + usdp + w.balance.sol * markPrices.sol;
  };

  const solBal = activeWallet?.balance.sol ?? 0;
  const usdcBal = activeWallet?.splBalances?.usdc ?? activeWallet?.balance.usdc ?? 0;
  const dUsdcBal = activeWallet?.splBalances?.dUSDC ?? 0;
  const dRayBal = activeWallet?.splBalances?.dRAY ?? 0;
  const usdpSplBal = activeWallet?.splBalances?.usdp ?? 0;
  const pacificaEquity = activeWallet?.pacificaAccount?.accountEquity ?? 0;
  const pacificaAvail = activeWallet?.pacificaAccount?.availableToSpend ?? 0;
  const usdpDisplayBal = pacificaEquity + usdpSplBal;
  const totalUsdValue = activeWallet ? calcWalletUsd(activeWallet) : 0;

  const activeCronCount = strategies.filter((s) => s.cronStatus === "active").length;
  const realizedPnl = activityTrades.reduce((acc, t) => acc + (t.pnlUsd || 0), 0);

  const getAvailableForAsset = (asset: TransferAsset): number => {
    switch (asset) {
      case "SOL":
        return solBal;
      case "USDC":
        return usdcBal;
      case "dUSDC":
        return dUsdcBal;
      case "dRAY":
        return dRayBal;
      case "USDP":
        return usdpSplBal;
    }
  };

  const resetTransferForm = (defaultAsset: TransferAsset = "SOL") => {
    setTransferAsset(defaultAsset);
    setTransferDest("");
    setTransferAmount("");
    setTransferSendAll(false);
    setTransferStep("edit");
    setTransferError(null);
    setTransferResult(null);
  };

  const openTransferModal = () => {
    resetTransferForm("SOL");
    setTransferOpen(true);
  };

  const closeTransferModal = useCallback(() => {
    if (transferLoading) return;
    setTransferOpen(false);
  }, [transferLoading]);

  const getDefaultDepositAmount = (asset: TransferAsset) =>
    asset === "USDC" || asset === "dUSDC" ? "10" : asset === "dRAY" ? "5" : "0.5";

  const resetDepositForm = (defaultAsset: TransferAsset = "USDC") => {
    setDepositAsset(defaultAsset);
    setDepositAmount(getDefaultDepositAmount(defaultAsset));
    setDepositError(null);
    setDepositResult(null);
  };

  const openDepositModal = () => {
    resetDepositForm("USDC");
    setDepositOpen(true);
  };

  const closeDepositModal = useCallback(() => {
    if (depositLoading) return;
    setDepositOpen(false);
  }, [depositLoading]);

  useEffect(() => {
    if (!transferOpen && !depositOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (depositOpen) closeDepositModal();
        if (transferOpen) closeTransferModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [transferOpen, depositOpen, closeTransferModal, closeDepositModal]);

  const resolveMintForDepositAsset = (asset: TransferAsset): string | undefined => {
    switch (asset) {
      case "SOL":
        return undefined;
      case "USDC":
        return DEVNET_SPL_MINTS.USDC;
      case "dUSDC":
        return DEVNET_SPL_MINTS.dUSDC;
      case "dRAY":
        return DEVNET_SPL_MINTS.dRAY;
      case "USDP":
        return DEVNET_SPL_MINTS.USDP;
    }
  };

  const handleSelectDepositAsset = (asset: TransferAsset) => {
    setDepositAsset(asset);
    setDepositAmount(getDefaultDepositAmount(asset));
    setDepositError(null);
    setDepositResult(null);
  };

  const handleSubmitPollarDeposit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWallet || depositLoading) return;
    if (!pollarAuth.sendPayment) {
      setDepositError("Pollar payment client is not ready yet. Reconnect your Pollar session and try again.");
      return;
    }

    const assetMeta = DEPOSIT_ASSETS.find((item) => item.symbol === depositAsset) || DEPOSIT_ASSETS[0];
    const converted = toAtomicBaseUnits(depositAmount, assetMeta.tokenDecimals);
    if ("error" in converted) {
      setDepositError(converted.error);
      return;
    }

    const mint = resolveMintForDepositAsset(depositAsset);
    setDepositLoading(true);
    setDepositError(null);
    try {
      const outcome = await pollarAuth.sendPayment({
        chain: "SOLANA",
        destination: activeWallet.agentAddress,
        amount: converted.atomic,
        ...(mint ? { mint } : {}),
      });

      if (outcome.status === "error") {
        setDepositError(
          outcome.details || outcome.message || outcome.resultCode || "Pollar deposit failed. Please check your Pollar balance."
        );
        return;
      }

      if (outcome.status === "cosign_pending") {
        setDepositError("Deposit requires additional Pollar cosign approval before submission.");
        return;
      }

      const hash = outcome.hash;
      setDepositResult({
        status: outcome.status,
        asset: depositAsset,
        humanAmount: depositAmount.trim(),
        atomicAmount: converted.atomic,
        destination: activeWallet.agentAddress,
        hash,
        explorerUrl: `https://explorer.solana.com/tx/${hash}?cluster=devnet`,
      });
      onRefreshWallet();
      await loadPortfolioData();
      window.setTimeout(() => {
        onRefreshWallet();
        loadPortfolioData();
      }, 2500);
    } catch (err: any) {
      setDepositError(err?.message || "Unexpected error while sending Pollar deposit.");
    } finally {
      setDepositLoading(false);
    }
  };

  const handleSelectTransferAsset = (asset: TransferAsset) => {
    setTransferAsset(asset);
    setTransferAmount("");
    setTransferSendAll(false);
    setTransferStep("edit");
    setTransferError(null);
  };

  const handleFillMyWallet = () => {
    if (!mainWalletAddress) return;
    setTransferDest(mainWalletAddress);
    setTransferError(null);
  };

  const handleMaxTransfer = () => {
    const avail = getAvailableForAsset(transferAsset);
    const sendable = transferAsset === "SOL" ? Math.max(0, avail - 0.00001) : avail;
    const decimals = transferAsset === "USDC" || transferAsset === "dUSDC" ? 2 : transferAsset === "dRAY" ? 4 : 5;
    setTransferSendAll(true);
    setTransferAmount(sendable > 0 ? Number(sendable.toFixed(decimals)).toString() : "0");
    setTransferError(null);
  };

  const handleReviewTransfer = (e: React.FormEvent) => {
    e.preventDefault();
    const dest = transferDest.trim();
    if (!dest) {
      setTransferError("Enter a destination Solana wallet address.");
      return;
    }
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(dest)) {
      setTransferError("Destination must be a valid Solana base58 address.");
      return;
    }
    if (activeWallet && dest === activeWallet.agentAddress) {
      setTransferError("Cannot transfer to the same active Agent Wallet address.");
      return;
    }
    const avail = getAvailableForAsset(transferAsset);
    if (transferSendAll) {
      if (transferAsset === "SOL" && avail <= 0.00001) {
        setTransferError("Insufficient SOL balance (must exceed 0.00001 SOL fee buffer).");
        return;
      }
      if (avail <= 0) {
        setTransferError(`No ${transferAsset} balance available to send.`);
        return;
      }
    } else {
      const amt = Number(transferAmount);
      if (!Number.isFinite(amt) || amt <= 0) {
        setTransferError("Enter a positive amount to transfer.");
        return;
      }
      if (amt > avail) {
        setTransferError(`Insufficient ${transferAsset} balance (${avail} available).`);
        return;
      }
    }
    setTransferError(null);
    setTransferStep("confirm");
  };

  const handleConfirmTransfer = async () => {
    if (!mainWalletAddress || transferLoading) return;
    setTransferLoading(true);
    setTransferError(null);
    try {
      const payload: Record<string, any> = {
        destinationAddress: transferDest.trim(),
        asset: transferAsset,
        sendAll: transferSendAll,
      };
      if (!transferSendAll) {
        payload.amountToken = Number(transferAmount);
      }

      const res = await fetch(`${API_BASE}/agent-wallet/${mainWalletAddress}/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setTransferError(data?.error || "Transfer failed. Please check balances and try again.");
        setTransferStep("edit");
        return;
      }
      setTransferResult(data as TransferResponse);
      onRefreshWallet();
      await loadPortfolioData();
    } catch (err: any) {
      setTransferError(err?.message || "Network error while submitting transfer.");
      setTransferStep("edit");
    } finally {
      setTransferLoading(false);
    }
  };

  const selectedAssetMeta =
    TRANSFER_ASSETS.find((item) => item.symbol === transferAsset) || TRANSFER_ASSETS[0];
  const selectedAssetAvail = getAvailableForAsset(transferAsset);
  const isDestMainWallet =
    Boolean(mainWalletAddress) && transferDest.trim() === mainWalletAddress;

  const selectedDepositMeta =
    DEPOSIT_ASSETS.find((item) => item.symbol === depositAsset) || DEPOSIT_ASSETS[0];
  const selectedDepositMint = resolveMintForDepositAsset(depositAsset);
  const depositBaseUnitsPreview = toAtomicBaseUnits(depositAmount, selectedDepositMeta.tokenDecimals);

  return (
    <div className="wallet-detail-container">
      {/* Top Split: Wallets List (W1, W2, + New Wallet) + Portfolio Summary */}
      <div className="wallet-top-split">
        <div className="sk-panel wallet-list-panel">
          <div className="wallet-panel-header">
            <div className="wallet-panel-title-row">
              <span className="wallet-panel-title">Wallets ({displayWallets.length})</span>
            </div>
            <div className="wallet-header-btns">
              <button
                className="sk-btn-sm icon-only"
                onClick={() => { onRefreshWallet(); loadPortfolioData(); }}
                title="Refresh wallets"
                aria-label="Refresh wallets"
              >
                <RefreshIcon size={13} />
              </button>
 
              <MetalFx preset="silver" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                <button
                  className="sk-btn-sm accent"
                  onClick={handleCreateWallet}
                  disabled={creatingWallet}
                >
                  <PlusIcon size={12} />
                  <span>New wallet</span>
                </button>
              </MetalFx>
            </div>
          </div>

          <div className="wallet-rows-stack" ref={walletListRef}>
            {loadingPortfolio && displayWallets.length === 0
              ? Array.from({ length: 2 }).map((_, idx) => (
                  <div key={`wal-skel-${idx}`} className="wallet-account-row" aria-hidden="true">
                    <div className="wallet-account-left">
                      <span className="sk-skeleton sk-skel-square" style={{ width: 28, height: 28, borderRadius: 8 }} />
                      <div className="sk-skel-stack">
                        <span className="sk-skeleton sk-skel-line" style={{ width: 84, height: 13 }} />
                        <span className="sk-skeleton sk-skel-line" style={{ width: 108, height: 11 }} />
                      </div>
                    </div>
                    <div className="wallet-account-right">
                      <span className="sk-skeleton sk-skel-line" style={{ width: 64, height: 14 }} />
                    </div>
                  </div>
                ))
              : displayWallets.map((w, idx) => {
                  const label = w.label || `Wallet ${idx + 1}`;
                  const shortTag = w.shortTag || `W${idx + 1}`;
                  const isSelected = Boolean(w.isActive) || activeWallet?.agentAddress === w.agentAddress;
                  const isMenuOpen = walletMenuAddr === w.agentAddress;
                  const isRenaming = renamingWalletAddr === w.agentAddress;
                  const isSwitching = switchingWalletAddr === w.agentAddress;
                  return (
                    <div
                      key={w.agentAddress}
                      className={`wallet-account-row clickable ${isSelected ? "active" : ""} ${isSwitching ? "is-switching" : ""}`}
                      onClick={() => handleSelectWallet(w.agentAddress)}
                    >
                      <div className="wallet-account-left">
                        <div className={`wallet-badge-tag ${isSelected ? "" : "muted"}`}>{shortTag}</div>
                        <div>
                          <div className="wallet-account-name">
                            {isRenaming ? (
                              <input
                                type="text"
                                className="wallet-rename-input"
                                value={walletRenameDraft}
                                autoFocus
                                maxLength={32}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => setWalletRenameDraft(e.target.value)}
                                onBlur={() => commitRenameWallet(w.agentAddress)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") commitRenameWallet(w.agentAddress);
                                  if (e.key === "Escape") {
                                    setRenamingWalletAddr(null);
                                    setWalletRenameDraft("");
                                  }
                                }}
                              />
                            ) : (
                              <span>{label}</span>
                            )}
                            {isSelected && <span className="wallet-status-dot online" />}
                          </div>
                          <div className="wallet-addr-row">
                            <SolanaMark size={13} />
                            <span className="font-mono">
                              {w.agentAddress.slice(0, 6)}...{w.agentAddress.slice(-4)}
                            </span>
                            <button
                              type="button"
                              className="icon-copy-btn"
                              onClick={(e) => handleCopy(e, w.agentAddress)}
                              title="Copy Wallet Address"
                            >
                              {copiedAddr === w.agentAddress ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                            </button>
                          </div>
                        </div>
                      </div>
                      <div className="wallet-account-right-wrap">
                        <div className="wallet-account-right">
                          <div className="font-mono wallet-usd-val">
                            ${calcWalletUsd(w).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </div>
                        </div>
                        <div className="wallet-row-menu-wrap" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className={`wallet-three-dots-btn ${isMenuOpen ? "open" : ""}`}
                            onClick={() => setWalletMenuAddr(isMenuOpen ? null : w.agentAddress)}
                            title="Wallet options"
                            aria-label={`Options for ${label}`}
                            aria-expanded={isMenuOpen}
                          >
                            <MoreHorizontalIcon size={14} />
                          </button>
                          {isMenuOpen && (
                            <div className="wallet-action-menu" role="menu">
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setRenamingWalletAddr(w.agentAddress);
                                  setWalletRenameDraft(label);
                                  setWalletMenuAddr(null);
                                }}
                              >
                                <EditIcon size={12} />
                                <span>Rename</span>
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                className="danger"
                                disabled={displayWallets.length <= 1}
                                title={
                                  displayWallets.length <= 1
                                    ? "At least one agent wallet is required"
                                    : `Delete ${label}`
                                }
                                onClick={() => handleDeleteWallet(w.agentAddress)}
                              >
                                <TrashIcon size={12} />
                                <span>Delete</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
          </div>
          {walletActionError && (
            <div className="wallet-action-error" role="status">
              {walletActionError}
            </div>
          )}

          {loadingPortfolio && displayWallets.length === 0 ? (
            <div className="wallet-spl-strip" aria-hidden="true">
              {Array.from({ length: 5 }).map((_, idx) => (
                <span key={`spl-skel-${idx}`} className="sk-skeleton sk-skel-chip" />
              ))}
            </div>
          ) : (
            <div className="wallet-spl-strip">
              <div className="spl-chip">
                <div className="spl-chip-icon"><TokenBadge symbol="sol" /></div>
                <span className="font-mono">{solBal.toFixed(3)} SOL</span>
              </div>
              <div className="spl-chip">
                <div className="spl-chip-icon"><TokenBadge symbol="dusdc" /></div>
                <span className="font-mono">{dUsdcBal.toFixed(2)} dUSDC</span>
              </div>
              <div className="spl-chip">
                <div className="spl-chip-icon"><TokenBadge symbol="usdc" /></div>
                <span className="font-mono">{usdcBal.toFixed(2)} USDC (Circle)</span>
              </div>
              <div className="spl-chip">
                <div className="spl-chip-icon"><TokenBadge symbol="dray" /></div>
                <span className="font-mono">{dRayBal.toFixed(3)} dRAY</span>
              </div>
              <div className="spl-chip" title={`Pacifica Margin: $${pacificaAvail.toFixed(2)} avail / $${pacificaEquity.toFixed(2)} eq | Wallet SPL: ${usdpSplBal.toFixed(2)} USDP`}>
                <div className="spl-chip-icon"><TokenBadge symbol="usdp" /></div>
                <span className="font-mono">{usdpDisplayBal.toFixed(2)} USDP (Pacifica)</span>
              </div>
            </div>
          )}
        </div>

        <div className="sk-panel wallet-summary-panel">
          <div className="wallet-summary-top">
            <div>
              <div className="wallet-summary-label">Total Value</div>
              {loadingPortfolio && displayWallets.length === 0 ? (
                <span className="sk-skeleton sk-skel-line" style={{ width: 132, height: 30, marginTop: 6 }} />
              ) : (
                <div className="wallet-summary-total font-mono">
                  ${totalUsdValue.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              )}
            </div>
          </div>

          <div className="wallet-metrics-list">
            <div className="wallet-metric-row">
              <span>Margin (USDP)</span>
              {loadingPortfolio && displayWallets.length === 0 ? (
                <span className="sk-skeleton sk-skel-line" style={{ width: 112, height: 13 }} />
              ) : (
                <span className="font-mono">
                  ${pacificaAvail.toFixed(2)} avail / ${pacificaEquity.toFixed(2)}
                </span>
              )}
            </div>
            <div className="wallet-metric-row">
              <span>Realized PnL</span>
              {loadingPortfolio && activityTrades.length === 0 ? (
                <span className="sk-skeleton sk-skel-line" style={{ width: 64, height: 13 }} />
              ) : (
                <span className={`font-mono ${realizedPnl >= 0 ? "text-emerald" : "text-coral"}`}>
                  {realizedPnl >= 0 ? "+" : ""}${realizedPnl.toFixed(2)}
                </span>
              )}
            </div>
            <div className="wallet-metric-row">
              <span>Active Strategies</span>
              {loadingPortfolio && strategies.length === 0 ? (
                <span className="sk-skeleton sk-skel-line" style={{ width: 42, height: 13 }} />
              ) : (
                <span className="font-mono">{activeCronCount} / {strategies.length}</span>
              )}
            </div>
            <div className="wallet-metric-row">
              <span>Open Positions</span>
              {loadingPortfolio && positions.length === 0 ? (
                <span className="sk-skeleton sk-skel-line" style={{ width: 28, height: 13 }} />
              ) : (
                <span className="font-mono">{positions.length}</span>
              )}
            </div>
          </div>

          <div className="wallet-circle-actions">
            <button
              type="button"
              className="sk-circle-action"
              onClick={openTransferModal}
              disabled={!activeWallet}
            >
              <span className="sk-circle-btn"><SendIcon size={15} /></span>
              <span>Send</span>
            </button>
            {isPollarSession && (
              <button
                type="button"
                className="sk-circle-action"
                onClick={openDepositModal}
                disabled={!activeWallet || !pollarAuth.sendPayment}
              >
                <span className="sk-circle-btn protected"><DepositIcon size={15} /></span>
                <span>Deposit</span>
              </button>
            )}
            <button
              type="button"
              className="sk-circle-action"
              onClick={() => setBottomTab("security")}
            >
              <span className={`sk-circle-btn ${permitActive ? "protected" : ""}`}><ShieldIcon size={15} /></span>
              <span>Security</span>
            </button>
          </div>
        </div>
      </div>

      {/* Bottom Tabbed Panel */}
      <div className="sk-panel wallet-bottom-panel">
        <div className="wallet-bottom-tabs">
          <button
            className={`wallet-bottom-tab ${bottomTab === "strategies" ? "active" : ""}`}
            onClick={() => setBottomTab("strategies")}
          >
            Active Strategies ({strategies.length})
          </button>
          <button
            className={`wallet-bottom-tab ${bottomTab === "positions" ? "active" : ""}`}
            onClick={() => setBottomTab("positions")}
          >
            Positions ({positions.length})
          </button>
          <button
            className={`wallet-bottom-tab ${bottomTab === "activity" ? "active" : ""}`}
            onClick={() => setBottomTab("activity")}
          >
            Activity ({activityTrades.length})
          </button>
          <button
            className={`wallet-bottom-tab ${bottomTab === "logs" ? "active" : ""}`}
            onClick={() => setBottomTab("logs")}
          >
            Cron Logs ({cronLogs.length})
          </button>
          <button
            className={`wallet-bottom-tab ${bottomTab === "security" ? "active" : ""}`}
            onClick={() => setBottomTab("security")}
          >
            <span className="wallet-tab-inline">
              <ShieldIcon size={12} />
              <span>Security</span>
              <span className={`security-dot ${permitActive ? "on" : ""}`} />
            </span>
          </button>
        </div>

        <div className="wallet-bottom-body">
          {bottomTab === "strategies" && (
            loadingPortfolio && strategies.length === 0 ? (
              <TableSkeletonRows cols={7} rows={5} />
            ) : strategies.length === 0 ? (
              <div className="wallet-empty-state">No strategies registered yet.</div>
            ) : (
              <div className="wallet-table-scroll">
                <table className="wallet-data-table">
                  <thead>
                    <tr>
                      <th>Strategy</th>
                      <th>Entry Trigger</th>
                      <th>Exit / Sell</th>
                      <th>Action</th>
                      <th>State</th>
                      <th>Runs</th>
                      <th>Controls</th>
                    </tr>
                  </thead>
                  <tbody>
                    {strategies.map((s) => {
                      const entry = s.triggers?.[0];
                      const exit = s.exitTriggers?.[0];
                      const act = s.actions?.[0];
                      const isActive = s.cronStatus === "active";
                      const isFailed = s.cronStatus === "failed";
                      const countdown = isActive ? formatWillRunIn(s.nextRunAt, nowMs) : null;
                      return (
                        <tr key={s.id}>
                          <td>
                            <div className="strat-cell-title">{s.title}</div>
                            <div className="strat-cell-sub">{act?.venue === "jupiter" ? "raydium" : act?.venue || "raydium"}</div>
                          </td>
                          <td className="font-mono">
                            {entry ? `${entry.targetAsset} ${entry.type} ${entry.operator} ${entry.value}` : "-"}
                          </td>
                          <td className="font-mono">
                            {exit ? `${exit.type} ${exit.operator} ${exit.value}` : "-"}
                          </td>
                          <td className="font-mono">
                            {act ? `${act.type.toUpperCase()} $${act.amount}` : "-"}
                          </td>
                          <td>
                            <span className={`cron-state-pill ${isFailed ? "failed" : isActive ? "active" : "paused"}`}>
                              {s.cronStatus === "executing"
                                ? "Executing..."
                                : countdown
                                  ? `Will run in ${countdown}`
                                  : `${s.cronStatus || "paused"} · ${s.positionState || "idle"}`}
                            </span>
                          </td>
                          <td className="font-mono">
                            {s.executionCount || 0}
                            {s.maxExecutions ? ` / ${s.maxExecutions}` : ""}
                          </td>
                          <td>
                            <div className="wallet-row-actions">
                              <button
                                className="sk-btn-sm"
                                disabled={busyId === s.id}
                                onClick={() => handleToggleCron(s)}
                              >
                                {isActive ? "Pause" : "Start"}
                              </button>
                              <button
                                className="sk-btn-sm accent"
                                disabled={busyId === s.id}
                                onClick={() => handleTickCron(s.id)}
                              >
                                Tick
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          )}

          {bottomTab === "positions" && (
            loadingPortfolio && positions.length === 0 ? (
              <TableSkeletonRows cols={7} rows={4} />
            ) : positions.length === 0 ? (
              <div className="wallet-empty-state">No open positions.</div>
            ) : (
              <div className="wallet-table-scroll">
                <table className="wallet-data-table">
                  <thead>
                    <tr>
                      <th>Asset</th>
                      <th>Side</th>
                      <th>Venue</th>
                      <th>Size</th>
                      <th>Entry / Mark</th>
                      <th>Unrealized PnL</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {positions.map((pos) => {
                      const mark = pos.markPrice ?? pos.entryPrice;
                      const pnl = pos.unrealizedPnlUsd ?? 0;
                      const pnlPct = pos.unrealizedPnlPercent ?? 0;
                      const isPos = pnl >= 0;
                      return (
                        <tr
                          key={pos.id}
                          className="wallet-position-row"
                          onClick={() => onOpenToken?.(pos.asset)}
                          style={{ cursor: onOpenToken ? "pointer" : "default" }}
                        >
                          <td>
                            <div className="wallet-asset-inline">
                              <span className="spl-chip-icon"><TokenBadge symbol={pos.asset.toLowerCase()} /></span>
                              <span className="font-mono">{pos.asset}</span>
                            </div>
                          </td>
                          <td>{pos.side.toUpperCase()} ({pos.leverage}x)</td>
                          <td>{pos.venue === "pacifica" ? "Pacifica (USDP)" : pos.venue}</td>
                          <td className="font-mono">
                            ${pos.sizeUsd.toFixed(2)}
                            {pos.sizeAsset ? <span className="strat-cell-sub"> ({pos.sizeAsset} {pos.asset})</span> : null}
                          </td>
                          <td className="font-mono">
                            ${pos.entryPrice.toLocaleString("en-US")}
                            {mark > 0 ? (
                              <span className="strat-cell-sub inline-arrow-sub">
                                <ArrowRightIcon size={11} /> ${mark.toLocaleString("en-US")}
                              </span>
                            ) : null}
                          </td>
                          <td className={`font-mono ${isPos ? "text-emerald" : "text-coral"}`}>
                            {pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} ({pnlPct >= 0 ? "+" : ""}{pnlPct.toFixed(2)}%)
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <div className="wallet-row-actions">
                              {onOpenToken && (
                                <button
                                  className="sk-btn-sm accent"
                                  onClick={() => onOpenToken(pos.asset)}
                                >
                                  Chart
                                </button>
                              )}
                              <button
                                className="sk-btn-sm"
                                onClick={() => onSendPrompt(`close ${pos.asset} position`)}
                              >
                                Close
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          )}

          {bottomTab === "activity" && (
            loadingPortfolio && activityTrades.length === 0 ? (
              <TableSkeletonRows cols={7} rows={5} />
            ) : activityTrades.length === 0 ? (
              <div className="wallet-empty-state">No executed trades recorded yet.</div>
            ) : (
              <div className="wallet-table-scroll">
                <table className="wallet-data-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Asset</th>
                      <th>Type</th>
                      <th>Venue</th>
                      <th>Price</th>
                      <th>Size</th>
                      <th>PnL</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activityTrades.map((t) => (
                      <tr key={t.id}>
                        <td className="font-mono">{t.timestamp}</td>
                        <td>
                          <div className="wallet-asset-inline">
                            <span className="spl-chip-icon"><TokenBadge symbol={t.pair.toLowerCase().includes("btc") ? "btc" : "sol"} /></span>
                            <span className="font-mono">{t.pair}</span>
                          </div>
                        </td>
                        <td>{t.type}</td>
                        <td>{t.venue}</td>
                        <td className="font-mono">${t.price}</td>
                        <td className="font-mono">${t.amount}</td>
                        <td className={`font-mono ${t.pnlUsd >= 0 ? "text-emerald" : "text-coral"}`}>
                          {t.pnlUsd >= 0 ? "+" : ""}${t.pnlUsd.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}

          {bottomTab === "logs" && (
            loadingPortfolio && cronLogs.length === 0 ? (
              <TableSkeletonRows cols={5} rows={5} />
            ) : cronLogs.length === 0 ? (
              <div className="wallet-empty-state">No cronjob ticks recorded yet.</div>
            ) : (
              <div className="wallet-table-scroll">
                <table className="wallet-data-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Strategy</th>
                      <th>Phase</th>
                      <th>Observed vs Target</th>
                      <th>Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cronLogs.map((log, i) => {
                      const isFailed = log.status === "failed" || Boolean(log.error);
                      const isExecuted = log.status === "executed" || (log.triggered && !isFailed);
                      const ticker = extractCronTicker(log);
                      const venue = extractCronVenue(log);
                      const resultText = log.error || log.actionTaken || (isExecuted ? "Executed" : "Waiting");
                      const statusClass = isFailed ? "failed" : isExecuted ? "active" : "paused";
                      return (
                        <tr key={`${log.strategyId}-${i}`}>
                          <td className="font-mono">{new Date(log.timestamp).toLocaleTimeString()}</td>
                          <td>{log.strategyTitle}</td>
                          <td>
                            <span className="cron-phase-badge font-mono">{log.phase.toUpperCase()}</span>
                          </td>
                          <td className="font-mono">
                            {log.observedValue} / {log.targetValue} ({log.metric})
                          </td>
                          <td>
                            <div className="cron-result-cell" title={resultText}>
                              <span className={`cron-result-pill ${statusClass}`}>
                                <span className="cron-result-icon">
                                  {isFailed ? (
                                    <XCircleIcon size={13} />
                                  ) : isExecuted ? (
                                    <CheckCircleIcon size={13} />
                                  ) : (
                                    <ClockIcon size={13} />
                                  )}
                                </span>
                                {ticker && (
                                  <span className="cron-result-ticker">
                                    <span className="cron-result-token-icon">
                                      <TokenBadge symbol={ticker.toLowerCase()} />
                                    </span>
                                    <span className="font-mono">{ticker}</span>
                                  </span>
                                )}
                                {venue && <span className="cron-result-venue">{venue}</span>}
                                <span className="cron-result-summary">{resultText}</span>
                              </span>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          )}

          {bottomTab === "security" && (
            <form className="security-settings-panel" onSubmit={handleSaveSecurity}>
              <div className="security-header-row">
                <div>
                  <div className="security-title-row">
                    <ShieldIcon size={15} />
                    <span className="security-title">Trading Security Settings</span>
                    <span className={`cron-state-pill ${permitActive ? "active" : "paused"}`}>
                      {permitActive ? "Protected" : "Off"}
                    </span>
                  </div>
                  <p className="security-subtitle">
                    Set maximum daily spending and slippage tolerance enforced on every agent trade and cron execution.
                  </p>
                </div>
                {onChainPermit?.pdaAddress && (
                  <a
                    href={onChainPermit.explorerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="sk-sg-link font-mono security-pda-link"
                  >
                    PDA {onChainPermit.pdaAddress.slice(0, 6)}...{onChainPermit.pdaAddress.slice(-4)} ↗
                  </a>
                )}
              </div>

              {isPollarOnlySession && (
                <div className="security-pollar-boundary" role="status">
                  <div className="security-pollar-boundary-head">
                    <div className="security-pollar-boundary-title">
                      <InfoIcon size={14} />
                      <span>Pollar Session · Backend-Enforced Guardrails</span>
                    </div>
                    <button
                      type="button"
                      className="sk-btn-sm"
                      onClick={() => setWalletModalVisible(true)}
                    >
                      <WalletIcon size={12} />
                      <span>Connect External Wallet</span>
                    </button>
                  </div>
                  <p className="security-pollar-boundary-desc">
                    Daily Spend Limit, Max Slippage, and Ask / Auto execution rules are enforced by backend{" "}
                    <code>PermitService</code> and your managed Agent Wallet. Owner-signed on-chain Anchor{" "}
                    <code>create_permit</code> / <code>revoke_permit</code> transactions require connecting an external
                    Solana wallet (Phantom, Solflare, or Backpack) via <strong>WalletMultiButton</strong>, because Pollar
                    Solana SDK exposes <code>sendPayment</code> only and does not sign raw Anchor instructions.
                  </p>
                </div>
              )}

              <div className="security-settings-grid">
                <div className="security-field-card">
                  <div className="security-field-head">
                    <label htmlFor="sec-daily-limit" className="security-label">Daily Spend Limit</label>
                    <span className="font-mono security-usage-text">
                      Used today: ${(onChainPermit?.spentTodayUsd ?? 0).toFixed(2)} / $
                      {(Number(dailyLimitInput) || 0).toFixed(0)}
                    </span>
                  </div>
                  <div className="security-input-wrap">
                    <span className="security-unit-prefix font-mono">$</span>
                    <input
                      id="sec-daily-limit"
                      type="number"
                      min={1}
                      max={100000}
                      step="1"
                      className="security-input font-mono"
                      value={dailyLimitInput}
                      onChange={(e) => setDailyLimitInput(e.target.value)}
                    />
                    <span className="security-unit-suffix font-mono">USD / day</span>
                  </div>
                  <div className="security-preset-chips">
                    {DAILY_LIMIT_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`security-chip font-mono ${Number(dailyLimitInput) === preset ? "active" : ""}`}
                        onClick={() => setDailyLimitInput(String(preset))}
                      >
                        ${preset.toLocaleString("en-US")}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="security-field-card">
                  <div className="security-field-head">
                    <label htmlFor="sec-max-slippage" className="security-label">Max Slippage</label>
                    <span className="font-mono security-usage-text">
                      {Math.round((Number(slippagePctInput) || 0) * 100)} bps · 0.05% – 5.00%
                    </span>
                  </div>
                  <div className="security-input-wrap">
                    <input
                      id="sec-max-slippage"
                      type="number"
                      min={0.05}
                      max={5}
                      step="0.05"
                      className="security-input font-mono"
                      value={slippagePctInput}
                      onChange={(e) => setSlippagePctInput(e.target.value)}
                    />
                    <span className="security-unit-suffix font-mono">%</span>
                  </div>
                  <div className="security-preset-chips">
                    {SLIPPAGE_PCT_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`security-chip font-mono ${Math.abs(Number(slippagePctInput) - preset) < 0.001 ? "active" : ""}`}
                        onClick={() => setSlippagePctInput(preset.toFixed(2))}
                      >
                        {preset.toFixed(2)}%
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="security-field-card">
                <div className="security-field-head">
                  <span className="security-label">Agent Execution Permission</span>
                  <span className="font-mono security-usage-text">
                    {executionMode === "ask" ? "Requires Approve button click" : "Executes automatically within limits"}
                  </span>
                </div>
                <div className="security-preset-chips">
                  <button
                    type="button"
                    className={`security-chip ${executionMode === "ask" ? "active" : ""}`}
                    onClick={() => onChangeExecutionMode("ask")}
                  >
                    Ask (Confirm every trade)
                  </button>
                  <button
                    type="button"
                    className={`security-chip ${executionMode === "auto" ? "active" : ""}`}
                    onClick={() => onChangeExecutionMode("auto")}
                  >
                    Auto (Instant within daily limits)
                  </button>
                </div>
              </div>

              <div className="security-actions-row">
                <div className="security-actions-left">
                  <MetalFx preset="silver" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                    <button
                      type="submit"
                      className="sk-btn-sm accent"
                      disabled={securitySaving}
                    >
                      {securitySaving
                        ? "Saving..."
                        : permitActive
                          ? "Save Security Limits"
                          : "Save & Enable Security"}
                    </button>
                  </MetalFx>
                  {permitActive && (
                    <button
                      type="button"
                      className="sk-btn-sm danger"
                      disabled={securitySaving}
                      onClick={handleDisableSecurity}
                    >
                      Disable Security
                    </button>
                  )}
                </div>
                {securityNotice && (
                  <span className={`security-notice ${securityNotice.kind === "err" ? "error" : "ok"}`}>
                    {securityNotice.text}
                  </span>
                )}
              </div>
            </form>
          )}
        </div>
      </div>

      {transferOpen && activeWallet && (
        <div
          className="wallet-transfer-backdrop"
          onClick={closeTransferModal}
          role="presentation"
        >
          <div
            className="wallet-transfer-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="transfer-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="wallet-transfer-head">
              <div className="wallet-transfer-title-wrap">
                <span className="wallet-transfer-icon-badge">
                  <SendIcon size={15} />
                </span>
                <div>
                  <h2 id="transfer-modal-title" className="wallet-transfer-title">
                    Send / Withdraw
                  </h2>
                  <div className="wallet-transfer-subtitle font-mono">
                    From {activeWallet.label || "Agent Wallet"} ({activeWallet.agentAddress.slice(0, 6)}...{activeWallet.agentAddress.slice(-4)})
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="wallet-transfer-close"
                onClick={closeTransferModal}
                disabled={transferLoading}
                aria-label="Close Send / Withdraw modal"
              >
                <CloseIcon size={15} />
              </button>
            </div>

            {transferResult ? (
              <div className="wallet-transfer-success-card">
                <div className="wallet-transfer-success-head">
                  <CheckIcon size={15} />
                  <span>Transfer Confirmed on Devnet</span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>Sent</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {transferResult.amount} {transferResult.asset}
                  </span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>From</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {transferResult.agentAddress.slice(0, 6)}...{transferResult.agentAddress.slice(-4)}
                  </span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>To</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {transferResult.destinationAddress.slice(0, 6)}...{transferResult.destinationAddress.slice(-4)}
                    {transferResult.destinationAddress === mainWalletAddress ? " (My Wallet)" : ""}
                  </span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>Signature</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {transferResult.txSignature.slice(0, 10)}...{transferResult.txSignature.slice(-8)}
                  </span>
                </div>
                <a
                  href={transferResult.explorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="wallet-transfer-explorer-link"
                >
                  <span>Explorer</span>
                  <ExternalLinkIcon size={13} />
                </a>
                <div className="wallet-transfer-footer">
                  <button
                    type="button"
                    className="sk-btn-sm"
                    onClick={() => resetTransferForm(transferAsset)}
                  >
                    Send Another
                  </button>
                  <MetalFx preset="silver" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                    <button
                      type="button"
                      className="sk-btn-sm accent"
                      onClick={closeTransferModal}
                    >
                      Done
                    </button>
                  </MetalFx>
                </div>
              </div>
            ) : (
              <form onSubmit={handleReviewTransfer} className="wallet-transfer-section">
                <div className="wallet-transfer-section">
                  <div className="wallet-transfer-label-row">
                    <span className="wallet-transfer-label">Asset</span>
                    <span className="wallet-transfer-avail font-mono">
                      Available: {selectedAssetAvail.toFixed(selectedAssetMeta.decimals)} {transferAsset}
                    </span>
                  </div>
                  <div className="wallet-transfer-asset-grid">
                    {TRANSFER_ASSETS.map((item) => {
                      const avail = getAvailableForAsset(item.symbol);
                      const isActive = transferAsset === item.symbol;
                      return (
                        <button
                          key={item.symbol}
                          type="button"
                          className={`wallet-transfer-asset-btn ${isActive ? "active" : ""}`}
                          onClick={() => handleSelectTransferAsset(item.symbol)}
                          disabled={transferLoading}
                        >
                          <span className="wallet-transfer-asset-left">
                            <span className="spl-chip-icon">
                              <TokenBadge symbol={item.badge} />
                            </span>
                            <span>{item.symbol}</span>
                          </span>
                          <span className="wallet-transfer-asset-bal font-mono">
                            {avail.toFixed(item.decimals)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="wallet-transfer-section">
                  <div className="wallet-transfer-label-row">
                    <label htmlFor="transfer-dest-input" className="wallet-transfer-label">
                      Destination Address
                    </label>
                    <button
                      type="button"
                      className="wallet-transfer-quick-btn"
                      onClick={handleFillMyWallet}
                      disabled={!mainWalletAddress || transferLoading}
                      title={mainWalletAddress ? `Withdraw to ${mainWalletAddress}` : "Main wallet unavailable"}
                    >
                      <WalletIcon size={12} />
                      <span>
                        My Wallet ({mainWalletAddress ? `${mainWalletAddress.slice(0, 4)}...${mainWalletAddress.slice(-4)}` : "N/A"})
                      </span>
                    </button>
                  </div>
                  <div className="wallet-transfer-input-wrap">
                    <input
                      id="transfer-dest-input"
                      type="text"
                      className="wallet-transfer-input font-mono"
                      placeholder="Paste Solana destination address"
                      value={transferDest}
                      disabled={transferLoading || transferStep === "confirm"}
                      onChange={(e) => {
                        setTransferDest(e.target.value);
                        setTransferError(null);
                      }}
                    />
                  </div>
                  {isDestMainWallet && (
                    <span className="wallet-transfer-hint">
                      Withdrawing directly to your connected main wallet.
                    </span>
                  )}
                </div>

                <div className="wallet-transfer-section">
                  <div className="wallet-transfer-label-row">
                    <label htmlFor="transfer-amount-input" className="wallet-transfer-label">
                      Amount ({transferAsset})
                    </label>
                    {transferSendAll && (
                      <span className="wallet-transfer-avail font-mono">
                        Send All enabled
                      </span>
                    )}
                  </div>
                  <div className="wallet-transfer-input-wrap">
                    <input
                      id="transfer-amount-input"
                      type="number"
                      min="0"
                      step="any"
                      className="wallet-transfer-input font-mono"
                      placeholder="0.00"
                      value={transferAmount}
                      disabled={transferLoading || transferStep === "confirm"}
                      onChange={(e) => {
                        setTransferAmount(e.target.value);
                        setTransferSendAll(false);
                        setTransferError(null);
                      }}
                    />
                    <button
                      type="button"
                      className={`wallet-transfer-max-btn ${transferSendAll ? "active" : ""}`}
                      onClick={handleMaxTransfer}
                      disabled={transferLoading || transferStep === "confirm"}
                    >
                      Max
                    </button>
                  </div>
                  {transferAsset === "SOL" && (
                    <span className="wallet-transfer-hint">
                      Max reserves 0.00001 SOL for transaction fee.
                    </span>
                  )}
                </div>

                <div className={`wallet-transfer-preview ${transferStep === "confirm" ? "confirming" : ""}`}>
                  <div className="wallet-transfer-preview-title">
                    {transferStep === "confirm" ? "Confirm On-Chain Transfer" : "Transfer Preview"}
                  </div>
                  <div className="wallet-transfer-preview-row">
                    <span>Sender</span>
                    <span className="wallet-transfer-preview-val font-mono">
                      Agent Wallet ({activeWallet.agentAddress.slice(0, 6)}...{activeWallet.agentAddress.slice(-4)})
                    </span>
                  </div>
                  <div className="wallet-transfer-preview-row">
                    <span>Recipient</span>
                    <span className="wallet-transfer-preview-val font-mono">
                      {transferDest.trim()
                        ? `${transferDest.trim().slice(0, 6)}...${transferDest.trim().slice(-4)}${isDestMainWallet ? " (My Wallet)" : ""}`
                        : "Not set"}
                    </span>
                  </div>
                  <div className="wallet-transfer-preview-row">
                    <span>Amount</span>
                    <span className="wallet-transfer-preview-val font-mono">
                      {transferSendAll
                        ? `Max (~${transferAmount || "0"} ${transferAsset})`
                        : `${transferAmount || "0"} ${transferAsset}`}
                    </span>
                  </div>
                </div>

                {transferError && (
                  <div className="wallet-transfer-error" role="alert">
                    {transferError}
                  </div>
                )}

                <div className="wallet-transfer-footer">
                  {transferStep === "confirm" ? (
                    <>
                      <button
                        type="button"
                        className="sk-btn-sm"
                        onClick={() => setTransferStep("edit")}
                        disabled={transferLoading}
                      >
                        Back
                      </button>
                      <MetalFx preset="silver" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                        <button
                          type="button"
                          className="sk-btn-sm accent"
                          onClick={handleConfirmTransfer}
                          disabled={transferLoading}
                        >
                          {transferLoading ? "Sending..." : "Confirm & Send"}
                        </button>
                      </MetalFx>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="sk-btn-sm"
                        onClick={closeTransferModal}
                      >
                        Cancel
                      </button>
                      <MetalFx preset="silver" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                        <button type="submit" className="sk-btn-sm accent">
                          Review Transfer
                        </button>
                      </MetalFx>
                    </>
                  )}
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {depositOpen && activeWallet && isPollarSession && (
        <div
          className="wallet-transfer-backdrop"
          onClick={closeDepositModal}
          role="presentation"
        >
          <div
            className="wallet-transfer-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pollar-deposit-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="wallet-transfer-head">
              <div className="wallet-transfer-title-wrap">
                <span className="wallet-transfer-icon-badge">
                  <DepositIcon size={15} />
                </span>
                <div>
                  <h2 id="pollar-deposit-modal-title" className="wallet-transfer-title">
                    Deposit via Pollar
                  </h2>
                  <div className="wallet-transfer-subtitle font-mono inline-arrow-sub">
                    <span>
                      {pollarAuth.solanaAddress.slice(0, 6)}...{pollarAuth.solanaAddress.slice(-4)}
                    </span>
                    <ArrowRightIcon size={11} />
                    <span>
                      {activeWallet.label || "Agent Wallet"} ({activeWallet.agentAddress.slice(0, 6)}...
                      {activeWallet.agentAddress.slice(-4)})
                    </span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="wallet-transfer-close"
                onClick={closeDepositModal}
                disabled={depositLoading}
                aria-label="Close Deposit via Pollar modal"
              >
                <CloseIcon size={15} />
              </button>
            </div>

            {depositResult ? (
              <div className="wallet-transfer-success-card">
                <div className="wallet-transfer-success-head">
                  <CheckIcon size={15} />
                  <span>
                    {depositResult.status === "success"
                      ? "Pollar Deposit Confirmed on Devnet"
                      : "Pollar Deposit Submitted (Pending Confirmation)"}
                  </span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>Deposited</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {depositResult.humanAmount} {depositResult.asset}
                  </span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>Atomic Base Units</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {depositResult.atomicAmount}
                  </span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>Destination Agent Wallet</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {depositResult.destination.slice(0, 6)}...{depositResult.destination.slice(-4)}
                  </span>
                </div>
                <div className="wallet-transfer-preview-row">
                  <span>Tx Signature</span>
                  <span className="wallet-transfer-preview-val font-mono">
                    {depositResult.hash.slice(0, 10)}...{depositResult.hash.slice(-8)}
                  </span>
                </div>
                <a
                  href={depositResult.explorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="wallet-transfer-explorer-link"
                >
                  <span>View on Solana Explorer</span>
                  <ExternalLinkIcon size={13} />
                </a>
                <div className="wallet-transfer-footer">
                  <button
                    type="button"
                    className="sk-btn-sm"
                    onClick={() => resetDepositForm(depositAsset)}
                  >
                    Deposit Another
                  </button>
                  <MetalFx preset="silver" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                    <button
                      type="button"
                      className="sk-btn-sm accent"
                      onClick={closeDepositModal}
                    >
                      Done
                    </button>
                  </MetalFx>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmitPollarDeposit} className="wallet-transfer-section">
                <div className="wallet-transfer-section">
                  <div className="wallet-transfer-label-row">
                    <span className="wallet-transfer-label">Select Devnet Asset</span>
                    <span className="wallet-transfer-avail font-mono">
                      10^{selectedDepositMeta.tokenDecimals} base units
                    </span>
                  </div>
                  <div className="wallet-transfer-asset-grid">
                    {DEPOSIT_ASSETS.map((item) => {
                      const isActive = depositAsset === item.symbol;
                      const mintAddr = resolveMintForDepositAsset(item.symbol);
                      return (
                        <button
                          key={item.symbol}
                          type="button"
                          className={`wallet-transfer-asset-btn ${isActive ? "active" : ""}`}
                          onClick={() => handleSelectDepositAsset(item.symbol)}
                          disabled={depositLoading}
                        >
                          <span className="wallet-transfer-asset-left">
                            <span className="spl-chip-icon">
                              <TokenBadge symbol={item.badge} />
                            </span>
                            <span>{item.symbol}</span>
                          </span>
                          <span className="wallet-transfer-asset-bal font-mono">
                            {mintAddr ? `${mintAddr.slice(0, 4)}...${mintAddr.slice(-4)}` : "Native"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="wallet-transfer-section">
                  <div className="wallet-transfer-label-row">
                    <label htmlFor="pollar-deposit-amount" className="wallet-transfer-label">
                      Amount ({depositAsset})
                    </label>
                    <span className="wallet-transfer-avail font-mono">
                      {"atomic" in depositBaseUnitsPreview
                        ? `${Number(depositBaseUnitsPreview.atomic).toLocaleString("en-US")} base units`
                        : "Enter positive amount"}
                    </span>
                  </div>
                  <div className="wallet-transfer-input-wrap">
                    <input
                      id="pollar-deposit-amount"
                      type="text"
                      inputMode="decimal"
                      className="wallet-transfer-input font-mono"
                      placeholder={depositAsset === "USDC" || depositAsset === "dUSDC" ? "10" : depositAsset === "dRAY" ? "5" : "0.5"}
                      value={depositAmount}
                      disabled={depositLoading}
                      onChange={(e) => {
                        setDepositAmount(e.target.value);
                        setDepositError(null);
                      }}
                    />
                  </div>
                  <div className="wallet-deposit-presets">
                    {selectedDepositMeta.presets.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`security-chip font-mono ${depositAmount.trim() === preset ? "active" : ""}`}
                        onClick={() => {
                          setDepositAmount(preset);
                          setDepositError(null);
                        }}
                        disabled={depositLoading}
                      >
                        {preset} {depositAsset}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="wallet-transfer-preview">
                  <div className="wallet-transfer-preview-title">Pollar Transfer Details</div>
                  <div className="wallet-transfer-preview-row">
                    <span>From Pollar</span>
                    <span className="wallet-transfer-preview-val font-mono">
                      {pollarAuth.solanaAddress.slice(0, 6)}...{pollarAuth.solanaAddress.slice(-4)}
                    </span>
                  </div>
                  <div className="wallet-transfer-preview-row">
                    <span>To Agent Wallet</span>
                    <span className="wallet-transfer-preview-val font-mono">
                      {activeWallet.agentAddress.slice(0, 6)}...{activeWallet.agentAddress.slice(-4)}
                    </span>
                  </div>
                  <div className="wallet-transfer-preview-row">
                    <span>Mint</span>
                    <span className="wallet-transfer-preview-val font-mono">
                      {selectedDepositMint
                        ? `${selectedDepositMint.slice(0, 6)}...${selectedDepositMint.slice(-6)}`
                        : "Native SOL"}
                    </span>
                  </div>
                </div>

                <div className="wallet-deposit-sponsor-note">
                  <InfoIcon size={14} />
                  <span>
                    When transfer sponsorship is enabled in Pollar Dashboard, the Solana GAS wallet sponsors SPL transfer
                    fees so you can deposit {depositAsset} without holding SOL first.
                  </span>
                </div>

                {depositError && (
                  <div className="wallet-transfer-error" role="alert">
                    {depositError}
                  </div>
                )}

                <div className="wallet-transfer-footer">
                  <button
                    type="button"
                    className="sk-btn-sm"
                    onClick={closeDepositModal}
                    disabled={depositLoading}
                  >
                    Cancel
                  </button>
                  <MetalFx preset="silver" theme="dark" strength={0.9} borderRadius={8} className="metal-inline-wrap">
                    <button
                      type="submit"
                      className="sk-btn-sm accent"
                      disabled={depositLoading || !pollarAuth.sendPayment}
                    >
                      {depositLoading ? "Depositing..." : `Deposit ${depositAmount || "0"} ${depositAsset}`}
                    </button>
                  </MetalFx>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
