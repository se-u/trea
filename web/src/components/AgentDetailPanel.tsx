import React, { useEffect, useState } from "react";
import { MetalFx } from "metal-fx";
import { ChevronDownIcon, CloseIcon, PlayIcon, SparklesIcon, TextWithArrows, TokenBadge } from "./Icons";
import { ActivityFeedEntry, ActivityFeedList, formatRelativeTime } from "./ActivityFeedList";
import { AgentItem, PaperTrade, CronTickLog } from "../types";
import { useNowMs, formatWillRunIn } from "../hooks/useCountdown";

const API_BASE = "http://localhost:3001";

interface AgentDetailPanelProps {
  agent: AgentItem;
  onClose?: () => void;
  onStartAgent: (agent: AgentItem) => void;
  isRunning: boolean;
  paperTrades: PaperTrade[];
  cronLogs?: CronTickLog[];
  draftStatus?: "pending" | "confirmed" | "cancelled";
  onConfirmDraft?: () => void;
  onCancelDraft?: () => void;
}

interface MarketSnapshotItem {
  mark: number;
  changePct: number;
}

interface DetailRowItem {
  key: string;
  label: string;
  value: string;
  expandable?: boolean;
  hint?: string;
}

function getThemeTileStyle(theme?: AgentItem["theme"]): React.CSSProperties {
  switch (theme) {
    case "amber":
      return { background: "linear-gradient(135deg, #c27820 0%, #8a4f0f 100%)" };
    case "blue":
      return { background: "linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%)" };
    case "purple":
      return { background: "linear-gradient(135deg, #7c3aed 0%, #5b21b6 100%)" };
    case "green":
      return { background: "linear-gradient(135deg, #16a34a 0%, #15803d 100%)" };
    case "olive":
      return { background: "linear-gradient(135deg, #65a30d 0%, #4d7c0f 100%)" };
    case "teal":
    default:
      return { background: "linear-gradient(135deg, #2d8a80 0%, #1c5f58 100%)" };
  }
}

