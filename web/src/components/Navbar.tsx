import React, { useState, useRef, useEffect } from "react";
import {
  TreasolLogo,
  ChevronDownIcon,
  CopyIcon,
  CheckIcon,
  ShieldIcon,
  BellIcon,
  CloseIcon,
  ArrowRightIcon,
  TokenBadge,
  SolanaMark,
} from "./Icons";
import { AgentWalletInfo, AppNotification, OnChainPermitInfo, WalletBalance } from "../types";
import type { PollarAuthContextValue } from "./PollarAuthBridge";
import { WalletAccountMenu } from "./WalletAccountMenu";
import { PROGRAM_ID, SOLANA_EXPLORER_URL } from "../config";
import { AppRoute, NAV_ITEMS, ROUTES } from "../router";

type WalletAssetKey = "SOL" | "USDP" | "dUSDC" | "USDC" | "dRAY";

interface NavbarProps {
  activeRoute: AppRoute;
  onNavigate: (path: string) => void;
  balance?: WalletBalance | null;
  agentWallet?: AgentWalletInfo | null;
  onChainPermit?: OnChainPermitInfo | null;
  permitActive?: boolean;
  notifications?: AppNotification[];
  unreadCount?: number;
  onMarkAllNotificationsRead?: () => void;
  toastNotification?: AppNotification | null;
  onDismissToast?: () => void;
  pollarAuth?: PollarAuthContextValue;
}

