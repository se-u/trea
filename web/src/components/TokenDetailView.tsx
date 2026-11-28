import React, { useEffect, useMemo, useState, useCallback } from "react";
import { OpenPositionDetail, PaperTrade } from "../types";
import { TokenTradingChart, ChartTradeBubble, TokenChartCandle } from "./TokenTradingChart";
import { ArrowRightIcon, ChevronLeftIcon, CopyIcon, CheckIcon, RefreshIcon, TokenBadge } from "./Icons";

const API_BASE = "http://localhost:3001";

interface TokenDetailViewProps {
  symbol: string;
  mainWalletAddress: string;
  paperTrades: PaperTrade[];
  onBack: () => void;
  onSelectToken: (symbol: string) => void;
  onSendPrompt: (prompt: string) => void;
}

interface RawBackendTrade {
  id: string;
  timestamp: string;
  type: string;
  asset: string;
  entryPrice: number;
  currentPrice?: number;
  amount: number;
  pnlUsd: number;
  pnlPercent: number;
  status?: string;
  venue?: string;
  inputToken?: string;
  outputToken?: string;
  inputAmount?: number;
  outputAmount?: number;
  leverage?: number;
}

interface MarketStats {
  markPrice: number;
  yesterdayPrice: number;
  change24hPct: number;
  funding1hPct: number;
  volume24hUsd: number;
  openInterest: number;
  isPerp: boolean;
}

const KNOWN_TOKENS: Record<string, { name: string; badge: string; mintOrOracle: string }> = {
  BTC: {
    name: "Bitcoin",
    badge: "btc",
    mintOrOracle: "HSJ9MHtcVsSNXDjoNFJhZpzymT8vM6DbSTTD4itus12f",
  },
  SOL: {
    name: "Solana",
    badge: "sol",
    mintOrOracle: "So11111111111111111111111111111111111111112",
  },
  ETH: {
    name: "Ethereum",
    badge: "eth",
    mintOrOracle: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
  },
  DRAY: {
    name: "Devnet RAY",
    badge: "dray",
    mintOrOracle: "DRay3aQVNqJ5x8S8kP9w7hP82J6a4H8H7t9hM45m4v1r",
  },
  DUSDC: {
    name: "Devnet USDC",
    badge: "dusdc",
    mintOrOracle: "USDCoctVLVnvTXBEuP9s8hntucdJokbo17RwHuNXemT",
  },
  USDC: {
    name: "Circle USDC (Devnet)",
    badge: "usdc",
    mintOrOracle: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  },
};

const QUICK_SWITCH_SYMBOLS = ["BTC", "SOL", "USDC", "ETH", "HYPE"] as const;

function matchesTokenSymbol(candidate: string | undefined, targetSymbol: string): boolean {
  if (!candidate) return false;
  const normCandidate = candidate.toUpperCase().replace(/-PERP|\/USDC|\/DUSDC/g, "").trim();
  const normTarget = targetSymbol.toUpperCase().trim();
  return normCandidate === normTarget;
}

function classifyTradeKind(typeStr: string): "long" | "short" | "swap" | "close" {
  const upper = typeStr.toUpperCase();
  if (upper.includes("CLOSE")) return "close";
  if (upper.includes("SHORT")) return "short";
  if (upper.includes("LONG")) return "long";
  return "swap";
}

