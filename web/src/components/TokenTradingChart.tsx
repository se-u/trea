import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import {
  createChart,
  CandlestickSeries,
  HistogramSeries,
  ColorType,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type UTCTimestamp,
} from "lightweight-charts";
import type { OpenPositionDetail } from "../types";

export interface TokenChartCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface ChartTradeBubble {
  id: string;
  kind: "long" | "short" | "swap" | "close";
  label: string;
  title: string;
  timestamp: string;
  price: number;
  sizeUsd: number;
  sizeAsset?: number;
  asset: string;
  leverage?: number;
  venue: string;
  pnlUsd?: number;
  pnlPercent?: number;
  isOpenPosition?: boolean;
  statusLabel?: string;
  subtitle?: string;
  marginUsd?: number;
  liquidationPrice?: number | null;
}

interface PositionedBubble {
  bubble: ChartTradeBubble;
  x: number;
  y: number;
  snappedTime: number;
  clampedEdge: boolean;
}

interface TokenTradingChartProps {
  symbol: string;
  candles: TokenChartCandle[];
  interval: string;
  onChangeInterval: (iv: string) => void;
  bubbles: ChartTradeBubble[];
  openPositions: OpenPositionDetail[];
  liveMarkPrice: number;
  sourceLabel?: string;
  loading?: boolean;
  highlightedId?: string | null;
  onSelectBubble?: (bubble: ChartTradeBubble) => void;
}

const INTERVALS = ["1m", "5m", "15m", "1h", "4h"] as const;

type BubbleFilter = "all" | "long" | "short" | "swap";