export function Navbar({
  activeRoute,
  onNavigate,
  balance,
  agentWallet,
  onChainPermit,
  permitActive,
  notifications = [],
  unreadCount = 0,
  onMarkAllNotificationsRead,
  toastNotification,
  onDismissToast,
  pollarAuth,
}: NavbarProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [selectedAsset, setSelectedAsset] = useState<WalletAssetKey>("SOL");
  const [copied, setCopied] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleOutsideClick(e: MouseEvent) {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
    }
    if (popoverOpen || notifOpen) {
      document.addEventListener("mousedown", handleOutsideClick);
    }
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, [popoverOpen, notifOpen]);

  const solAmount = balance?.sol ?? 0;
  const usdcAmount = agentWallet?.splBalances?.usdc ?? balance?.usdc ?? 0;
  const dUsdcAmount = agentWallet?.splBalances?.dUSDC ?? 0;
  const dRayAmount = agentWallet?.splBalances?.dRAY ?? 0;
  const usdpAmount =
    (agentWallet?.pacificaAccount?.accountEquity ?? 0) + (agentWallet?.splBalances?.usdp ?? 0);

  const assetOptions: Array<{
    key: WalletAssetKey;
    label: string;
    badge: string;
    displayValue: string;
  }> = [
    { key: "SOL", label: "SOL", badge: "sol", displayValue: solAmount.toFixed(4) },
    { key: "USDP", label: "USDP", badge: "usdp", displayValue: usdpAmount.toFixed(2) },
    { key: "dUSDC", label: "dUSDC", badge: "dusdc", displayValue: dUsdcAmount.toFixed(2) },
    { key: "USDC", label: "USDC", badge: "usdc", displayValue: usdcAmount.toFixed(2) },
    { key: "dRAY", label: "dRAY", badge: "dray", displayValue: dRayAmount.toFixed(3) },
  ];

  const activeAsset = assetOptions.find((a) => a.key === selectedAsset) || assetOptions[0];

  const handleCopyAgent = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!agentWallet?.agentAddress) return;
    navigator.clipboard?.writeText(agentWallet.agentAddress);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <header className="treasol-navbar">
      <div className="nav-brand" onClick={() => onNavigate(ROUTES.agent)}>
        <div className="nav-brand-logo">
          <TreasolLogo size={40} />
        </div>
      </div>

      <nav className="nav-menu">
        {NAV_ITEMS.filter((item) => !item.requiresAgentWallet || Boolean(agentWallet)).map((item) => (
          <a
            key={item.route}
            href={item.path}
            className={`nav-item ${activeRoute === item.route ? "active" : ""}`}
            onClick={(e) => {
              e.preventDefault();
              onNavigate(item.path);
            }}
          >
            {item.label}
          </a>
        ))}
      </nav>

      <div className="nav-actions">


        <div className="sk-notif-wrap" ref={notifRef}>
          <button
            type="button"
            className={`nav-icon-btn sk-bell-btn ${notifOpen ? "open" : ""}`}
            onClick={() => setNotifOpen((prev) => !prev)}
            title="Execution notifications"
            aria-label="Execution notifications"
          >
            <BellIcon size={17} />
            {unreadCount > 0 && (
              <span className="sk-bell-badge">{unreadCount > 9 ? "9+" : unreadCount}</span>
            )}
          </button>

          {notifOpen && (
            <div className="sk-notif-popover">
              <div className="sk-notif-head">
                <span className="sk-notif-title">Notifications</span>
                {unreadCount > 0 && onMarkAllNotificationsRead && (
                  <button
                    type="button"
                    className="sk-notif-mark-btn"
                    onClick={onMarkAllNotificationsRead}
                  >
                    Mark all read
                  </button>
                )}
              </div>

              {notifications.length === 0 ? (
                <div className="sk-notif-empty">No cron executions or alerts yet.</div>
              ) : (
                <div className="sk-notif-list">
                  {notifications.slice(0, 20).map((n) => (
                    <div
                      key={n.id}
                      className={`sk-notif-item ${n.isRead ? "read" : "unread"} ${n.status}`}
                    >
                      <div className="sk-notif-item-top">
                        <span className="sk-notif-item-title">{n.title}</span>
                        <span className={`cron-state-pill ${n.status === "failed" ? "failed" : "active"}`}>
                          {n.status}
                        </span>
                      </div>
                      <div className="sk-notif-item-msg">{n.message}</div>
                      <div className="sk-notif-item-meta">
                        <span className="font-mono">
                          {new Date(n.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                        </span>
                        {n.explorerUrl && (
                          <a
                            href={n.explorerUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="chat-mcp-explorer-link"
                          >
                            Explorer ↗
                          </a>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        
        {agentWallet && (
          <div className="sk-wallet-wrap" ref={popoverRef}>
            <button
              type="button"
              className={`sk-wallet-pill ${popoverOpen ? "open" : ""}`}
              onClick={() => setPopoverOpen((prev) => !prev)}
              title={`Agent Wallet: ${agentWallet.agentAddress}`}
            >
              <span className="sk-wallet-pill-icon">
                <TokenBadge symbol={activeAsset.badge} />
              </span>
              {balance ? (
                <span className="sk-wallet-pill-amt font-mono">{activeAsset.displayValue}</span>
              ) : (
                <span className="sk-skeleton sk-skel-pill-amt" aria-hidden="true" />
              )}
              <span className="sk-wallet-pill-sym">{activeAsset.label}</span>
              <span className={`sk-wallet-pill-chevron ${popoverOpen ? "rotated" : ""}`}>
                <ChevronDownIcon size={13} />
              </span>
            </button>

            {popoverOpen && (
              <div className="sk-wallet-popover">
                <div className="sk-asset-grid">
                  {assetOptions.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      className={`sk-asset-tile ${selectedAsset === opt.key ? "active" : ""}`}
                      onClick={() => setSelectedAsset(opt.key)}
                    >
                      <span className="sk-asset-tile-icon">
                        <TokenBadge symbol={opt.badge} />
                      </span>
                      <span className="sk-asset-tile-label">{opt.label}</span>
                    </button>
                  ))}
                </div>

                <div className="sk-popover-divider" />

                <div
                  className="sk-popover-wallet-row"
                  onClick={() => {
                    setPopoverOpen(false);
                    onNavigate(ROUTES.wallet);
                  }}
                >
                  <div className="sk-popover-wallet-left">
                    <span className="sk-popover-w-tag">{agentWallet.shortTag || "W1"}</span>
                    <span className="font-mono sk-popover-w-addr">
                      {agentWallet.agentAddress.slice(0, 6)}...{agentWallet.agentAddress.slice(-4)}
                    </span>
                    <button
                      type="button"
                      className="icon-copy-btn"
                      onClick={handleCopyAgent}
                      title="Copy Agent Address"
                    >
                      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    </button>
                  </div>
                  <div className="sk-popover-wallet-right">
                    <span className="font-mono">{solAmount.toFixed(4)}</span>
                    <SolanaMark size={13} />
                  </div>
                </div>

                <div className="sk-popover-divider" />

                {/* Security Limits Summary inside Wallet Popover */}
                <div className="sk-popover-safeguards">
                  <div className="sk-sg-head">
                    <span className="sk-sg-title">
                      <ShieldIcon size={12} />
                      <span>Security</span>
                    </span>
                    <span className={`sk-sg-status ${permitActive ? "active" : ""}`}>
                      {permitActive ? "Protected" : "Off"}
                    </span>
                  </div>
                  <div className="sk-sg-row">
                    <span>Daily Limit</span>
                    <span className="font-mono">
                      ${(onChainPermit?.maxDailyBudgetUsd ?? 200).toLocaleString("en-US", { maximumFractionDigits: 0 })}/day
                    </span>
                  </div>
                  <div className="sk-sg-row">
                    <span>Max Slippage</span>
                    <span className="font-mono">
                      {((onChainPermit?.maxSlippageBps ?? 50) / 100).toFixed(2)}%
                    </span>
                  </div>
                  {onChainPermit?.pdaAddress && (
                    <div className="sk-sg-row">
                      <span>On-Chain PDA</span>
                      <a
                        href={onChainPermit.explorerUrl || SOLANA_EXPLORER_URL}
                        target="_blank"
                        rel="noreferrer"
                        className="sk-sg-link font-mono"
                      >
                        {PROGRAM_ID.slice(0, 6)}...{PROGRAM_ID.slice(-4)} ↗
                      </a>
                    </div>
                  )}
                </div>

                <div className="sk-popover-footer">
                  <button
                    type="button"
                    className="sk-btn-sm"
                    onClick={() => {
                      setPopoverOpen(false);
                      onNavigate(ROUTES.walletSecurity);
                    }}
                  >
                    Security Settings
                  </button>
                  <button
                    type="button"
                    className="sk-btn-sm accent"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                    onClick={() => {
                      setPopoverOpen(false);
                      onNavigate(ROUTES.wallet);
                    }}
                  >
                    <span>Wallet</span>
                    <ArrowRightIcon size={12} />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}


        <WalletAccountMenu pollarAuth={pollarAuth} />
      </div>

      {toastNotification && (
        <div
          className={`sk-notif-toast ${toastNotification.status === "failed" ? "failed" : "executed"}`}
          role="status"
        >
          <div className="sk-notif-toast-body">
            <div className="sk-notif-toast-title">{toastNotification.title}</div>
            <div className="sk-notif-toast-msg">{toastNotification.message}</div>
          </div>
          {toastNotification.explorerUrl && (
            <a
              href={toastNotification.explorerUrl}
              target="_blank"
              rel="noreferrer"
              className="chat-mcp-explorer-link"
            >
              Tx ↗
            </a>
          )}
          {onDismissToast && (
            <button
              type="button"
              className="sk-toast-close"
              onClick={onDismissToast}
              aria-label="Dismiss notification"
            >
              <CloseIcon size={13} />
            </button>
          )}
        </div>
      )}
    </header>
  );
}
