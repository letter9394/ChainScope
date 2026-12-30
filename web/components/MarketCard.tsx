import { useEffect, useRef, useState } from "react";

import type { MarketCoin } from "@/lib/types";
import { stamp } from "@/lib/pulse";

interface MarketCardProps {
  coin: MarketCoin;
  active: boolean;
  saved: boolean;
  linked?: boolean;
  onSelect: (coinId: string) => void;
}

const compactCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});

const priceCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});

export function formatQuote(value: number, currency?: string | null) {
  return currency === "USDT"
    ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : priceCurrency.format(value);
}

function Sparkline({ prices, source }: { prices: number[]; source: string }) {
  if (prices.length < 2 || !prices.every((value) => Number.isFinite(value) && value > 0)) return null;
  const min = Math.min(...prices);
  const span = Math.max(...prices) - min;
  const points = prices.map((value, index) =>
    `${(index * 90 / (prices.length - 1)).toFixed(1)},${span ? (30 - (value - min) / span * 28).toFixed(1) : 16}`
  ).join(" ");
  const up = prices[prices.length - 1] >= prices[0];
  return (
    <svg className="sparkline" viewBox="0 0 90 32" role="img" aria-label="近 7 日价格走势">
      <title>{source}</title>
      <polygon fill={up ? "var(--accent)" : "var(--danger)"} opacity=".08" points={"0,32 " + points + " 90,32"}/>
      <polyline fill="none" stroke={up ? "var(--accent)" : "var(--danger)"} strokeWidth="1.6" strokeLinejoin="round" points={points} />
    </svg>
  );
}

function AssetIcon({ id }: { id: string }) {
  return (
    <span className={`asset-icon ${id}`} aria-hidden="true">
      {id === "bitcoin" ? "₿" : id === "ethereum" ? (
        <svg viewBox="0 0 20 32" width="19" height="26" fill="currentColor">
          <path d="M10 0 0 16l10 6 10-6zM0 18l10 14 10-14-10 6z" />
          <path d="M10 0v22l10-6zM10 24v8l10-14z" fill="#3447a1" />
        </svg>
      ) : id === "solana" ? (
        <svg viewBox="0 0 24 20" width="21" height="18">
          <path d="M4 0h20l-4 4H0z" fill="#68f8bf" /><path d="M0 8h20l4 4H4z" fill="#62c7e3" />
          <path d="M4 16h20l-4 4H0z" fill="#a682ff" />
        </svg>
      ) : "Au"}
    </span>
  );
}

export function MarketCard({ coin, active, saved, linked, onSelect }: MarketCardProps) {
  const change = coin.price_change_percentage_24h ?? 0;
  const positive = change >= 0;
  const previousPrice = useRef(coin.current_price);
  const [tickDirection, setTickDirection] = useState<"up" | "down" | null>(null);

  useEffect(() => {
    const oldPrice = previousPrice.current;
    previousPrice.current = coin.current_price;
    if (coin.current_price === oldPrice) return;
    setTickDirection(coin.current_price > oldPrice ? "up" : "down");
    const timer = window.setTimeout(() => setTickDirection(null), 650);
    return () => window.clearTimeout(timer);
  }, [coin.current_price]);

  return (
    <button
      className={`market-card ${active ? "active" : ""}`}
      onClick={() => onSelect(coin.id)}
      type="button"
      aria-pressed={active}
    >
      <div className="coin-heading">
        <AssetIcon id={coin.id} />
        <div>
          <strong>{coin.symbol}{saved && <i aria-label="已自选"> ★</i>}</strong>
          <span>{coin.name}</span>
        </div>
        {linked ? <span className="change linked">K 线</span> : coin.price_change_percentage_24h == null ? (
          <span className="change spot">{coin.id === "gold" ? "现货" : "涨跌暂缺"}</span>
        ) : (
          <span title={coin.change_24h_as_of ? "截至 " + new Date(coin.change_24h_as_of).toLocaleString("zh-CN") : undefined} className={`change ${positive ? "positive" : "negative"}`}>
            <small>24h </small>{positive ? "+" : ""}{change.toFixed(2)}%
          </span>
        )}
      </div>
      <div className={`coin-price ${tickDirection ? `tick-${tickDirection}` : ""}`}>
        <span>{formatQuote(coin.current_price, coin.quote_currency)}{coin.quote_currency === "USDT" && <small>USDT</small>}</span>
        {coin.sparkline?.length > 1 && <Sparkline prices={coin.sparkline}
          source={["近 7 日",coin.sparkline_source,coin.sparkline_currency].filter(Boolean).join(" · ")} />}
      </div>
      <div className="coin-meta">
        <span title={coin.market_cap ? "市值 " + compactCurrency.format(coin.market_cap) : undefined}>
          {coin.is_stale && <b>历史快照 · </b>}{coin.quote_source || "现货"} · {coin.id === "gold" ? "美元 / 金衡盎司" : coin.quote_currency || "USD"}
        </span>
        <time dateTime={coin.last_updated ?? undefined} title={coin.last_updated ? new Date(coin.last_updated).toLocaleString("zh-CN") : undefined}>{stamp(coin.last_updated)}</time>
      </div>
    </button>
  );
}
