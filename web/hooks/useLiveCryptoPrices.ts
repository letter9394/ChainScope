"use client";

import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

import type { MarketCoin } from "@/lib/types";

export type LiveMarketStatus = "connecting" | "live" | "fallback";

const assets = new Map([
  ["BTCUSDT", { id: "bitcoin", symbol: "BTC", name: "Bitcoin" }],
  ["ETHUSDT", { id: "ethereum", symbol: "ETH", name: "Ethereum" }],
  ["SOLUSDT", { id: "solana", symbol: "SOL", name: "Solana" }],
]);

const streams = Array.from(assets.keys(), (symbol) => `${symbol.toLowerCase()}@ticker`).join("/");
const streamUrl = `wss://stream.binance.com:9443/stream?streams=${streams}`;
const SILENCE_MS = 15_000;
const RECONNECT_MS = 5_000;

// Local markers only. The REST snapshot owns asset membership and metadata.
type QuotedMarket = MarketCoin & { provisional?: boolean; streaming?: boolean };

function quoteTime(market: MarketCoin) {
  return Date.parse(market.last_updated ?? "") || 0;
}

export function mergeMarketSnapshot(current: MarketCoin[], incoming: MarketCoin[]): MarketCoin[] {
  return incoming.map((snapshot): QuotedMarket => {
    const previous: QuotedMarket | undefined = current.find((market) => market.id === snapshot.id);
    if (!previous) return snapshot;
    const time = quoteTime(snapshot);
    const previousTime = quoteTime(previous);
    const live = previous.streaming && !previous.is_stale;
    if (!(snapshot.is_stale && live) && (time > previousTime || (time === previousTime && !live))) return snapshot;

    // A quote travels with its source, unit and change window. Historical metadata
    // (including an independently attributed sparkline) can still be refreshed.
    return {
      ...snapshot,
      current_price: previous.current_price,
      quote_source: previous.quote_source,
      quote_currency: previous.quote_currency,
      price_change_percentage_24h: previous.price_change_percentage_24h,
      change_24h_as_of: previous.change_24h_as_of,
      last_updated: previous.last_updated,
      streaming: previous.streaming,
      is_stale: live ? false : previous.is_stale || snapshot.is_stale,
    };
  });
}

function decimal(value: unknown) {
  return typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
}

function parseTicker(message: string) {
  let data;
  try {
    data = JSON.parse(message)?.data;
  } catch {
    return null;
  }
  const asset = assets.get(data?.s);
  const price = decimal(data?.c);
  const change = decimal(data?.P);
  const time = data?.E;
  if (!asset || !Number.isFinite(price) || price <= 0 || !Number.isFinite(change) || change < -100) return null;
  if (!Number.isSafeInteger(time) || Math.abs(Date.now() - time) > SILENCE_MS) return null;
  return { asset, price, change, time: Number(time) };
}

function applyTicker(current: QuotedMarket[], tick: NonNullable<ReturnType<typeof parseTicker>>): QuotedMarket[] {
  const { asset, price, change, time } = tick;
  const previous = current.find((market) => market.id === asset.id);
  const quote = {
    current_price: price,
    quote_source: "Binance Spot",
    quote_currency: "USDT" as const,
    price_change_percentage_24h: change,
    change_24h_as_of: null,
    last_updated: new Date(time).toISOString(),
    is_stale: false,
    streaming: true,
  };
  if (previous) {
    if (quoteTime(previous) >= time) return current;
    return current.map((market) => market === previous ? { ...market, ...quote } : market);
  }
  // A ticker may arrive before the initial REST request finishes.
  if (current.some((market) => !market.provisional)) return current;
  return [...current, {
    ...asset, ...quote, provisional: true,
    image: null, market_cap: null, total_volume: null, price_change_percentage_7d: null, sparkline: [],
  }];
}

export function useLiveCryptoPrices(
  setMarkets: Dispatch<SetStateAction<MarketCoin[]>>,
): LiveMarketStatus {
  const [status, setStatus] = useState<LiveMarketStatus>("connecting");

  useEffect(() => {
    const latest = new Map<string, number>();
    let socket: WebSocket | null = null;
    let timer: number;
    let stopped = false;

    const disconnect = () => {
      window.clearTimeout(timer);
      const previous = socket;
      socket = null;
      previous?.close();
    };

    const fallback = () => {
      disconnect();
      if (stopped) return;
      setStatus("fallback");
      setMarkets((current: QuotedMarket[]) => current.map((market) =>
        market.streaming ? { ...market, streaming: false } : market));
      timer = window.setTimeout(connect, RECONNECT_MS);
    };

    const connect = () => {
      if (stopped) return;
      let connection: WebSocket;
      try {
        connection = new WebSocket(streamUrl);
      } catch {
        fallback();
        return;
      }
      socket = connection;
      // An open socket with no valid traffic must not keep the dashboard live.
      timer = window.setTimeout(fallback, SILENCE_MS);
      connection.onmessage = (event) => {
        if (socket !== connection) return;
        const tick = parseTicker(event.data);
        if (!tick || tick.time <= (latest.get(tick.asset.id) ?? 0)) return;
        latest.set(tick.asset.id, tick.time);
        window.clearTimeout(timer);
        timer = window.setTimeout(fallback, SILENCE_MS);
        setStatus("live");
        setMarkets((current) => applyTicker(current, tick));
      };
      connection.onerror = connection.onclose = () => {
        if (socket === connection) fallback();
      };
    };

    connect();
    return () => {
      stopped = true;
      disconnect();
    };
  }, [setMarkets]);

  return status;
}
