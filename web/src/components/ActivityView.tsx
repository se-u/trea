import React, { useState, useEffect } from "react";
import { PaperTrade } from "../types";
import { ActivityFeedEntry, ActivityFeedList, formatRelativeTime } from "./ActivityFeedList";

interface ActivityViewProps {
  paperTrades: PaperTrade[];
}

export function ActivityView({ paperTrades }: ActivityViewProps) {
  const [filter, setFilter] = useState<"all" | "sol" | "btc">("all");
  const [backendTrades, setBackendTrades] = useState<PaperTrade[]>([]);
  const [loadingActivity, setLoadingActivity] = useState(true);

  useEffect(() => {
    let isMounted = true;
    async function fetchTrades() {
      try {
        const res = await fetch("http://localhost:3001/paper-trades/all");
        if (res.ok) {
          const raw = await res.json();
          if (Array.isArray(raw) && isMounted) {
            const mapped: PaperTrade[] = raw.map((t: any) => ({
              id: t.id || `trade-${t.timestamp}`,
              timestamp: t.timestamp || new Date().toISOString(),
              type: (t.type || t.actionType || "TRADE").toString().toUpperCase().replace(/_/g, " "),
              pair: t.asset ? (t.type?.includes("spot") ? `${t.asset}/USDC` : `${t.asset}-PERP`) : "SOL-PERP",
              price: Number(t.entryPrice ?? t.fillPrice ?? 0),
              amount: Number(t.amount ?? t.sizeUsd ?? 0),
              venue: t.venue === "pacifica" ? "Pacifica" : "Raydium",
              pnlUsd: Number(t.pnlUsd ?? t.realizedPnl ?? 0),
              pnlPercent: Number(t.pnlPercent ?? 0),
            }));
            setBackendTrades(mapped);
          }
        }
      } catch {
        // keep empty
      } finally {
        if (isMounted) setLoadingActivity(false);
      }
    }

    fetchTrades();
    const interval = setInterval(fetchTrades, 6000);
    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, []);

  const combinedTrades = backendTrades.length > 0 ? backendTrades : paperTrades;
  const showSkeleton = loadingActivity && combinedTrades.length === 0;

  const filteredTrades = combinedTrades.filter((t) => {
    if (filter === "sol") return t.pair.toLowerCase().includes("sol");
    if (filter === "btc") return t.pair.toLowerCase().includes("btc");
    return true;
  });

  const totalPnlUsd = combinedTrades.reduce((acc, t) => acc + (t.pnlUsd || 0), 0);
  const totalVolume = combinedTrades.reduce((acc, t) => acc + (t.amount || 0), 0);

  const feedEntries: ActivityFeedEntry[] = filteredTrades.map((trade) => {
    const pLower = trade.pair.toLowerCase();
    const tokenSym: ActivityFeedEntry["tokenSymbol"] = pLower.includes("btc")
      ? "btc"
      : pLower.includes("dray")
        ? "dray"
        : pLower.includes("dusdc")
          ? "dusdc"
          : "sol";
    const tUpper = trade.type.toUpperCase();
    const verb = tUpper.includes("SHORT")
      ? "Short"
      : tUpper.includes("LONG")
        ? "Long"
        : tUpper.includes("SELL") || tUpper.includes("CLOSE")
          ? "Sold"
          : "Bought";
    const venueKey: ActivityFeedEntry["venue"] = trade.venue.toLowerCase().includes("pacifica")
      ? "pacifica"
      : "raydium";
    const isPerp = venueKey === "pacifica" || trade.pair.includes("PERP");
    const unitQty =
      trade.price > 0 && trade.amount > 0 ? (trade.amount / trade.price).toFixed(4) : "";
    const assetName = trade.pair.replace(/\/USDC|-PERP/g, "");

    return {
      id: trade.id,
      tokenSymbol: tokenSym,
      venue: venueKey,
      title: `${verb} ${unitQty ? `${unitQty} ` : ""}${assetName} on ${trade.venue}${isPerp ? " perp" : ""}`,
      actor: "@treasol",
      statusLabel: "Open",
      statusTone: "open",
      timeLabel: formatRelativeTime(trade.timestamp),
      subtitle:
        trade.price > 0
          ? `Fill $${trade.price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : undefined,
      valueText: `$${trade.amount.toFixed(2)}`,
      pnlText:
        trade.pnlUsd !== 0
          ? trade.pnlUsd >= 0
            ? `+$${trade.pnlUsd.toFixed(2)}`
            : `-$${Math.abs(trade.pnlUsd).toFixed(2)}`
          : undefined,
      pnlPositive: trade.pnlUsd >= 0,
    };
  });

  return (
    <div className="activity-view-container">
      {/* Compact 2-Card Stats Summary Bar */}
      <div className="activity-stats-bar two-cols">
        <div className="activity-stat-card">
          <span className="stat-label">Total Executed Volume</span>
          {showSkeleton ? (
            <>
              <span className="sk-skeleton sk-skel-line" style={{ width: 124, height: 26, marginTop: 4 }} />
              <span className="sk-skeleton sk-skel-line" style={{ width: 72, height: 12, marginTop: 6 }} />
            </>
          ) : (
            <>
              <span className="stat-val font-mono">
                ${totalVolume.toLocaleString("en-US", { minimumFractionDigits: 2 })}
              </span>
              <span className="stat-sub">{combinedTrades.length} order(s)</span>
            </>
          )}
        </div>

        <div className="activity-stat-card">
          <span className="stat-label">Net Realized PnL</span>
          {showSkeleton ? (
            <>
              <span className="sk-skeleton sk-skel-line" style={{ width: 110, height: 26, marginTop: 4 }} />
              <span className="sk-skeleton sk-skel-line" style={{ width: 100, height: 12, marginTop: 6 }} />
            </>
          ) : (
            <>
              <span className={`stat-val font-mono ${totalPnlUsd >= 0 ? "highlight-green" : "highlight-red"}`}>
                {totalPnlUsd >= 0 ? "+" : ""}${totalPnlUsd.toFixed(2)}
              </span>
              <span className="stat-sub">Live mark valuation</span>
            </>
          )}
        </div>
      </div>

      {/* Market Filter Pills + Sleek Activity Feed */}
      <div className="activity-feed-toolbar">
        <span className="activity-feed-heading">Recent Activity</span>
        <div className="activity-filter-pills">
          {(["all", "sol", "btc"] as const).map((key) => (
            <button
              key={key}
              type="button"
              className={`activity-filter-pill ${filter === key ? "active" : ""}`}
              onClick={() => setFilter(key)}
            >
              {key === "all" ? "All Markets" : key.toUpperCase()}
            </button>
          ))}
        </div>
      </div>

      <ActivityFeedList
        entries={feedEntries}
        loading={showSkeleton}
        skeletonCount={7}
        emptyText="No trade executions recorded yet."
      />
    </div>
  );
}
