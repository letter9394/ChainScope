import { useEffect, useState } from "react";

import { getNews, getRisk } from "@/lib/api";

const RISK_REFRESH_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;

async function loadRisk(assetId: string, signal: AbortSignal) {
  const assessment = await getRisk(assetId, 30, signal);
  if (assessment.coin_id !== assetId || (assessment.market_context && assessment.market_context.coin_id !== assetId)) {
    throw new Error("Risk asset mismatch");
  }
  return assessment;
}

const loadNews = (assetId: string, signal: AbortSignal) => getNews(assetId, 6, signal);

interface Resource<T> {
  assetId: string;
  data: T | null;
  failed: boolean;
  pending: boolean;
}

// Each asset and resource has a separate request lifetime, including manual retries.
function useAssetResource<T>(
  assetId: string | null,
  load: (id: string, signal: AbortSignal) => Promise<T>,
  refreshMs?: number,
) {
  const [state, setState] = useState<Resource<T> | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!assetId) {
      setState(null);
      return;
    }
    let disposed = false;
    let current: AbortController | null = null;
    let timeout: number | undefined;
    let retryTimer: number | undefined;

    const refresh = async () => {
      if (current) return;
      const controller = new AbortController();
      current = controller;
      timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      setState((prev) => prev?.assetId === assetId
        ? { ...prev, pending: true }
        : { assetId, data: null, failed: false, pending: true });
      try {
        const data = await load(assetId, controller.signal);
        if (!disposed) setState({ assetId, data, failed: false, pending: false });
      } catch {
        if (!disposed) {
          // One retry for a failed one-shot request. Polling feeds already recover on their own.
          if (!refreshMs && retryTimer === undefined) {
            retryTimer = window.setTimeout(refresh, 10_000);
          }
          setState((prev) => ({
            assetId, data: prev?.assetId === assetId ? prev.data : null, failed: true, pending: false,
          }));
        }
      } finally {
        window.clearTimeout(timeout);
        current = null;
      }
    };

    void refresh();
    const timer = refreshMs ? window.setInterval(refresh, refreshMs) : undefined;
    return () => {
      disposed = true;
      current?.abort();
      window.clearTimeout(retryTimer);
      window.clearTimeout(timeout);
      window.clearInterval(timer);
    };
  }, [assetId, load, refreshMs, attempt]);

  const visible = state?.assetId === assetId ? state : null;
  return {
    data: visible?.data ?? null,
    failed: visible?.failed ?? false,
    pending: Boolean(assetId) && (visible?.pending ?? true),
    retry: () => setAttempt((n) => n + 1),
  };
}

export function useAssetDetails(assetId: string | null) {
  const risk = useAssetResource(assetId === "gold" ? null : assetId, loadRisk, RISK_REFRESH_MS);
  const news = useAssetResource(assetId, loadNews);
  return { risk, news };
}
