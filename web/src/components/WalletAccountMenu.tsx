import React, { useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { PollarAuthContextValue } from "./PollarAuthBridge";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  GoogleIcon,
  LogOutIcon,
  MailIcon,
  SolanaMark,
  WalletIcon,
} from "./Icons";

interface WalletAccountMenuProps {
  pollarAuth?: PollarAuthContextValue;
}

function shortAddr(addr: string): string {
  if (!addr) return "";
  if (addr.length <= 10) return addr;
  return `${addr.slice(0, 4)}...${addr.slice(-4)}`;
}

export function WalletAccountMenu({ pollarAuth }: WalletAccountMenuProps) {
  const { publicKey, connected: walletConnected, wallet, disconnect } = useWallet();
  const { setVisible } = useWalletModal();

  const [menuOpen, setMenuOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const nativeAddress = publicKey ? publicKey.toBase58() : "";
  const isNative = Boolean(walletConnected && nativeAddress);
  const isPollar = Boolean(pollarAuth?.isAuthenticated);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutsideClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onOutsideClick);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onOutsideClick);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const handleCopy = (key: string, value: string) => {
    if (!value) return;
    navigator.clipboard?.writeText(value);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1200);
  };

  if (!isNative && !isPollar) {
    return (
      <button
        type="button"
        className="sk-account-pill"
        onClick={() => setVisible(true)}
      >
        <span className="sk-account-pill-icon">
          <WalletIcon size={14} />
        </span>
        <span className="sk-account-pill-label">Connect Wallet</span>
      </button>
    );
  }

  const activeAddress = isNative ? nativeAddress : pollarAuth?.solanaAddress || "";
  const primaryLabel = activeAddress ? shortAddr(activeAddress) : "Pollar";

  return (
    <div className="sk-account-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`sk-account-pill ${menuOpen ? "open" : ""}`}
        onClick={() => setMenuOpen((prev) => !prev)}
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        title={
          isNative
            ? `${wallet?.adapter?.name || "Solana Wallet"}: ${nativeAddress}`
            : `Pollar (${pollarAuth?.provider || "session"}): ${activeAddress}`
        }
      >
        <span className="sk-account-pill-icon">
          {isNative ? (
            wallet?.adapter?.icon ? (
              <img
                src={wallet.adapter.icon}
                alt={wallet.adapter.name}
                className="sk-account-wallet-img"
              />
            ) : (
              <SolanaMark size={16} />
            )
          ) : pollarAuth?.provider === "google" ? (
            <GoogleIcon size={14} />
          ) : (
            <MailIcon size={14} />
          )}
        </span>
        <span className="sk-account-pill-label font-mono">{primaryLabel}</span>
        <span className={`sk-wallet-pill-chevron ${menuOpen ? "rotated" : ""}`}>
          <ChevronDownIcon size={13} />
        </span>
      </button>

      {menuOpen && (
        <div className="sk-account-dropdown" role="menu">
          <div className="sk-account-dropdown-head">
            <div className="sk-account-provider-row">
              <span className="sk-account-provider-tag">
                {isNative
                  ? wallet?.adapter?.name || "Solana Wallet"
                  : `Pollar · ${pollarAuth?.provider || "Session"}`}
              </span>
              {activeAddress && (
                <button
                  type="button"
                  className="icon-copy-btn"
                  onClick={() => handleCopy("primary", activeAddress)}
                  title="Copy address"
                >
                  {copiedKey === "primary" ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                </button>
              )}
            </div>
            {activeAddress && (
              <div className="sk-account-full-addr font-mono">{shortAddr(activeAddress)}</div>
            )}
          </div>

          <div className="sk-popover-divider" />

          {activeAddress && (
            <button
              type="button"
              className="sk-account-menu-item"
              role="menuitem"
              onClick={() => handleCopy("menu", activeAddress)}
            >
              {copiedKey === "menu" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
              <span>{copiedKey === "menu" ? "Copied" : "Copy address"}</span>
            </button>
          )}

          <button
            type="button"
            className="sk-account-menu-item"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              setVisible(true);
            }}
          >
            <WalletIcon size={14} />
            <span>{isNative ? "Change wallet" : "Connect external wallet"}</span>
          </button>

          {isNative && isPollar && pollarAuth && (
            <button
              type="button"
              className="sk-account-menu-item danger"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                pollarAuth.logout();
              }}
            >
              <LogOutIcon size={14} />
              <span>Disconnect Pollar</span>
            </button>
          )}

          <button
            type="button"
            className="sk-account-menu-item danger"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              if (isNative) {
                void disconnect();
              } else if (pollarAuth) {
                pollarAuth.logout();
              }
            }}
          >
            <LogOutIcon size={14} />
            <span>Disconnect</span>
          </button>
        </div>
      )}
    </div>
  );
}
