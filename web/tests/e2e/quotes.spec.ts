import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { mergeMarketSnapshot } from "../../hooks/useLiveCryptoPrices";
import type { MarketCoin } from "../../lib/types";

const now = Date.parse("2026-11-01T00:00:00Z");
const bitcoin: MarketCoin = {
  id: "bitcoin", name: "Bitcoin", symbol: "BTC", image: null, current_price: 84_000,
  market_cap: 1_670_000_000_000, total_volume: null, price_change_percentage_24h: 1.2,
  price_change_percentage_7d: null, sparkline: [], last_updated: new Date(now - 60_000).toISOString(),
};

test("snapshot refresh updates metadata and membership without rolling back a more recent quote", () => {
  const newer = { ...bitcoin, current_price: 84_100, price_change_percentage_24h: 2.1, last_updated: new Date(now).toISOString() };
  const snapshot = { ...bitcoin, market_cap: 1_680_000_000_000 };
  const previous = [newer, { ...bitcoin, id: "gold", symbol: "XAU" }];
  expect(mergeMarketSnapshot(previous, [snapshot])).toEqual([{ ...newer, market_cap: snapshot.market_cap }]);
  expect(mergeMarketSnapshot(previous, [{ ...snapshot, last_updated: null }])[0].current_price).toBe(84_100);
  expect(mergeMarketSnapshot([bitcoin], [{ ...bitcoin, is_stale: true }])[0].is_stale).toBe(true);
  expect(mergeMarketSnapshot([{ ...bitcoin, is_stale: true }], [newer])).toEqual([newer]);
});

test("retains the quote currency and venue when a slower REST feed fills in dollar history", () => {
  const live = {
    ...bitcoin, current_price: 84_150, quote_currency: "USDT" as const, quote_source: "Binance Spot",
    last_updated: new Date(now).toISOString(), streaming: true, is_stale: false,
  };
  const snapshot: MarketCoin = {
    ...bitcoin, quote_currency: "USD", quote_source: "Kraken Spot",
    change_24h_as_of: new Date(now - 900_000).toISOString(), price_change_percentage_24h: -1.5,
    sparkline: [82_000, 83_000, 84_000], sparkline_source: "Kraken Spot", sparkline_currency: "USD",
  };
  const [combined] = mergeMarketSnapshot([live], [snapshot]);
  expect(combined).toMatchObject({
    current_price: live.current_price, price_change_percentage_24h: live.price_change_percentage_24h,
    quote_currency: "USDT", quote_source: "Binance Spot", is_stale: false,
    sparkline: snapshot.sparkline, sparkline_source: "Kraken Spot", sparkline_currency: "USD",
  });
  expect(combined.change_24h_as_of).toBeUndefined();
  const newer = { ...snapshot, last_updated: new Date(now + 10_000).toISOString() };
  expect(mergeMarketSnapshot([combined], [{ ...newer, is_stale: true }])[0]).toMatchObject({
    current_price: live.current_price, quote_currency: "USDT", quote_source: "Binance Spot", is_stale: false,
  });
  expect(mergeMarketSnapshot([combined], [newer])).toEqual([newer]);
  const [cached] = mergeMarketSnapshot([{ ...newer, is_stale: true }], [live]);
  expect(cached).toMatchObject({
    quote_currency: "USD", quote_source: "Kraken Spot", is_stale: true,
    change_24h_as_of: snapshot.change_24h_as_of,
  });
});

async function openDashboard(page: Page, markets: () => Promise<MarketCoin[]>) {
  const streams: WebSocketRoute[] = [];
  await page.clock.install({ time: new Date(now - 60_000) });
  await page.clock.pauseAt(new Date(now));
  await page.routeWebSocket(/.*/, (socket) => {
    if (new URL(socket.url()).hostname === "stream.binance.com") streams.push(socket);
  });
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/markets") return route.fulfill({ json: await markets() });
    return route.fulfill({ status: path === "/api/auth/me" ? 401 : 503, json: { detail: "offline fixture" } });
  });
  await page.goto("/");
  await expect.poll(() => streams.length).toBe(1);
  return streams;
}

const frame = (data: Record<string, unknown> = {}) =>
  JSON.stringify({ data: { s: "BTCUSDT", c: "85123.45", P: "-3.25", E: now, ...data } });

test("an early ticker survives the first snapshot and a delayed poll, then yields to newer REST data", async ({ page }) => {
  let releaseSnapshot!: () => void;
  const pending = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
  let polls = 0;
  const [socket] = await openDashboard(page, async () => {
    polls++;
    await pending;
    if (polls < 3) return [{ ...bitcoin, name: `Snapshot ${polls}` }];
    return [{ ...bitcoin, current_price: 86_000, last_updated: new Date(now + 25_000).toISOString() }];
  });
  const card = page.locator(".market-card").filter({ hasText: "BTC" });
  socket.send(frame());
  await expect(page.locator(".live-status.live")).toBeVisible();
  releaseSnapshot();
  await expect(card).toContainText("Snapshot 1");
  await expect(card).toContainText("85,123.45");
  socket.send(frame({ E: now - 1, c: "1000" }));
  socket.send(frame({ E: now, c: "2000" }));
  await page.clock.fastForward(15_001);
  await expect(card).toContainText("Snapshot 2");
  await expect(card).toContainText("85,123.45");
  await expect(card).toContainText("-3.25%");
  await page.clock.fastForward(15_000);
  await expect(card).toContainText("86,000.00");
});

test("invalid and replayed frames cannot establish or extend live status, and a new connection can recover", async ({ page }) => {
  const streams = await openDashboard(page, async () => [bitcoin]);
  const card = page.locator(".market-card").filter({ hasText: "BTC" });
  const status = page.locator(".live-status");
  await expect(card).toContainText("84,000.00");
  streams[0].send("broken");
  for (const bad of [{ E: null }, { E: now - 60_000 }, { E: now + 60_000 }, { c: "0" }, { c: "-1" }, { P: null }, { P: "" }, { s: "UNKNOWN" }]) {
    streams[0].send(frame(bad));
  }
  await page.clock.fastForward(1_000);
  await expect(status).toHaveClass(/connecting/);
  await expect(card).toContainText("84,000.00");
  streams[0].send(frame({ E: now + 1_000 }));
  await expect(card).toContainText("85,123.45");
  await page.clock.fastForward(10_000);
  streams[0].send(frame({ E: now, c: "90000" }));
  await page.clock.fastForward(5_001);
  await expect(status).toHaveClass(/fallback/);
  await expect(card).toContainText("85,123.45");
  await page.clock.fastForward(5_001);
  await expect.poll(() => streams.length).toBe(2);
  await expect(status).toHaveClass(/fallback/);
  streams[1].send(frame({ E: now + 21_000, c: "85200" }));
  await expect(card).toContainText("85,200.00");
  await expect(page.locator(".live-status.live")).toBeVisible();
});
