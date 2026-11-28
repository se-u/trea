import React, { useState, useEffect, useMemo, useRef } from "react";
import { TokenBadge, CopyIcon, CheckIcon, SearchIcon } from "./Icons";
import { API_BASE } from "../config";

interface TokensViewProps {
  onSelectToken?: (symbol: string) => void;
  onSelectPrompt?: (prompt: string) => void;
}

interface PacificaLiveItem {
  symbol: string;
  mark: string;
  mid: string;
  oracle: string;
  funding: string;
  next_funding: string;
  open_interest: string;
  volume_24h: string;
  yesterday_price: string;
  timestamp: number;
}

interface TokenRowData {
  id: string;
  symbol: string;
  badge: string;
  name: string;
  subtitle: string;
  mintOrOracle: string;
  priceNum: number;
  change24hPct: number;
  funding1hPct: number | null;
  volume24hUsd: number;
  volume24hLabel: string;
  openInterestLabel: string;
  series24h: number[];
  isStable?: boolean;
}

const PINNED_ORDER = ["BTC", "SOL", "USDC", "ETH", "HYPE"];

const TOKEN_DISPLAY_META: Record<string, { name: string; idAddr: string }> = {
  BTC: { name: "Bitcoin", idAddr: "HSJ9MHtcVsSNXDjoNFJhZpzymT8vM6DbSTTD4itus12f" },
  SOL: { name: "Solana", idAddr: "So11111111111111111111111111111111111111112" },
  USDC: { name: "USD Coin", idAddr: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  ETH: { name: "Ethereum", idAddr: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs" },
  HYPE: { name: "Hyperliquid", idAddr: "Pacifica Perp: HYPE-USD" },
  AAVE: { name: "Aave", idAddr: "Pacifica Perp: AAVE-USD" },
  BNB: { name: "BNB", idAddr: "Pacifica Perp: BNB-USD" },
  XRP: { name: "Ripple", idAddr: "Pacifica Perp: XRP-USD" },
  DOGE: { name: "Dogecoin", idAddr: "Pacifica Perp: DOGE-USD" },
  SUI: { name: "Sui", idAddr: "Pacifica Perp: SUI-USD" },
  AVAX: { name: "Avalanche", idAddr: "Pacifica Perp: AVAX-USD" },
  LINK: { name: "Chainlink", idAddr: "Pacifica Perp: LINK-USD" },
  TON: { name: "Toncoin", idAddr: "Pacifica Perp: TON-USD" },
  UNI: { name: "Uniswap", idAddr: "Pacifica Perp: UNI-USD" },
  LTC: { name: "Litecoin", idAddr: "Pacifica Perp: LTC-USD" },
  ARB: { name: "Arbitrum", idAddr: "Pacifica Perp: ARB-USD" },
  JUP: { name: "Jupiter", idAddr: "Pacifica Perp: JUP-USD" },
  NVDA: { name: "NVIDIA Corp", idAddr: "Pacifica Perp: NVDA-USD" },
  AAPL: { name: "Apple Inc", idAddr: "Pacifica Perp: AAPL-USD" },
  GOOGL: { name: "Alphabet Inc", idAddr: "Pacifica Perp: GOOGL-USD" },
};

function buildInitial24hSeries(yesterdayPrice: number, oraclePrice: number, markPrice: number): number[] {
  const start = yesterdayPrice > 0 ? yesterdayPrice : markPrice;
  const end = markPrice > 0 ? markPrice : start;
  const midTarget = oraclePrice > 0 ? oraclePrice : (start + end) / 2;
  const points: number[] = [];
  const steps = 16;

  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    const curve =
      t < 0.5
        ? start + (midTarget - start) * (t * 2)
        : midTarget + (end - midTarget) * ((t - 0.5) * 2);
    const wave = Math.sin(i * 1.15) * (Math.abs(end - start) * 0.14 + end * 0.0012);
    points.push(i === 0 ? start : i === steps - 1 ? end : Number((curve + wave).toFixed(6)));
  }
  return points;
}

function formatCompactUsd(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return "$0";
  if (val >= 1e9) return `$${(val / 1e9).toFixed(2)}B`;
  if (val >= 1e6) return `$${(val / 1e6).toFixed(1)}M`;
  if (val >= 1e3) return `$${(val / 1e3).toFixed(1)}K`;
  return `$${val.toFixed(0)}`;
}

function formatTokenPrice(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return "$0.00";
  const maxDigits = val >= 100 ? 2 : val >= 1 ? 4 : 6;
  const minDigits = val >= 1 ? 2 : 4;
  return `$${val.toLocaleString("en-US", {
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
  })}`;
}

function ScreenerSparkline({ data, positive, idKey }: { data: number[]; positive: boolean; idKey: string }) {
  const width = 136;
  const height = 36;
  const padY = 4;
  const safeData = data.length >= 2 ? data : [1, 1];
  const minVal = Math.min(...safeData);
  const maxVal = Math.max(...safeData);
  const range = maxVal - minVal || 1;
  const strokeColor = positive ? "#2dd4bf" : "#f43f5e";
  const gradId = `spark-${idKey.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const coords = safeData.map((v, idx) => {
    const x = (idx / (safeData.length - 1)) * width;
    const y = height - padY - ((v - minVal) / range) * (height - padY * 2);
    return { x, y };
  });

  const linePath = coords.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L ${width} ${height} L 0 ${height} Z`;

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="screener-spark-svg">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={strokeColor} stopOpacity="0.28" />
          <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path d={linePath} fill="none" stroke={strokeColor} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function TokensView({ onSelectToken }: TokensViewProps) {
  const [pacificaAll, setPacificaAll] = useState<PacificaLiveItem[]>([]);
  const [loadingMarkets, setLoadingMarkets] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const historyMapRef = useRef<Record<string, number[]>>({});

  useEffect(() => {
    let mounted = true;

    async function loadMarket() {
      try {
        const res = await fetch(`${API_BASE}/market/prices`);
        if (!res.ok || !mounted) return;
        const json = await res.json();
        const rawList: PacificaLiveItem[] = Array.isArray(json?.data?.all) ? json.data.all : [];
        if (rawList.length > 0 && mounted) {
          for (const item of rawList) {
            const sym = String(item.symbol || "").toUpperCase();
            const mark = parseFloat(item.mark);
            if (!sym || !Number.isFinite(mark) || mark <= 0) continue;
            const prev = historyMapRef.current[sym];
            if (!prev || prev.length === 0) {
              historyMapRef.current[sym] = buildInitial24hSeries(
                parseFloat(item.yesterday_price),
                parseFloat(item.oracle),
                mark
              );
            } else {
              historyMapRef.current[sym] = [...prev.slice(-23), mark];
            }
          }
          setPacificaAll(rawList);
        }
      } catch {
        // retain existing list
      } finally {
        if (mounted) setLoadingMarkets(false);
      }
    }

    loadMarket();
    const timer = setInterval(loadMarket, 8000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, []);

  const rows = useMemo<TokenRowData[]>(() => {
    const mapped: TokenRowData[] = [];
    const seen = new Set<string>();

    for (const item of pacificaAll) {
      const sym = String(item.symbol || "").trim();
      const upper = sym.toUpperCase();
      if (!sym || upper.includes("-USDC") || upper.includes("/USDC") || seen.has(upper)) {
        continue;
      }
      seen.add(upper);

      const mark = parseFloat(item.mark);
      const yest = parseFloat(item.yesterday_price);
      const oracle = parseFloat(item.oracle);
      const fundingRaw = parseFloat(item.funding);
      const vol24h = parseFloat(item.volume_24h || "0");
      const oi = parseFloat(item.open_interest || "0");

      const priceNum = Number.isFinite(mark) && mark > 0 ? mark : 0;
      const change24hPct = yest > 0 && priceNum > 0 ? ((priceNum - yest) / yest) * 100 : 0;
      const funding1hPct = Number.isFinite(fundingRaw) ? fundingRaw * 100 : 0;
      const meta = TOKEN_DISPLAY_META[upper];
      const series =
        historyMapRef.current[upper]?.length > 1
          ? historyMapRef.current[upper]
          : buildInitial24hSeries(yest, oracle, priceNum);

      mapped.push({
        id: `pac-${sym}`,
        symbol: sym,
        badge: upper.toLowerCase(),
        name: meta?.name || "Pacifica Perp",
        subtitle: "Pacifica Perp",
        mintOrOracle: meta?.idAddr || `Pacifica Market: ${sym}-USD`,
        priceNum,
        change24hPct,
        funding1hPct,
        volume24hUsd: Number.isFinite(vol24h) ? vol24h : 0,
        volume24hLabel: formatCompactUsd(vol24h),
        openInterestLabel:
          Number.isFinite(oi) && oi > 0
            ? `${oi >= 1000 ? `${(oi / 1000).toFixed(1)}K` : oi.toFixed(1)} ${sym}`
            : `0 ${sym}`,
        series24h: series,
      });
    }

    // Ensure USDC is always listed cleanly even though Pacifica quotes markets in USD/USDC
    if (!seen.has("USDC")) {
      mapped.push({
        id: "spot-usdc",
        symbol: "USDC",
        badge: "usdc",
        name: "USD Coin",
        subtitle: "Collateral & Spot",
        mintOrOracle: TOKEN_DISPLAY_META.USDC.idAddr,
        priceNum: 1.0,
        change24hPct: 0.0,
        funding1hPct: null,
        volume24hUsd: 0,
        volume24hLabel: "$1.00 Peg",
        openInterestLabel: "Spot / Margin",
        series24h: buildInitial24hSeries(1.0, 1.0, 1.0),
        isStable: true,
      });
    }

    return mapped.sort((a, b) => {
      const idxA = PINNED_ORDER.indexOf(a.symbol.toUpperCase());
      const idxB = PINNED_ORDER.indexOf(b.symbol.toUpperCase());
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return b.volume24hUsd - a.volume24hUsd;
    });
  }, [pacificaAll]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) => r.symbol.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)
    );
  }, [rows, searchQuery]);

  const handleCopy = (id: string, val: string) => {
    navigator.clipboard?.writeText(val);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1200);
  };

  return (
    <div className="tokens-view-container tokens-compact-wrap">
      <div className="tokens-toolbar-strip">
        <div className="tokens-toolbar-left">
          <span className="tokens-toolbar-title">Markets &amp; Collateral</span>
          {loadingMarkets && pacificaAll.length === 0 ? (
            <span className="sk-skeleton sk-skel-badge" aria-hidden="true" />
          ) : (
            <span className="tokens-toolbar-count font-mono">{filteredRows.length} listed</span>
          )}
        </div>
        <div className="tokens-search-box">
          <SearchIcon size={13} />
          <input
            type="text"
            className="tokens-search-input"
            placeholder="Filter symbol (BTC, SOL, USDC, ETH...)"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Filter Pacifica tokens"
          />
        </div>
      </div>

      <div className="screener-table-wrap blended">
        <table className="screener-table">
          <thead>
            <tr>
              <th>Token</th>
              <th>24h Chart</th>
              <th>Price / 24h</th>
              <th>1h Funding</th>
              <th>24h Vol</th>
              <th>Open Interest</th>
            </tr>
          </thead>
          <tbody>
            {loadingMarkets && pacificaAll.length === 0
              ? Array.from({ length: 8 }).map((_, idx) => (
                  <tr key={`skel-${idx}`} className="screener-row" aria-hidden="true">
                    <td>
                      <div className="screener-asset-cell">
                        <span className="sk-skeleton sk-skel-circle" style={{ width: 32, height: 32 }} />
                        <div className="sk-skel-stack">
                          <span className="sk-skeleton sk-skel-line" style={{ width: 54, height: 13 }} />
                          <span className="sk-skeleton sk-skel-line" style={{ width: 88, height: 11 }} />
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className="sk-skeleton sk-skel-line" style={{ width: 136, height: 28, borderRadius: 6 }} />
                    </td>
                    <td>
                      <div className="sk-skel-stack">
                        <span className="sk-skeleton sk-skel-line" style={{ width: 76, height: 13 }} />
                        <span className="sk-skeleton sk-skel-line" style={{ width: 48, height: 11 }} />
                      </div>
                    </td>
                    <td>
                      <span className="sk-skeleton sk-skel-line" style={{ width: 68, height: 13 }} />
                    </td>
                    <td>
                      <span className="sk-skeleton sk-skel-line" style={{ width: 60, height: 13 }} />
                    </td>
                    <td>
                      <span className="sk-skeleton sk-skel-line" style={{ width: 64, height: 13 }} />
                    </td>
                  </tr>
                ))
              : filteredRows.map((row) => {
              const positive = row.change24hPct >= 0;
              return (
                <tr
                  key={row.id}
                  className="screener-row screener-row-clickable"
                  onClick={() => onSelectToken?.(row.symbol)}
                >
                  <td>
                    <div className="screener-asset-cell">
                      <div className="screener-token-avatar">
                        <TokenBadge symbol={row.badge} />
                      </div>
                      <div>
                        <div className="screener-asset-title">
                          <span className="screener-symbol">{row.symbol}</span>
                          <span className="screener-name">{row.name}</span>
                          <button
                            type="button"
                            className="icon-copy-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCopy(row.id, row.mintOrOracle);
                            }}
                            title={row.mintOrOracle}
                          >
                            {copiedId === row.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </td>

                  <td>
                    <ScreenerSparkline data={row.series24h} positive={positive} idKey={row.id} />
                  </td>

                  <td>
                    <div className="font-mono screener-price">{formatTokenPrice(row.priceNum)}</div>
                    <div className={`font-mono screener-pct ${positive ? "text-emerald" : "text-coral"}`}>
                      {positive ? "+" : ""}{row.change24hPct.toFixed(2)}%
                    </div>
                  </td>

                  <td>
                    {row.funding1hPct === null ? (
                      <span className="font-mono screener-sub-note">Spot / Margin</span>
                    ) : (
                      <div className={`font-mono screener-funding ${row.funding1hPct <= 0 ? "text-gold" : "text-emerald"}`}>
                        {row.funding1hPct >= 0 ? "+" : ""}{row.funding1hPct.toFixed(5)}%
                      </div>
                    )}
                  </td>

                  <td className="font-mono screener-metric">{row.volume24hLabel}</td>
                  <td className="font-mono screener-metric">{row.openInterestLabel}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