export function TokenDetailView({
  symbol,
  mainWalletAddress,
  paperTrades,
  onBack,
  onSelectToken,
  onSendPrompt,
}: TokenDetailViewProps) {
  const normalizedSymbol = symbol.toUpperCase().replace("-PERP", "");
  const displaySymbol =
    normalizedSymbol === "DRAY" ? "dRAY" : normalizedSymbol === "DUSDC" ? "dUSDC" : normalizedSymbol;
  const tokenMeta = KNOWN_TOKENS[normalizedSymbol] || {
    name: displaySymbol,
    badge: normalizedSymbol.toLowerCase(),
    mintOrOracle: displaySymbol,
  };

  const [interval, setIntervalState] = useState<string>("15m");
  const [candles, setCandles] = useState<TokenChartCandle[]>([]);
  const [candleSource, setCandleSource] = useState<string>("pacifica");
  const [loadingChart, setLoadingChart] = useState<boolean>(true);
  const [marketStats, setMarketStats] = useState<MarketStats>({
    markPrice: normalizedSymbol === "BTC" ? 60800 : normalizedSymbol === "SOL" ? 70.5 : 1,
    yesterdayPrice: 0,
    change24hPct: 0,
    funding1hPct: 0,
    volume24hUsd: 0,
    openInterest: 0,
    isPerp: normalizedSymbol === "BTC" || normalizedSymbol === "SOL" || normalizedSymbol === "ETH",
  });
  const [positions, setPositions] = useState<OpenPositionDetail[]>([]);
  const [rawTrades, setRawTrades] = useState<RawBackendTrade[]>([]);
  const [tableScope, setTableScope] = useState<"token" | "all">("token");
  const [bottomTab, setBottomTab] = useState<"positions" | "activity">("positions");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [copiedMint, setCopiedMint] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const klineUrl = `${API_BASE}/market/kline?symbol=${encodeURIComponent(displaySymbol)}&interval=${encodeURIComponent(interval)}`;
      const posUrl = mainWalletAddress
        ? `${API_BASE}/positions/${encodeURIComponent(mainWalletAddress)}`
        : null;

      const [klineRes, pricesRes, tradesRes, posRes] = await Promise.all([
        fetch(klineUrl).catch(() => null),
        fetch(`${API_BASE}/market/prices`).catch(() => null),
        fetch(`${API_BASE}/paper-trades/all`).catch(() => null),
        posUrl ? fetch(posUrl).catch(() => null) : Promise.resolve(null),
      ]);

      if (klineRes && klineRes.ok) {
        const kj = await klineRes.json();
        if (kj.success && Array.isArray(kj.candles)) {
          setCandles(kj.candles);
          setCandleSource(
            kj.source === "binance"
              ? "Binance Chart · Pacifica Mark"
              : kj.source === "pacifica"
                ? "Pacifica Testnet"
                : "Raydium Devnet Ref"
          );
        }
      }

      if (pricesRes && pricesRes.ok) {
        const pj = await pricesRes.json();
        const all = Array.isArray(pj?.data?.all) ? pj.data.all : [];
        const match = all.find(
          (item: any) => String(item.symbol || "").toUpperCase() === normalizedSymbol
        );
        if (match) {
          const mark = parseFloat(match.mark);
          const yest = parseFloat(match.yesterday_price);
          const funding = parseFloat(match.funding) * 100;
          const vol = parseFloat(match.volume_24h || "0");
          const oi = parseFloat(match.open_interest || "0");
          const chg = yest > 0 ? ((mark - yest) / yest) * 100 : 0;
          setMarketStats({
            markPrice: mark,
            yesterdayPrice: yest,
            change24hPct: chg,
            funding1hPct: Number.isFinite(funding) ? funding : 0,
            volume24hUsd: Number.isFinite(vol) ? vol : 0,
            openInterest: Number.isFinite(oi) ? oi : 0,
            isPerp: true,
          });
        }
      }

      if (tradesRes && tradesRes.ok) {
        const tj = await tradesRes.json();
        if (Array.isArray(tj)) {
          setRawTrades(tj);
        }
      }

      if (posRes && posRes.ok) {
        const posj = await posRes.json();
        if (posj.success && Array.isArray(posj.positions)) {
          setPositions(posj.positions.filter((p: OpenPositionDetail) => p.venue === "pacifica"));
        }
      }
    } finally {
      setLoadingChart(false);
    }
  }, [displaySymbol, normalizedSymbol, interval, mainWalletAddress]);

  useEffect(() => {
    setLoadingChart(true);
    loadData();
    const timer = setInterval(loadData, 8000);
    return () => clearInterval(timer);
  }, [loadData]);

  // Keep non-Pacifica live price synchronized with latest fetched candle close
  useEffect(() => {
    if (!marketStats.isPerp && candles.length > 0) {
      const first = candles[0];
      const last = candles[candles.length - 1];
      const chg = first.open > 0 ? ((last.close - first.open) / first.open) * 100 : 0;
      setMarketStats((prev) => ({
        ...prev,
        markPrice: last.close,
        change24hPct: chg,
      }));
    }
  }, [candles, marketStats.isPerp]);

  const combinedTrades = useMemo<RawBackendTrade[]>(() => {
    if (rawTrades.length > 0) return rawTrades;
    return paperTrades.map((t) => ({
      id: t.id,
      timestamp: t.timestamp,
      type: t.type,
      asset: t.pair.replace(/\/USDC|-PERP/g, ""),
      entryPrice: t.price,
      amount: t.amount,
      pnlUsd: t.pnlUsd,
      pnlPercent: t.pnlPercent,
      venue: t.venue,
    }));
  }, [rawTrades, paperTrades]);

  const tokenPositions = useMemo(
    () => positions.filter((p) => matchesTokenSymbol(p.asset, normalizedSymbol)),
    [positions, normalizedSymbol]
  );

  const tokenTrades = useMemo(
    () =>
      combinedTrades.filter(
        (t) =>
          matchesTokenSymbol(t.asset, normalizedSymbol) ||
          matchesTokenSymbol(t.inputToken, normalizedSymbol) ||
          matchesTokenSymbol(t.outputToken, normalizedSymbol)
      ),
    [combinedTrades, normalizedSymbol]
  );

  // Build unified bubbles for LONG, SHORT, SWAP, and CLOSE inside the TradingView chart
  const chartBubbles = useMemo<ChartTradeBubble[]>(() => {
    const bubbles: ChartTradeBubble[] = [];

    for (const pos of tokenPositions) {
      const sideLower = pos.side.toLowerCase();
      const kind: ChartTradeBubble["kind"] =
        sideLower === "short" ? "short" : sideLower === "long" ? "long" : "swap";
      const label = kind === "short" ? "S" : kind === "long" ? "L" : "SW";
      bubbles.push({
        id: `pos-${pos.id}`,
        kind,
        label,
        title:
          kind === "swap"
            ? `OPEN SPOT ${pos.asset}`
            : `OPEN PERP ${sideLower.toUpperCase()} (${pos.leverage}x)`,
        timestamp: pos.openedAt,
        price: pos.entryPrice,
        sizeUsd: pos.sizeUsd,
        sizeAsset: pos.sizeAsset,
        asset: pos.asset,
        leverage: pos.leverage,
        venue: pos.venue === "pacifica" ? "Pacifica Testnet" : "Raydium Devnet",
        pnlUsd: pos.unrealizedPnlUsd ?? 0,
        pnlPercent: pos.unrealizedPnlPercent ?? 0,
        isOpenPosition: true,
        statusLabel: "OPEN",
        marginUsd: pos.marginUsd ?? pos.sizeUsd,
        liquidationPrice: pos.liquidationPrice,
        subtitle: pos.venue === "pacifica" ? "Margin in USDP" : "Spot Position",
      });
    }

    for (const trade of tokenTrades) {
      const kind = classifyTradeKind(trade.type);
      const tradeMs = Date.parse(trade.timestamp);

      // Avoid double-stacking the opening execution record right over the active open position bubble
      const duplicatesOpenPos = tokenPositions.some((pos) => {
        const posKind = pos.side.toLowerCase() === "short" ? "short" : pos.side.toLowerCase() === "long" ? "long" : "swap";
        if (posKind !== kind) return false;
        const posMs = Date.parse(pos.openedAt);
        const closeTime = Number.isFinite(tradeMs) && Number.isFinite(posMs) && Math.abs(tradeMs - posMs) < 90_000;
        const closePrice =
          pos.entryPrice > 0 && Math.abs(trade.entryPrice - pos.entryPrice) / pos.entryPrice < 0.005;
        return closeTime && closePrice;
      });
      if (duplicatesOpenPos) continue;

      const label = kind === "short" ? "S" : kind === "long" ? "L" : kind === "close" ? "X" : "SW";
      const venueName = String(trade.venue || "").toLowerCase().includes("pacifica")
        ? "Pacifica"
        : "Raydium";
      const swapRoute =
        kind === "swap" && trade.inputToken && trade.outputToken
          ? `${trade.inputAmount ? `${trade.inputAmount} ` : ""}${trade.inputToken} → ${trade.outputAmount ? `${trade.outputAmount} ` : ""}${trade.outputToken}`
          : undefined;

      bubbles.push({
        id: `trade-${trade.id}`,
        kind,
        label,
        title:
          kind === "swap"
            ? `SWAP ${trade.inputToken || trade.asset} → ${trade.outputToken || "USDC"}`
            : kind === "close"
              ? `CLOSE PERP ${trade.asset}`
              : `PERP ${kind.toUpperCase()}${trade.leverage ? ` (${trade.leverage}x)` : ""}`,
        timestamp: trade.timestamp,
        price: trade.entryPrice > 0 ? trade.entryPrice : marketStats.markPrice,
        sizeUsd: trade.amount,
        sizeAsset: trade.outputAmount,
        asset: trade.asset || displaySymbol,
        leverage: trade.leverage,
        venue: venueName,
        pnlUsd: trade.pnlUsd,
        pnlPercent: trade.pnlPercent,
        isOpenPosition: false,
        statusLabel: trade.status || "FILLED",
        subtitle: swapRoute,
      });
    }

    return bubbles;
  }, [tokenPositions, tokenTrades, marketStats.markPrice, displaySymbol]);

  const displayedPositions = tableScope === "token" ? tokenPositions : positions;
  const displayedTrades = tableScope === "token" ? tokenTrades : combinedTrades;
  const isPositive24h = marketStats.change24hPct >= 0;

  const handleCopyMint = () => {
    navigator.clipboard?.writeText(tokenMeta.mintOrOracle);
    setCopiedMint(true);
    setTimeout(() => setCopiedMint(false), 1200);
  };

  return (
    <div className="token-detail-page">
      {/* Top Header Strip */}
      <div className="token-detail-topbar">
        <div className="token-detail-nav-group">
          <button type="button" className="sk-btn-sm token-back-btn" onClick={onBack}>
            <ChevronLeftIcon size={14} />
            <span>Tokens</span>
          </button>

          <div className="token-quick-switcher" role="tablist" aria-label="Switch token">
            {QUICK_SWITCH_SYMBOLS.map((sym) => {
              const active = sym.toUpperCase() === normalizedSymbol;
              return (
                <button
                  key={sym}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`token-switch-chip ${active ? "active" : ""}`}
                  onClick={() => onSelectToken(sym)}
                >
                  <span className="token-switch-icon">
                    <TokenBadge symbol={sym.toLowerCase()} />
                  </span>
                  <span>{sym}</span>
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          className="sk-btn-sm"
          onClick={loadData}
          title="Refresh candles, positions, and activity"
        >
          <RefreshIcon size={13} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Token Identity & Live Market Stats Card */}
      <div className="sk-panel token-hero-bar">
        <div className="token-hero-identity">
          <div className="token-hero-avatar">
            <TokenBadge symbol={tokenMeta.badge} />
          </div>
          <div>
            <div className="token-hero-title-row">
              <h1 className="token-hero-symbol">{displaySymbol}</h1>
              <span className="token-hero-name">{tokenMeta.name}</span>
              <button
                type="button"
                className="icon-copy-btn"
                onClick={handleCopyMint}
                title={tokenMeta.mintOrOracle}
                aria-label="Copy token mint or oracle"
              >
                {copiedMint ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              </button>
            </div>
            <div className="token-hero-sub font-mono">
              {candleSource} · {tokenPositions.length} open position{tokenPositions.length === 1 ? "" : "s"} ·{" "}
              {tokenTrades.length} trade{tokenTrades.length === 1 ? "" : "s"}
            </div>
          </div>
        </div>

        <div className="token-hero-metrics">
          {loadingChart && marketStats.yesterdayPrice === 0 ? (
            <>
              <div className="token-stat-item">
                <span className="token-stat-k">Mark Price</span>
                <span className="sk-skeleton sk-skel-line" style={{ width: 82, height: 18, marginTop: 2 }} />
              </div>
              <div className="token-stat-item">
                <span className="token-stat-k">24h Change</span>
                <span className="sk-skeleton sk-skel-line" style={{ width: 64, height: 18, marginTop: 2 }} />
              </div>
              {marketStats.isPerp && (
                <>
                  <div className="token-stat-item">
                    <span className="token-stat-k">1h Funding</span>
                    <span className="sk-skeleton sk-skel-line" style={{ width: 72, height: 18, marginTop: 2 }} />
                  </div>
                  <div className="token-stat-item">
                    <span className="token-stat-k">24h Volume</span>
                    <span className="sk-skeleton sk-skel-line" style={{ width: 62, height: 18, marginTop: 2 }} />
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <div className="token-stat-item">
                <span className="token-stat-k">Mark Price</span>
                <span className="token-stat-v font-mono">
                  ${marketStats.markPrice.toLocaleString("en-US", {
                    minimumFractionDigits: marketStats.markPrice >= 1 ? 2 : 4,
                    maximumFractionDigits: marketStats.markPrice >= 10 ? 2 : marketStats.markPrice >= 1 ? 4 : 6,
                  })}
                </span>
              </div>
              <div className="token-stat-item">
                <span className="token-stat-k">24h Change</span>
                <span className={`token-stat-v font-mono ${isPositive24h ? "text-emerald" : "text-coral"}`}>
                  {isPositive24h ? "+" : ""}{marketStats.change24hPct.toFixed(2)}%
                </span>
              </div>
              {marketStats.isPerp && (
                <>
                  <div className="token-stat-item">
                    <span className="token-stat-k">1h Funding</span>
                    <span className={`token-stat-v font-mono ${marketStats.funding1hPct <= 0 ? "text-gold" : "text-emerald"}`}>
                      {marketStats.funding1hPct >= 0 ? "+" : ""}{marketStats.funding1hPct.toFixed(5)}%
                    </span>
                  </div>
                  <div className="token-stat-item">
                    <span className="token-stat-k">24h Volume</span>
                    <span className="token-stat-v font-mono">
                      ${(marketStats.volume24hUsd / 1e6).toFixed(1)}M
                    </span>
                  </div>
                </>
              )}
            </>
          )}
        </div>

        <div className="token-hero-actions">
          {marketStats.isPerp && (
            <>
              <button
                type="button"
                className="sk-btn-sm token-btn-long"
                onClick={() => onSendPrompt(`long ${displaySymbol} margin 50 dollar 2x`)}
              >
                Long {displaySymbol}
              </button>
              <button
                type="button"
                className="sk-btn-sm token-btn-short"
                onClick={() => onSendPrompt(`short ${displaySymbol} margin 50 dollar 2x`)}
              >
                Short {displaySymbol}
              </button>
            </>
          )}
          <button
            type="button"
            className="sk-btn-sm accent"
            onClick={() =>
              onSendPrompt(
                normalizedSymbol === "SOL"
                  ? "swap SOL ke 50 dUSDC"
                  : normalizedSymbol === "DRAY"
                    ? "swap 1 SOL ke dRAY"
                    : `swap 50 dUSDC ke SOL`
              )
            }
          >
            Swap
          </button>
        </div>
      </div>

      {/* TradingView Chart + Interactive Trade Bubbles */}
      <div className="sk-panel token-chart-panel">
        <TokenTradingChart
          symbol={displaySymbol}
          candles={candles}
          interval={interval}
          onChangeInterval={setIntervalState}
          bubbles={chartBubbles}
          openPositions={tokenPositions}
          liveMarkPrice={marketStats.markPrice}
          sourceLabel={candleSource}
          loading={loadingChart}
          highlightedId={highlightedId}
          onSelectBubble={(b) => {
            setHighlightedId((cur) => (cur === b.id ? null : b.id));
          }}
        />
      </div>

      {/* Unified Seamless Container: Positions & Trade Activity Tabs */}
      <div className="token-bottom-dock">
        <div className="token-bottom-tabs-bar">
          <div className="token-bottom-tabs-group" role="tablist" aria-label="Position and Activity tables">
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === "positions"}
              className={`wallet-bottom-tab ${bottomTab === "positions" ? "active" : ""}`}
              onClick={() => setBottomTab("positions")}
            >
              Open Positions ({displayedPositions.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === "activity"}
              className={`wallet-bottom-tab ${bottomTab === "activity" ? "active" : ""}`}
              onClick={() => setBottomTab("activity")}
            >
              Trade Activity ({displayedTrades.length})
            </button>
          </div>

          <div className="token-bottom-controls">
            <span className="token-table-hint">
              {bottomTab === "positions"
                ? "Hover row to locate bubble on chart"
                : "Long, Short & Swap executions plotted as bubbles"}
            </span>
            <div className="activity-filter-pills">
              <button
                type="button"
                className={`activity-filter-pill ${tableScope === "token" ? "active" : ""}`}
                onClick={() => setTableScope("token")}
              >
                {displaySymbol} Only
              </button>
              <button
                type="button"
                className={`activity-filter-pill ${tableScope === "all" ? "active" : ""}`}
                onClick={() => setTableScope("all")}
              >
                All Markets
              </button>
            </div>
          </div>
        </div>

        <div className="token-bottom-body">
          {loadingChart && candles.length === 0 ? (
            <div className="wallet-table-scroll" aria-hidden="true">
              <table className="wallet-data-table token-flush-table">
                <tbody>
                  {Array.from({ length: 4 }).map((_, idx) => (
                    <tr key={`tok-skel-${idx}`}>
                      <td><span className="sk-skeleton sk-skel-line" style={{ width: 92, height: 14 }} /></td>
                      <td><span className="sk-skeleton sk-skel-line" style={{ width: 64, height: 14 }} /></td>
                      <td><span className="sk-skeleton sk-skel-line" style={{ width: 78, height: 14 }} /></td>
                      <td><span className="sk-skeleton sk-skel-line" style={{ width: 68, height: 14 }} /></td>
                      <td><span className="sk-skeleton sk-skel-line" style={{ width: 96, height: 14 }} /></td>
                      <td><span className="sk-skeleton sk-skel-line" style={{ width: 74, height: 14 }} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : bottomTab === "positions" ? (
            displayedPositions.length === 0 ? (
              <div className="wallet-empty-state">
                No open positions{tableScope === "token" ? ` for ${displaySymbol}` : ""}.
              </div>
            ) : (
              <div className="wallet-table-scroll">
                <table className="wallet-data-table token-flush-table">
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
                    {displayedPositions.map((pos) => {
                      const mark = pos.markPrice ?? pos.entryPrice;
                      const pnl = pos.unrealizedPnlUsd ?? 0;
                      const pnlPct = pos.unrealizedPnlPercent ?? 0;
                      const isPos = pnl >= 0;
                      const bubbleKey = `pos-${pos.id}`;
                      return (
                        <tr
                          key={pos.id}
                          className={`wallet-position-row ${highlightedId === bubbleKey ? "is-highlighted" : ""}`}
                          onMouseEnter={() => setHighlightedId(bubbleKey)}
                          onMouseLeave={() => setHighlightedId(null)}
                          onClick={() => setHighlightedId((cur) => (cur === bubbleKey ? null : bubbleKey))}
                          style={{ cursor: "pointer" }}
                        >
                          <td>
                            <div className="wallet-asset-inline">
                              <span className="spl-chip-icon"><TokenBadge symbol={pos.asset.toLowerCase()} /></span>
                              <span className="font-mono">{pos.asset}</span>
                            </div>
                          </td>
                          <td>
                            <span className={`trade-side-pill ${pos.side.toLowerCase()}`}>
                              {pos.side.toUpperCase()} {pos.leverage}x
                            </span>
                          </td>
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
                              <button
                                className="sk-btn-sm danger"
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
          ) : displayedTrades.length === 0 ? (
            <div className="wallet-empty-state">
              No trade activity recorded{tableScope === "token" ? ` for ${displaySymbol}` : ""}.
            </div>
          ) : (
            <div className="wallet-table-scroll">
              <table className="wallet-data-table token-flush-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Asset</th>
                    <th>Type</th>
                    <th>Venue</th>
                    <th>Price</th>
                    <th>Value / Size</th>
                    <th>PnL</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedTrades.map((t) => {
                    const kind = classifyTradeKind(t.type);
                    const bubbleKey = `trade-${t.id}`;
                    const pairLabel =
                      kind === "swap" && t.inputToken && t.outputToken
                        ? `${t.inputToken} → ${t.outputToken}`
                        : t.asset || displaySymbol;
                    const iconKey = (t.asset || displaySymbol).toLowerCase();
                    return (
                      <tr
                        key={t.id}
                        className={`wallet-position-row ${highlightedId === bubbleKey ? "is-highlighted" : ""}`}
                        onMouseEnter={() => setHighlightedId(bubbleKey)}
                        onMouseLeave={() => setHighlightedId(null)}
                      >
                        <td className="font-mono">{new Date(t.timestamp).toLocaleString()}</td>
                        <td>
                          <div className="wallet-asset-inline">
                            <span className="spl-chip-icon"><TokenBadge symbol={iconKey} /></span>
                            {kind === "swap" && t.inputToken && t.outputToken ? (
                              <span className="font-mono inline-arrow-sub">
                                {t.inputToken}
                                <ArrowRightIcon size={11} />
                                {t.outputToken}
                              </span>
                            ) : (
                              <span className="font-mono">{pairLabel}</span>
                            )}
                          </div>
                        </td>
                        <td>
                          <span className={`trade-side-pill ${kind}`}>
                            {t.type.toUpperCase().replace(/_/g, " ")}
                          </span>
                        </td>
                        <td>{String(t.venue || "").toLowerCase().includes("pacifica") ? "Pacifica" : "Raydium"}</td>
                        <td className="font-mono">
                          ${Number(t.entryPrice || 0).toLocaleString("en-US", {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 4,
                          })}
                        </td>
                        <td className="font-mono">${Number(t.amount || 0).toFixed(2)}</td>
                        <td className={`font-mono ${t.pnlUsd >= 0 ? "text-emerald" : "text-coral"}`}>
                          {t.pnlUsd === 0 ? "$0.00" : `${t.pnlUsd > 0 ? "+" : "-"}$${Math.abs(t.pnlUsd).toFixed(2)}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
