"use client";

import { useEffect, useState } from "react";
import { getCandles } from "@/lib/api";
import type { CandleInterval, CandleSeries } from "@/lib/types";

type GoldSource = "proxy" | "exact";
type ChartState = {
  key: string;
  series: CandleSeries | null;
  status: "connecting" | "live" | "recovering" | "retrying" | "failed";
  error: string | null;
};

const HISTORY = 300;
const TIMEOUT_MS = 15_000;
// Give a cold server a few chances to wake, then probe at most once a minute.
const HISTORY_RETRY_MS = [3_000, 8_000, 20_000, 60_000];
const intervalSeconds: Record<CandleInterval, number> = {
  "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
  "1h": 3600, "4h": 14400, "1d": 86400, "1w": 604800,
};

function sameSource(a: CandleSeries, b: CandleSeries) {
  return a.symbol === b.symbol && a.provider === b.provider && a.is_proxy === b.is_proxy;
}

function validate(series: CandleSeries, assetId: string, interval: CandleInterval) {
  if (series.asset_id !== assetId || series.interval !== interval || !series.symbol || !series.provider
    || !Number.isFinite(Date.parse(series.updated_at))
    || !Array.isArray(series.candles) || series.candles.length < 2
    || series.candles.some((bar, index, bars) =>
      !Number.isSafeInteger(bar.time) || bar.time <= 0
      || (index > 0 && bars[index - 1].time >= bar.time)
      || ![bar.open, bar.close, bar.high, bar.low].every((price) => Number.isFinite(price) && price > 0)
      || bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)
      || !Number.isFinite(bar.volume) || bar.volume < 0)) {
    throw new Error("K 线数据不完整");
  }
}

// The overlap finalizes the previously open candle. Without it, even two
// adjacent batches may have an incorrect close at the boundary.
function mergeTail(previous: CandleSeries, incoming: CandleSeries): CandleSeries | null {
  if (!sameSource(previous, incoming)) return null;
  const last = previous.candles.at(-1)!.time;
  const next = incoming.candles.at(-1)!.time;
  if (next < last || Date.parse(incoming.updated_at) < Date.parse(previous.updated_at)) {
    throw new Error("收到过期 K 线");
  }
  if (!incoming.candles.some((bar) => bar.time === last)
    || next - last > intervalSeconds[previous.interval]) return null;

  const byTime = new Map(previous.candles.map((bar) => [bar.time, bar]));
  for (const bar of incoming.candles) byTime.set(bar.time, bar);
  const candles = [...byTime.values()].sort((a, b) => a.time - b.time).slice(-HISTORY);
  return { ...incoming, candles };
}

export function useCandleSeries(
  assetId: string, interval: CandleInterval, source: GoldSource | undefined, reloadNonce: number,
) {
  const key = [assetId, interval, source, reloadNonce].join(":");
  const [state, setState] = useState<ChartState | null>(null);

  useEffect(() => {
    let stopped = false;
    let pending: AbortController | undefined;
    let timer: number | undefined;
    let current: CandleSeries | null = null;
    let failures = 0;

    async function load(limit: number) {
      const controller = new AbortController();
      pending = controller;
      const timeout = window.setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const result = await getCandles(assetId, interval, limit, controller.signal, source);
        if (controller.signal.aborted) throw new Error("K 线请求已取消");
        validate(result, assetId, interval);
        return result;
      } catch (reason) {
        if (controller.signal.aborted) throw new Error("K 线请求超时");
        throw reason;
      } finally {
        window.clearTimeout(timeout);
        pending = undefined;
      }
    }

    async function refresh() {
      if (stopped || pending || document.hidden) return;
      if (!current) setState(null);
      try {
        const result = await load(current ? 2 : HISTORY);
        if (stopped) return;
        // A fallback snapshot is useful on first load, but cannot confirm a live tail.
        if (current && result.is_stale) throw new Error("K 线来源暂不可用");
        let next = current ? mergeTail(current, result) : result;
        if (!next) {
          // A different feed or a missed interval needs its own complete
          // history. Keep displaying the last coherent snapshot until then.
          setState({ key, series: current, status: "recovering", error: null });
          next = await load(HISTORY);
          if (stopped) return;
          if (next.is_stale || !sameSource(next, result) || next.candles.length <= 2
            || next.candles.at(-1)!.time < result.candles.at(-1)!.time) {
            throw new Error("完整 K 线尚未同步");
          }
          if (next.candles.at(-1)!.time === result.candles.at(-1)!.time
            && Date.parse(next.updated_at) < Date.parse(result.updated_at)) {
            next = mergeTail(next, result)!;
          }
        }
        current = next;
        setState({ key, series: current, status: current.is_stale ? "retrying" : "live", error: null });
      } catch (reason) {
        if (stopped) return;
        if (!current) {
          const delay = HISTORY_RETRY_MS[Math.min(failures, HISTORY_RETRY_MS.length - 1)];
          failures += 1;
          const message = reason instanceof Error ? reason.message : "K 线数据加载失败";
          const error = `${message}，${delay / 1000} 秒后自动重试。`;
          setState({ key, series: null, status: "retrying", error });
          timer = window.setTimeout(refresh, delay);
          return;
        }
        setState({ key, series: current, status: "retrying", error: null });
      }
      // Schedule only after the previous request finishes. A recovered gold
      // feed can switch between delayed XAU and the live PAXG proxy.
      const delay = assetId === "gold" && !current.is_proxy ? 5 * 60_000 : 2_000;
      timer = window.setTimeout(refresh, delay);
    }

    function onVisibility() {
      window.clearTimeout(timer);
      if (!document.hidden) void refresh();
    }
    document.addEventListener("visibilitychange", onVisibility);
    void refresh();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stopped = true;
      pending?.abort();
      window.clearTimeout(timer);
    };
  }, [assetId, interval, source, key]);

  // Hide the previous asset immediately, including the render before cleanup.
  return state?.key === key ? state : { key, series: null, status: "connecting", error: null } as const;
}