export function AgentDetailPanel({
  agent,
  onClose,
  onStartAgent,
  isRunning,
  paperTrades,
  cronLogs = [],
  draftStatus,
  onConfirmDraft,
  onCancelDraft,
}: AgentDetailPanelProps) {
  const [activeTab, setActiveTab] = useState<"overview" | "activity">("overview");
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [markets, setMarkets] = useState<Record<string, MarketSnapshotItem>>({
    SOL: { mark: 84.5, changePct: 1.42 },
    BTC: { mark: 68500, changePct: 0.85 },
  });

  const nowMs = useNowMs(Boolean(agent.nextRunAt && (isRunning || agent.cronStatus === "active")));
  const countdownText = formatWillRunIn(agent.nextRunAt, nowMs);
  const latestLog = cronLogs[0];
  const failureReason =
    latestLog && (latestLog.status === "failed" || latestLog.error)
      ? latestLog.error || latestLog.actionTaken
      : null;

  useEffect(() => {
    let active = true;
    fetch(`${API_BASE}/market/prices`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!active || !json?.success || !json?.data) return;
        const next: Record<string, MarketSnapshotItem> = {};
        for (const [sym, key] of [
          ["SOL", "sol"],
          ["BTC", "btc"],
        ] as const) {
          const item = json.data[key];
          if (item?.mark) {
            const mark = parseFloat(item.mark);
            const yest = parseFloat(item.yesterday_price || item.mark);
            const changePct = yest > 0 ? ((mark - yest) / yest) * 100 : 0;
            if (!Number.isNaN(mark)) {
              next[sym] = { mark, changePct };
            }
          }
        }
        if (Object.keys(next).length > 0) {
          setMarkets((prev) => ({ ...prev, ...next }));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [agent.id]);

  const isPerp = agent.strategyParams.venue.toLowerCase().includes("pacifica");
  const shortVenue = isPerp ? "Pacifica" : "Raydium";
  const thesisParts = agent.thesis.split("| Exit:");
  const primaryActionText = thesisParts[0].trim();
  const exitText = thesisParts[1]
    ? thesisParts[1].trim()
    : `Unwinds when opposite condition fires or stopped manually (${agent.strategyParams.maxSlippage} max slippage).`;

  const entryDescription = countdownText
    ? `${agent.strategyParams.trigger} -> next check in ${countdownText}.`
    : `${agent.strategyParams.trigger} -> executes ${agent.strategyParams.action} on ${shortVenue}.`;

  const primaryMarkets = Array.from(
    new Set(
      agent.tokens
        .map((t) => t.toUpperCase())
        .filter((t) => t === "SOL" || t === "BTC" || t === "DRAY")
    )
  );
  const marketSymbols = primaryMarkets.length > 0 ? primaryMarkets : ["SOL"];

  const scheduleMeta =
    agent.cronStatus === "executing"
      ? "Executing now"
      : countdownText
        ? `Will run in ${countdownText}`
        : agent.strategyParams.trigger;

  const exposureRows: DetailRowItem[] = [
    {
      key: "holds",
      label: "Holds",
      value: isPerp ? "Perp longs and shorts" : "Spot SOL & SPL tokens",
      expandable: true,
      hint: `Executes ${agent.strategyParams.action} inside the user's non-custodial Agent Wallet.`,
    },
    {
      key: "venue",
      label: "Venue",
      value: shortVenue,
      expandable: true,
      hint: isPerp
        ? "Pacifica Perpetuals telemetry & order routing."
        : "Raydium Devnet AMM router (transaction-v1-devnet.raydium.io).",
    },
    {
      key: "leverage",
      label: "Leverage",
      value:
        agent.strategyParams.leverage === "1x"
          ? "1x spot (unleveraged)"
          : `${agent.strategyParams.leverage}, up to 2x`,
      expandable: true,
      hint: "Hard safety leverage ceiling capped at 2x across all automated orders.",
    },
    {
      key: "costs",
      label: "Costs",
      value: "Fees, price risk",
      expandable: true,
      hint: `Bounded by ${agent.strategyParams.maxSlippage} slippage cap and Solana network fees.`,
    },
    {
      key: "data",
      label: "Data",
      value: "Pacifica & RPC",
      expandable: true,
      hint: "Live Pacifica oracle mark/funding stream paired with Solana RPC balance state.",
    },
    {
      key: "unwind",
      label: "On unwind",
      value: isPerp ? "USDC on Pacifica" : "USDC in Agent Wallet",
      expandable: true,
      hint: "Settled collateral remains immediately withdrawable from Agent Wallet.",
    },
  ];

  const detailRows: DetailRowItem[] = [
    {
      key: "wallet",
      label: "Wallet",
      value: "Solana",
    },
    {
      key: "access",
      label: "Access",
      value: agent.strategyParams.budget,
      expandable: true,
      hint: "Enforced by revocable daily budget cap, slippage ceiling, and Ask/Auto mode.",
    },
    {
      key: "updated",
      label: "Status",
      value: agent.cronStatus
        ? `${agent.cronStatus.charAt(0).toUpperCase() + agent.cronStatus.slice(1)}${agent.maxExecutions ? ` (${agent.executionCount || 0}/${agent.maxExecutions})` : ""}`
        : draftStatus === "pending"
          ? "Draft"
          : "Ready",
    },
    {
      key: "network",
      label: "Network",
      value: "Solana Devnet",
    },
  ];

  const toggleRow = (key: string, expandable?: boolean) => {
    if (!expandable) return;
    setExpandedRow((prev) => (prev === key ? null : key));
  };

  return (
    <div className="agent-detail-drawer">
      {/* Header matching Strategy Drawer */}
      <div className="detail-drawer-header">
        <div className="detail-header-left">
          <div className="detail-header-icon" style={getThemeTileStyle(agent.theme)}>
            <SparklesIcon size={18} />
          </div>
          <div className="detail-header-meta">
            <div className="detail-header-title">{agent.title}</div>
            <div className="detail-header-sub">
              By {agent.author || "@treasol"} · {scheduleMeta}
            </div>
          </div>
        </div>

        <div className="detail-header-actions">
          {onClose && (
            <button
              type="button"
              className="nav-icon-btn"
              onClick={onClose}
              title="Close drawer"
              aria-label="Close strategy drawer"
            >
              <CloseIcon size={16} />
            </button>
          )}
        </div>
      </div>

      {/* Tabs: Overview | Activity */}
      <div className="detail-tabs-row">
        <button
          type="button"
          className={`detail-tab ${activeTab === "overview" ? "active" : ""}`}
          onClick={() => setActiveTab("overview")}
        >
          Overview
        </button>
        <button
          type="button"
          className={`detail-tab ${activeTab === "activity" ? "active" : ""}`}
          onClick={() => setActiveTab("activity")}
        >
          Activity{cronLogs.length + paperTrades.length > 0 ? ` (${cronLogs.length + paperTrades.length})` : ""}
        </button>
      </div>

      {failureReason && (
        <div className="drawer-error-bubble" role="alert">
          <div className="drawer-error-title">Strategy execution failed</div>
          <div className="drawer-error-text">{failureReason}</div>
        </div>
      )}

      <div className="detail-drawer-scroll">
        {activeTab === "overview" ? (
          <div className="drawer-overview-stack">
            {/* Thesis */}
            <section className="detail-section">
              <h3 className="detail-section-title">Thesis</h3>
              <div className="detail-card-box">
                <p className="detail-thesis-text">
                  {agent.description || primaryActionText}
                </p>
              </div>
            </section>

            {/* Strategy 1 / 2 / 3 */}
            <section className="detail-section">
              <h3 className="detail-section-title">Strategy</h3>
              <div className="detail-card-box detail-steps-list">
                <div className="detail-step-row">
                  <span className="detail-step-num font-mono">1</span>
                  <div className="detail-step-body">
                    <div className="detail-step-heading">Entry</div>
                    <p className="detail-step-desc"><TextWithArrows text={entryDescription} /></p>
                  </div>
                </div>

                <div className="detail-step-row">
                  <span className="detail-step-num font-mono">2</span>
                  <div className="detail-step-body">
                    <div className="detail-step-heading">Exit</div>
                    <p className="detail-step-desc"><TextWithArrows text={exitText} /></p>
                  </div>
                </div>

                <div className="detail-step-row">
                  <span className="detail-step-num font-mono">3</span>
                  <div className="detail-step-body">
                    <div className="detail-step-heading">Size</div>
                    <p className="detail-step-desc">
                      <TextWithArrows text={agent.strategyParams.action} /> capped at {agent.strategyParams.budget} (
                      {agent.strategyParams.leverage}); idle funds wait in USDC inside Agent Wallet.
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* Markets traded */}
            <section className="detail-section">
              <h3 className="detail-section-title">Markets traded</h3>
              <div className="detail-card-box detail-kv-card">
                {marketSymbols.map((sym) => {
                  const snap = markets[sym] || { mark: sym === "BTC" ? 68500 : 84.5, changePct: 0 };
                  const positive = snap.changePct >= 0;
                  return (
                    <div key={sym} className="detail-market-row">
                      <div className="detail-market-left">
                        <div className="detail-market-avatar">
                          <TokenBadge symbol={sym.toLowerCase()} />
                        </div>
                        <div>
                          <div className="detail-market-symbol">{sym}</div>
                          <div className="detail-market-venue">{shortVenue}</div>
                        </div>
                      </div>
                      <div className="detail-market-right font-mono">
                        <div className="detail-market-price">
                          ${snap.mark.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                        <div className={`detail-market-chg ${positive ? "text-emerald" : "text-coral"}`}>
                          {positive ? "+" : ""}
                          {snap.changePct.toFixed(2)}%
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Exposure */}
            <section className="detail-section">
              <h3 className="detail-section-title">Exposure</h3>
              <div className="detail-card-box detail-kv-card">
                {exposureRows.map((row) => {
                  const isOpen = expandedRow === row.key;
                  return (
                    <div key={row.key} className="detail-kv-item">
                      <button
                        type="button"
                        className={`detail-kv-row ${row.expandable ? "clickable" : ""}`}
                        onClick={() => toggleRow(row.key, row.expandable)}
                      >
                        <span className="detail-kv-k">{row.label}</span>
                        <span className="detail-kv-v-wrap">
                          <span className="detail-kv-v">{row.value}</span>
                          {row.expandable && (
                            <span className={`detail-kv-chevron ${isOpen ? "open" : ""}`}>
                              <ChevronDownIcon size={12} />
                            </span>
                          )}
                        </span>
                      </button>
                      {isOpen && row.hint && <div className="detail-kv-hint">{row.hint}</div>}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Details */}
            <section className="detail-section">
              <h3 className="detail-section-title">Details</h3>
              <div className="detail-card-box detail-kv-card">
                {detailRows.map((row) => {
                  const isOpen = expandedRow === row.key;
                  return (
                    <div key={row.key} className="detail-kv-item">
                      <button
                        type="button"
                        className={`detail-kv-row ${row.expandable ? "clickable" : ""}`}
                        onClick={() => toggleRow(row.key, row.expandable)}
                      >
                        <span className="detail-kv-k">{row.label}</span>
                        <span className="detail-kv-v-wrap">
                          <span className="detail-kv-v">{row.value}</span>
                          {row.expandable && (
                            <span className={`detail-kv-chevron ${isOpen ? "open" : ""}`}>
                              <ChevronDownIcon size={12} />
                            </span>
                          )}
                        </span>
                      </button>
                      {isOpen && row.hint && <div className="detail-kv-hint">{row.hint}</div>}
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        ) : (
          <ActivityFeedList
            emptyText="No execution logs or trades recorded yet."
            entries={[
              ...cronLogs.map<ActivityFeedEntry>((log, idx) => {
                const isFailed = log.status === "failed" || Boolean(log.error);
                const isExecuted = log.status === "executed" || (log.triggered && !isFailed);
                const metricLower = String(log.metric || "").toLowerCase();
                const isGeneralScheduleLog = !isExecuted && !isFailed && metricLower === "schedule";
                const upper = `${log.actionTaken || ""} ${log.metric || ""}`.toUpperCase();
                const sym: ActivityFeedEntry["tokenSymbol"] = isGeneralScheduleLog
                  ? "schedule"
                  : upper.includes("BTC")
                    ? "btc"
                    : upper.includes("DRAY")
                      ? "dray"
                      : upper.includes("USDC")
                        ? "usdc"
                        : "sol";
                return {
                  id: `cron-${log.timestamp}-${idx}`,
                  tokenSymbol: sym,
                  venue: isPerp ? "pacifica" : "raydium",
                  title: isFailed
                    ? `Execution failed: ${log.error || log.actionTaken}`
                    : isExecuted
                      ? log.actionTaken || `Executed ${agent.title}`
                      : `Checked ${log.metric} (${log.observedValue} vs ${log.targetValue})`,
                  actor: agent.author || "@treasol",
                  statusLabel: isFailed ? "Failed" : isExecuted ? "Open" : "Check",
                  statusTone: isFailed ? "failed" : isExecuted ? "open" : "muted",
                  timeLabel: formatRelativeTime(log.timestamp),
                  subtitle: `${log.metric} · ${log.observedValue} / ${log.targetValue}`,
                };
              }),
              ...paperTrades.map<ActivityFeedEntry>((t) => {
                const pLower = t.pair.toLowerCase();
                const sym: ActivityFeedEntry["tokenSymbol"] = pLower.includes("btc")
                  ? "btc"
                  : pLower.includes("dray")
                    ? "dray"
                    : pLower.includes("dusdc")
                      ? "dusdc"
                      : "sol";
                const verb = t.type.includes("SHORT")
                  ? "Short"
                  : t.type.includes("LONG")
                    ? "Long"
                    : t.type.includes("SELL")
                      ? "Sold"
                      : "Bought";
                const venueKey: ActivityFeedEntry["venue"] = t.venue.toLowerCase().includes("pacifica")
                  ? "pacifica"
                  : "raydium";
                return {
                  id: t.id,
                  tokenSymbol: sym,
                  venue: venueKey,
                  title: `${verb} ${t.pair} on ${t.venue}${venueKey === "pacifica" ? " perp" : ""}`,
                  actor: agent.author || "@treasol",
                  statusLabel: "Open",
                  statusTone: "open",
                  timeLabel: formatRelativeTime(t.timestamp),
                  subtitle: t.price > 0 ? `@ $${t.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : undefined,
                  valueText: t.amount > 0 ? `$${t.amount.toFixed(2)}` : undefined,
                  pnlText:
                    t.pnlUsd !== 0
                      ? t.pnlUsd > 0
                        ? `+$${t.pnlUsd.toFixed(2)}`
                        : `-$${Math.abs(t.pnlUsd).toFixed(2)}`
                      : undefined,
                  pnlPositive: t.pnlUsd >= 0,
                };
              }),
            ]}
          />
        )}
      </div>

      {/* Footer Action Bar */}
      <div className="detail-drawer-footer">
        {draftStatus === "pending" && onConfirmDraft && onCancelDraft ? (
          <div className="drawer-confirm-row">
            <button type="button" className="sk-cancel-btn lg" onClick={onCancelDraft}>
              Cancel
            </button>
            <MetalFx
              preset="chromatic"
              theme="dark"
              strength={0.95}
              borderRadius={9999}
              className="metal-block-wrap"
            >
              <button type="button" className="sk-confirm-btn lg" onClick={onConfirmDraft}>
                Confirm &amp; Save
              </button>
            </MetalFx>
          </div>
        ) : isRunning ? (
          <button
            type="button"
            className="detail-start-btn running"
            onClick={() => onStartAgent(agent)}
          >
            <PlayIcon size={15} />
            <span>Stop Cronjob</span>
          </button>
        ) : (
          <MetalFx
            preset="chromatic"
            theme="dark"
            strength={0.95}
            borderRadius={9999}
            className="metal-block-wrap"
          >
            <button
              type="button"
              className="detail-start-btn"
              onClick={() => onStartAgent(agent)}
            >
              <PlayIcon size={15} />
              <span>Start &amp; Run Tick</span>
            </button>
          </MetalFx>
        )}
      </div>
    </div>
  );
}
