import { useEffect, useState } from "react";

/**
 * Shared 1-second clock hook used to render live `Will run in MM:SS` countdowns
 * cleanly from backend `nextRunAt` timestamps without polling.
 */
export function useNowMs(enabled: boolean = true): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [enabled]);

  return nowMs;
}

export function formatWillRunIn(nextRunAt?: string, nowMs: number = Date.now()): string | null {
  if (!nextRunAt) return null;
  const targetMs = new Date(nextRunAt).getTime();
  if (!Number.isFinite(targetMs)) return null;
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (diffSec === 0) return "Executing soon...";
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}