function formatPrice(val: number): string {
  if (!Number.isFinite(val)) return "$0.00";
  const decimals = val >= 100 ? 2 : val >= 1 ? 3 : 6;
  return `$${val.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function TokenTradingChart({
  symbol,
  candles,
  interval,
  onChangeInterval,
  bubbles,
  openPositions,
  liveMarkPrice,
  sourceLabel,
  loading = false,
  highlightedId,
  onSelectBubble,
}: TokenTradingChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const fittedKeyRef = useRef<string>("");
  const candlesRef = useRef<TokenChartCandle[]>(candles);
  candlesRef.current = candles;

  const [bubbleFilter, setBubbleFilter] = useState<BubbleFilter>("all");
  const [hoveredCandle, setHoveredCandle] = useState<TokenChartCandle | null>(null);
  const [hoveredBubbleId, setHoveredBubbleId] = useState<string | null>(null);
  const [positionedBubbles, setPositionedBubbles] = useState<PositionedBubble[]>([]);
  const [chartSize, setChartSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 410,
  });

  const visibleBubbles = useMemo(() => {
    if (bubbleFilter === "all") return bubbles;
    return bubbles.filter((b) => {
      if (bubbleFilter === "swap") return b.kind === "swap";
      return b.kind === bubbleFilter;
    });
  }, [bubbles, bubbleFilter]);

  const counts = useMemo(() => {
    return {
      all: bubbles.length,
      long: bubbles.filter((b) => b.kind === "long").length,
      short: bubbles.filter((b) => b.kind === "short").length,
      swap: bubbles.filter((b) => b.kind === "swap").length,
    };
  }, [bubbles]);

  const recalcPositions = useCallback(() => {
    const chart = chartRef.current;
    const series = candleSeriesRef.current;
    const el = containerRef.current;
    if (!chart || !series || !el || candles.length === 0) {
      setPositionedBubbles([]);
      return;
    }

    const width = el.clientWidth;
    const height = el.clientHeight;
    setChartSize({ width, height });

    const candleTimes = candles.map((c) => c.time);
    const minCandleTime = candleTimes[0];
    const maxCandleTime = candleTimes[candleTimes.length - 1];

    const rawPlaced: PositionedBubble[] = [];

    for (const bubble of visibleBubbles) {
      const parsedMs = Date.parse(bubble.timestamp);
      const targetSec = Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : maxCandleTime;

      let bestTime = candleTimes[0];
      let bestDiff = Math.abs(targetSec - bestTime);
      for (let i = 1; i < candleTimes.length; i++) {
        const diff = Math.abs(targetSec - candleTimes[i]);
        if (diff <= bestDiff) {
          bestDiff = diff;
          bestTime = candleTimes[i];
        }
      }

      const clampedEdge = targetSec < minCandleTime;
      const xCoord = chart.timeScale().timeToCoordinate(bestTime as UTCTimestamp);
      if (xCoord === null || xCoord < 6 || xCoord > width - 64) continue;

      const targetPrice = bubble.price > 0 ? bubble.price : liveMarkPrice;
      const yCoord = series.priceToCoordinate(targetPrice);
      if (yCoord === null) continue;

      const clampedX = Math.max(20, Math.min(width - 68, xCoord));
      const clampedY = Math.max(24, Math.min(height - 36, yCoord));

      rawPlaced.push({
        bubble,
        x: clampedX,
        y: clampedY,
        snappedTime: bestTime,
        clampedEdge,
      });
    }

    // Offset colliding bubbles so every marker remains clickable & hoverable
    const adjusted: PositionedBubble[] = [];
    for (const item of rawPlaced) {
      let x = item.x;
      let y = item.y;
      let step = 0;
      while (
        step < 8 &&
        adjusted.some((other) => Math.hypot(other.x - x, other.y - y) < 24)
      ) {
        step += 1;
        const angle = (step * Math.PI) / 3;
        x = Math.max(24, Math.min(width - 72, item.x + Math.cos(angle) * 24));
        y = Math.max(24, Math.min(height - 36, item.y + Math.sin(angle) * 20));
      }
      adjusted.push({ ...item, x, y });
    }

    setPositionedBubbles(adjusted);
  }, [candles, visibleBubbles, liveMarkPrice]);

  const recalcRef = useRef(recalcPositions);
  recalcRef.current = recalcPositions;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      width: el.clientWidth || 780,
      height: 410,
      layout: {
        background: { type: ColorType.Solid, color: "#0b0c10" },
        textColor: "#9ca3af",
        fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "rgba(255, 255, 255, 0.04)" },
        horzLines: { color: "rgba(255, 255, 255, 0.05)" },
      },
      crosshair: {
        vertLine: {
          color: "rgba(148, 163, 184, 0.35)",
          style: LineStyle.Dashed,
          labelBackgroundColor: "#1f2430",
        },
        horzLine: {
          color: "rgba(148, 163, 184, 0.35)",
          style: LineStyle.Dashed,
          labelBackgroundColor: "#1f2430",
        },
      },
      rightPriceScale: {
        borderColor: "#232630",
        scaleMargins: { top: 0.12, bottom: 0.2 },
      },
      timeScale: {
        borderColor: "#232630",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
      },
    });

    const cSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#2dd4bf",
      downColor: "#f43f5e",
      borderUpColor: "#2dd4bf",
      borderDownColor: "#f43f5e",
      wickUpColor: "#2dd4bf",
      wickDownColor: "#f43f5e",
    });

    const vSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "",
      color: "rgba(45, 212, 191, 0.25)",
    });
    vSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });

    chartRef.current = chart;
    candleSeriesRef.current = cSeries;
    volumeSeriesRef.current = vSeries;

    const handleRangeChange = () => {
      requestAnimationFrame(() => recalcRef.current());
    };
    const handleCrosshair = (param: any) => {
      if (!param?.time || !param?.seriesData) {
        setHoveredCandle(null);
        return;
      }
      const ohlc = param.seriesData.get(cSeries);
      if (ohlc && typeof ohlc.open === "number") {
        const matchVol = candlesRef.current.find((c) => c.time === Number(param.time))?.volume;
        setHoveredCandle({
          time: Number(param.time),
          open: ohlc.open,
          high: ohlc.high,
          low: ohlc.low,
          close: ohlc.close,
          volume: matchVol,
        });
      }
    };

    chart.timeScale().subscribeVisibleLogicalRangeChange(handleRangeChange);
    chart.subscribeCrosshairMove(handleCrosshair);

    const ro = new ResizeObserver(() => {
      if (!containerRef.current || !chartRef.current) return;
      chartRef.current.applyOptions({ width: containerRef.current.clientWidth });
      requestAnimationFrame(() => recalcRef.current());
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleRangeChange);
      chart.unsubscribeCrosshairMove(handleCrosshair);
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      priceLinesRef.current = [];
      fittedKeyRef.current = "";
    };
  }, []);

  // Apply candle/volume series updates; fitContent ONLY once per (symbol, interval) so user scroll/hover never resets
  useEffect(() => {
    const chart = chartRef.current;
    const cSeries = candleSeriesRef.current;
    const vSeries = volumeSeriesRef.current;
    if (!chart || !cSeries || !vSeries || candles.length === 0) return;

    cSeries.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );
    vSeries.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        value: c.volume ?? 0,
        color: c.close >= c.open ? "rgba(45, 212, 191, 0.24)" : "rgba(244, 63, 94, 0.24)",
      }))
    );

    const key = `${symbol}:${interval}`;
    if (fittedKeyRef.current !== key) {
      fittedKeyRef.current = key;
      chart.timeScale().fitContent();
    }

    const frame = requestAnimationFrame(() => recalcRef.current());
    return () => cancelAnimationFrame(frame);
  }, [candles, symbol, interval]);

  // Apply open position price lines independently without touching chart scroll position
  useEffect(() => {
    const cSeries = candleSeriesRef.current;
    if (!cSeries) return;

    for (const line of priceLinesRef.current) {
      cSeries.removePriceLine(line);
    }
    priceLinesRef.current = [];

    for (const pos of openPositions) {
      if (pos.entryPrice > 0) {
        const isShort = pos.side.toLowerCase() === "short";
        priceLinesRef.current.push(
          cSeries.createPriceLine({
            price: pos.entryPrice,
            color: isShort ? "#fb7185" : "#2dd4bf",
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: `${pos.side.toUpperCase()} ${pos.leverage}x Entry`,
          })
        );
      }
      if (pos.liquidationPrice && pos.liquidationPrice > 0 && liveMarkPrice > 0) {
        const dist = Math.abs(pos.liquidationPrice - liveMarkPrice) / liveMarkPrice;
        if (dist < 0.45) {
          priceLinesRef.current.push(
            cSeries.createPriceLine({
              price: pos.liquidationPrice,
              color: "#f59e0b",
              lineWidth: 1,
              lineStyle: LineStyle.Dotted,
              axisLabelVisible: true,
              title: "Liq Price",
            })
          );
        }
      }
    }
  }, [openPositions, liveMarkPrice]);

  // Recalculate bubble overlay coordinates when bubble filters or visible dataset update
  useEffect(() => {
    const frame = requestAnimationFrame(() => recalcPositions());
    return () => cancelAnimationFrame(frame);
  }, [recalcPositions]);

  const activeCandle = hoveredCandle || (candles.length > 0 ? candles[candles.length - 1] : null);
  const activeCandleBull = activeCandle ? activeCandle.close >= activeCandle.open : true;
  const activeBubbleItem = positionedBubbles.find((p) => p.bubble.id === hoveredBubbleId) || null;

  return (
    <div className="token-chart-shell">
      <div className="token-chart-toolbar">
        <div className="token-chart-ohlcv">
          <span className="token-chart-pair font-mono">{symbol}/USD</span>
          {sourceLabel && <span className="token-chart-source-tag">{sourceLabel}</span>}
          {activeCandle && (
            <div className="token-ohlcv-stats font-mono">
              <span>O <b>{formatPrice(activeCandle.open)}</b></span>
              <span>H <b>{formatPrice(activeCandle.high)}</b></span>
              <span>L <b>{formatPrice(activeCandle.low)}</b></span>
              <span className={activeCandleBull ? "text-emerald" : "text-coral"}>
                C <b>{formatPrice(activeCandle.close)}</b>
              </span>
            </div>
          )}
        </div>

        <div className="token-chart-controls">
          <div className="token-bubble-filters" aria-label="Filter chart bubbles">
            {(
              [
                { key: "all", label: `All (${counts.all})` },
                { key: "long", label: `Long (${counts.long})`, cls: "long" },
                { key: "short", label: `Short (${counts.short})`, cls: "short" },
                { key: "swap", label: `Swap (${counts.swap})`, cls: "swap" },
              ] as const
            ).map((item) => (
              <button
                key={item.key}
                type="button"
                className={`bubble-filter-pill ${"cls" in item ? item.cls : ""} ${bubbleFilter === item.key ? "active" : ""}`}
                onClick={() => setBubbleFilter(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="token-tf-pills" role="group" aria-label="Chart interval">
            {INTERVALS.map((iv) => (
              <button
                key={iv}
                type="button"
                className={`token-tf-btn font-mono ${interval === iv ? "active" : ""}`}
                onClick={() => onChangeInterval(iv)}
              >
                {iv}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="token-chart-stage">
        <div ref={containerRef} className="token-chart-canvas" />

        {loading && candles.length === 0 && (
          <div className="token-chart-skeleton" aria-label={`Loading ${symbol} chart`}>
            <div className="token-chart-skel-bars">
              {[42, 58, 52, 68, 62, 75, 70, 82, 66, 78, 86, 72, 64, 79, 88].map((h, idx) => (
                <span
                  key={idx}
                  className="sk-skeleton token-chart-skel-bar"
                  style={{ height: `${h}%` }}
                />
              ))}
            </div>
          </div>
        )}

        <div className="token-bubble-overlay" aria-label="Trade position bubbles">
          {positionedBubbles.map((item) => {
            const { bubble, x, y } = item;
            const isHovered = hoveredBubbleId === bubble.id || highlightedId === bubble.id;
            return (
              <button
                key={bubble.id}
                type="button"
                className={`tv-trade-bubble ${bubble.kind} ${bubble.isOpenPosition ? "is-open" : ""} ${isHovered ? "is-active" : ""}`}
                style={{ left: `${x}px`, top: `${y}px` }}
                onMouseEnter={() => setHoveredBubbleId(bubble.id)}
                onMouseLeave={() => setHoveredBubbleId((cur) => (cur === bubble.id ? null : cur))}
                onFocus={() => setHoveredBubbleId(bubble.id)}
                onBlur={() => setHoveredBubbleId((cur) => (cur === bubble.id ? null : cur))}
                onClick={() => onSelectBubble?.(bubble)}
                aria-label={`${bubble.title} at ${formatPrice(bubble.price)}`}
              >
                <span className="tv-bubble-glyph">{bubble.label}</span>
              </button>
            );
          })}

          {activeBubbleItem && (() => {
            const { bubble, x, y, clampedEdge } = activeBubbleItem;
            const openBelow = y < 145;
            const alignRight = x > chartSize.width - 260;
            const alignLeft = x < 140;
            const pnlVal = bubble.pnlUsd ?? 0;
            const hasPnl = bubble.pnlUsd !== undefined && (bubble.isOpenPosition || pnlVal !== 0);
            const isProfit = pnlVal >= 0;

            return (
              <div
                className={`tv-bubble-tooltip ${openBelow ? "below" : "above"} ${alignRight ? "edge-right" : alignLeft ? "edge-left" : ""}`}
                style={{ left: `${x}px`, top: `${y}px` }}
              >
                <div className="tv-tooltip-head">
                  <span className={`tv-tooltip-badge ${bubble.kind}`}>{bubble.title}</span>
                  <span className="tv-tooltip-venue">{bubble.venue}</span>
                </div>

                <div className="tv-tooltip-grid font-mono">
                  <div className="tv-tooltip-row">
                    <span>{bubble.isOpenPosition ? "Entry Price" : "Fill Price"}</span>
                    <b>{formatPrice(bubble.price)}</b>
                  </div>
                  <div className="tv-tooltip-row">
                    <span>{bubble.kind === "swap" ? "Value / Size" : "Collateral"}</span>
                    <b>
                      ${bubble.sizeUsd.toFixed(2)}
                      {bubble.leverage && bubble.leverage > 1 ? ` (${bubble.leverage}x)` : ""}
                    </b>
                  </div>
                  {bubble.sizeAsset !== undefined && bubble.sizeAsset > 0 && (
                    <div className="tv-tooltip-row">
                      <span>Quantity</span>
                      <b>{bubble.sizeAsset} {bubble.asset}</b>
                    </div>
                  )}
                  {hasPnl && (
                    <div className="tv-tooltip-row">
                      <span>{bubble.isOpenPosition ? "Unrealized PnL" : "Realized PnL"}</span>
                      <b className={isProfit ? "text-emerald" : "text-coral"}>
                        {isProfit ? "+" : "-"}${Math.abs(pnlVal).toFixed(2)}
                        {bubble.pnlPercent !== undefined
                          ? ` (${bubble.pnlPercent >= 0 ? "+" : ""}${bubble.pnlPercent.toFixed(2)}%)`
                          : ""}
                      </b>
                    </div>
                  )}
                  {bubble.liquidationPrice && bubble.liquidationPrice > 0 && (
                    <div className="tv-tooltip-row">
                      <span>Liq. Price</span>
                      <b className="text-gold">{formatPrice(bubble.liquidationPrice)}</b>
                    </div>
                  )}
                </div>

                {bubble.subtitle && (
                  <div className="tv-tooltip-sub">{bubble.subtitle}</div>
                )}

                <div className="tv-tooltip-foot font-mono">
                  <span>
                    {new Date(bubble.timestamp).toLocaleString()}
                    {clampedEdge ? " · pinned left" : ""}
                  </span>
                  {bubble.statusLabel && <span className="tv-tooltip-status">{bubble.statusLabel}</span>}
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    </div>
  );
}
