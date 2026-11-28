import React, { useEffect, useRef, useState } from "react";
import { MetalFx } from "metal-fx";
import { ChevronLeftIcon, ChevronRightIcon, ShieldIcon, SparklesIcon, TextWithArrows } from "./Icons";
import { QuoteComparisonResult, TxShieldReport } from "../types";

export interface FloatingApprovalRow {
  label: string;
  value: string;
  node?: React.ReactNode;
  highlight?: boolean;
  mono?: boolean;
}

export interface FloatingApprovalItem {
  id: string;
  kind: "execute" | "strategy" | string;
  badge: string;
  meta?: string;
  status: "pending" | "executing" | "failed";
  rows: FloatingApprovalRow[];
  shieldReport?: TxShieldReport;
  quoteComparison?: QuoteComparisonResult;
  error?: string;
  confirmLabel: string;
  executingLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  onInspect?: () => void;
  inspectLabel?: string;
}

interface FloatingApprovalDockProps {
  items: FloatingApprovalItem[];
  globalBusy?: boolean;
}

function shortenPubkeys(text: string): string {
  return text.replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, (addr) => `${addr.slice(0, 4)}...${addr.slice(-4)}`);
}

function getRiskLabel(level: "low" | "medium" | "high"): string {
  if (level === "high") return "High Risk";
  if (level === "medium") return "Medium Risk";
  return "Low Risk";
}

export function FloatingApprovalDock({ items, globalBusy = false }: FloatingApprovalDockProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const prevCountRef = useRef(0);

  useEffect(() => {
    if (items.length === 0) {
      setActiveIndex(0);
    } else if (items.length > prevCountRef.current) {
      setActiveIndex(items.length - 1);
    } else if (activeIndex >= items.length) {
      setActiveIndex(items.length - 1);
    }
    prevCountRef.current = items.length;
  }, [items.length, activeIndex]);

  if (items.length === 0) return null;

  const safeIndex = Math.min(activeIndex, items.length - 1);
  const item = items[safeIndex];
  const isBusy = item.status === "executing" || globalBusy;

  return (
    <div
      className="floating-approval-dock"
      role="region"
      aria-label="Pending execution and strategy approvals"
    >
      <div className={`floating-approval-card kind-${item.kind} status-${item.status}`}>
        <div className="floating-approval-head">
          <div className="floating-approval-badge-group">
            <span className={`floating-approval-badge kind-${item.kind} status-${item.status}`}>
              {item.kind === "strategy" ? <SparklesIcon size={12} /> : <ShieldIcon size={12} />}
              <span>{item.badge}</span>
            </span>
            {item.meta && <span className="floating-approval-meta font-mono">{item.meta}</span>}
          </div>

          <div className="floating-approval-head-right">
            {item.onInspect && (
              <button
                type="button"
                className="floating-approval-inspect-btn"
                onClick={item.onInspect}
              >
                {item.inspectLabel || "Inspect ↗"}
              </button>
            )}
            {items.length > 1 && (
              <div className="floating-approval-pager">
                <button
                  type="button"
                  className="floating-approval-page-btn"
                  onClick={() => setActiveIndex((prev) => (prev - 1 + items.length) % items.length)}
                  aria-label="Previous approval item"
                >
                  <ChevronLeftIcon size={12} />
                </button>
                <span className="floating-approval-page-count font-mono">
                  {safeIndex + 1}/{items.length}
                </span>
                <button
                  type="button"
                  className="floating-approval-page-btn"
                  onClick={() => setActiveIndex((prev) => (prev + 1) % items.length)}
                  aria-label="Next approval item"
                >
                  <ChevronRightIcon size={12} />
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="floating-approval-rows">
          {item.rows.map((row, idx) => (
            <div key={idx} className="floating-approval-row">
              <span className="floating-approval-k">{row.label}</span>
              {row.node ? (
                <div className="floating-approval-v-node" title={row.value}>
                  {row.node}
                </div>
              ) : (
                <span
                  className={`floating-approval-v ${row.highlight ? "highlight" : ""} ${row.mono ? "font-mono" : ""}`}
                  title={row.value}
                >
                  <TextWithArrows text={row.value} />
                </span>
              )}
            </div>
          ))}
        </div>

        {item.quoteComparison && (
          <div
            className="floating-approval-route font-mono"
            title={item.quoteComparison.recommendedReason}
          >
            <span className="floating-approval-route-label">
              Route: {item.quoteComparison.bestVenue}
            </span>
            <span className="floating-approval-route-sep" aria-hidden="true">
              |
            </span>
            <span className="floating-approval-route-delta">
              Delta: {Number(item.quoteComparison.priceDeltaPct.toFixed(2))}%
            </span>
          </div>
        )}

        {item.shieldReport && (
          <div className={`floating-approval-shield risk-${item.shieldReport.riskLevel}`}>
            <div className={`floating-approval-shield-badge risk-${item.shieldReport.riskLevel}`}>
              {getRiskLabel(item.shieldReport.riskLevel)}
            </div>
            {item.shieldReport.warnings.length > 0 ? (
              <div className="floating-approval-shield-desc-list">
                {item.shieldReport.warnings.map((warn, idx) => (
                  <p
                    key={`${warn.code}-${idx}`}
                    className="floating-approval-shield-desc"
                  >
                    <TextWithArrows text={shortenPubkeys(warn.message)} />
                  </p>
                ))}
              </div>
            ) : (
              item.shieldReport.simulationSummary.summary && (
                <p className="floating-approval-shield-desc">
                  {shortenPubkeys(item.shieldReport.simulationSummary.summary)}
                </p>
              )
            )}
          </div>
        )}

        {item.error && <div className="floating-approval-error">{item.error}</div>}

        <div className="floating-approval-actions">
          <button
            type="button"
            className="sk-cancel-btn"
            onClick={item.onCancel}
            disabled={item.status === "executing"}
          >
            {item.cancelLabel || "Cancel"}
          </button>
          <MetalFx
            preset="chromatic"
            theme="dark"
            strength={0.9}
            borderRadius={8}
            className="metal-block-wrap"
          >
            <button
              type="button"
              className="sk-confirm-btn"
              onClick={item.onConfirm}
              disabled={isBusy}
            >
              {item.status === "executing"
                ? item.executingLabel || "Executing..."
                : item.confirmLabel}
            </button>
          </MetalFx>
        </div>
      </div>
    </div>
  );
}
