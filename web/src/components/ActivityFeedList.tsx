import React from "react";
import { ClockIcon, TextWithArrows, TokenBadge } from "./Icons";

export interface ActivityFeedEntry {
  id: string;
  tokenSymbol: "sol" | "btc" | "usdc" | "dusdc" | "dray" | "usdp" | "eth" | "schedule";
  venue: "pacifica" | "raydium" | "jupiter" | "solana";
  title: string;
  actor: string;
  statusLabel?: string;
  statusTone?: "open" | "failed" | "muted";
  timeLabel: string;
  subtitle?: string;
  valueText?: string;
  pnlText?: string;
  pnlPositive?: boolean;
}

interface ActivityFeedListProps {
  entries: ActivityFeedEntry[];
  emptyText?: string;
  loading?: boolean;
  skeletonCount?: number;
}

export function formatRelativeTime(isoOrClock: string): string {
  const parsed = Date.parse(isoOrClock);
  if (!Number.isNaN(parsed)) {
    const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
    if (diffSec < 45) return "just now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }
  return isoOrClock || "just now";
}

function VenueMiniBadge({ venue }: { venue: ActivityFeedEntry["venue"] }) {
  if (venue === "raydium") {
    return (
      <span className="activity-feed-venue-mini raydium" aria-hidden="true">
        <img src="/raydium.png" alt="" className="activity-feed-venue-img" />
      </span>
    );
  }
  if (venue === "pacifica") {
    return (
      <span className="activity-feed-venue-mini raydium" aria-hidden="true">
        <img src="/pacifica.webp" alt="" className="activity-feed-venue-img" />
      </span>
    );
  }
  const letter = venue === "jupiter" ? "J" : "S";
  return (
    <span className={`activity-feed-venue-mini ${venue}`} aria-hidden="true">
      {letter}
    </span>
  );
}

export function ActivityFeedList({
  entries,
  emptyText = "No execution logs or trades recorded yet.",
  loading = false,
  skeletonCount = 6,
}: ActivityFeedListProps) {
  if (loading && entries.length === 0) {
    return (
      <div className="activity-feed-card" aria-hidden="true">
        {Array.from({ length: skeletonCount }).map((_, idx) => (
          <div key={`feed-skel-${idx}`} className="activity-feed-row">
            <div className="activity-feed-avatar-wrap">
              <span className="sk-skeleton sk-skel-circle" style={{ width: 36, height: 36 }} />
            </div>
            <div className="activity-feed-main">
              <span className="sk-skeleton sk-skel-line" style={{ width: idx % 2 === 0 ? "58%" : "44%", height: 14 }} />
              <span className="sk-skeleton sk-skel-line" style={{ width: "36%", height: 11, marginTop: 6 }} />
            </div>
            <div className="activity-feed-right">
              <span className="sk-skeleton sk-skel-line" style={{ width: 58, height: 14 }} />
              <span className="sk-skeleton sk-skel-line" style={{ width: 42, height: 11, marginTop: 5 }} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="activity-feed-card">
        <div className="activity-feed-empty">{emptyText}</div>
      </div>
    );
  }

  return (
    <div className="activity-feed-card">
      {entries.map((entry) => (
        <div
          key={entry.id}
          className={`activity-feed-row ${entry.statusTone === "failed" ? "is-failed" : ""}`}
        >
          <div className="activity-feed-avatar-wrap">
            <div className="activity-feed-avatar-ring">
              {entry.tokenSymbol === "schedule" ? (
                <span className="activity-feed-schedule-badge" aria-hidden="true">
                  <ClockIcon size={15} />
                </span>
              ) : (
                <TokenBadge symbol={entry.tokenSymbol} />
              )}
            </div>
            <VenueMiniBadge venue={entry.venue} />
          </div>

          <div className="activity-feed-main">
            <div className="activity-feed-title" title={entry.title}>
              <TextWithArrows text={entry.title} />
            </div>
            <div className="activity-feed-meta">
              <span className="activity-feed-actor">{entry.actor}</span>
              {entry.statusLabel && (
                <>
                  <span className="activity-feed-dot">·</span>
                  <span className={`activity-feed-status ${entry.statusTone || "muted"}`}>
                    {entry.statusLabel}
                  </span>
                </>
              )}
              <span className="activity-feed-dot">·</span>
              <span>{entry.timeLabel}</span>
              {entry.subtitle && (
                <>
                  <span className="activity-feed-dot">·</span>
                  <span className="activity-feed-sub-extra" title={entry.subtitle}>
                    {entry.subtitle}
                  </span>
                </>
              )}
            </div>
          </div>

          {(entry.valueText || entry.pnlText) && (
            <div className="activity-feed-right font-mono">
              {entry.valueText && <div className="activity-feed-val">{entry.valueText}</div>}
              {entry.pnlText && (
                <div
                  className={`activity-feed-pnl ${
                    entry.pnlPositive ? "text-emerald" : "text-coral"
                  }`}
                >
                  {entry.pnlText}
                </div>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
