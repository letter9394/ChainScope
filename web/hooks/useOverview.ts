"use client";

import { useEffect, useState } from "react";
import { getOverview } from "@/lib/api";
import { type Overview, validateOverview } from "@/lib/pulse";

export function useOverview() {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    let current: AbortController | undefined;
    let last = 0;
    let retry: number | undefined;
    async function refresh() {
      if (disposed || current || document.hidden) return;
      const controller = new AbortController();
      current = controller;
      const timeout = window.setTimeout(() => controller.abort(), 20_000);
      setLoading(true);
      try {
        const payload = validateOverview(await getOverview(controller.signal));
        if (!disposed) {
          setData(payload);
          setFailed(false);
          last = Date.now();
        }
      } catch {
        if (!disposed) {
          setData(old => old ? { ...old, is_stale: true } : null);
          setFailed(true);
          if (!retry) retry = window.setTimeout(refresh, 20_000);
        }
      } finally {
        window.clearTimeout(timeout);
        if (!disposed) setLoading(false);
        current = undefined;
      }
    }
    function onVisibility() {
      if (!document.hidden && Date.now() - last >= 120_000) void refresh();
    }
    void refresh();
    const interval = window.setInterval(refresh, 120_000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      current?.abort();
      window.clearTimeout(retry);
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [attempt]);
  return { data, loading, failed, refresh: () => setAttempt(v => v + 1) };
}
