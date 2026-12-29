import { expect, test, type Page, type Route } from "@playwright/test";

const now = "2026-12-01T00:00:00Z";

function candles(url: URL, last: number, provider = "Binance Spot") {
  const count = Number(url.searchParams.get("limit"));
  const interval = url.searchParams.get("interval");
  const gold = url.pathname.includes("/gold/");
  const exact = provider === "Massive Forex";
  return {
    asset_id: gold ? "gold" : "bitcoin",
    symbol: exact ? "C:XAUUSD" : gold ? "PAXGUSDT" : "BTCUSDT",
    display_symbol: exact ? "XAU/USD" : gold ? "PAXG/USDT" : "BTC/USDT",
    interval, provider, is_proxy: gold && !exact, proxy_notice: null, updated_at: now,
    candles: Array.from({ length: count }, (_, index) => {
      const bar = last - count + 1 + index;
      const open = 1000 + bar;
      return {
        time: 1_790_000_000 + bar * (interval === "5m" ? 300 : 900),
        open, high: open + 1, low: open - 1, close: open + 0.5, volume: 50,
      };
    }),
  };
}

type CandleResponder = (route: Route, url: URL, full: boolean) => Promise<void>;

async function startChart(page: Page, respond: CandleResponder) {
  await page.clock.install({ time: new Date(now) });
  await page.routeWebSocket(/.*/, () => {});
  await page.route("https://**/*", (route) => route.abort());
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/candles")) return respond(route, url, url.searchParams.get("limit") === "300");
    if (url.pathname === "/api/markets") return route.fulfill({ json: [
      { id: "bitcoin", name: "Bitcoin", symbol: "BTC", current_price: 1250, last_updated: now, price_change_percentage_24h: 1 },
      { id: "gold", name: "Gold Spot", symbol: "XAU", current_price: 4100, last_updated: now, price_change_percentage_24h: null },
    ] });
    if (url.pathname.endsWith("/risk")) return route.fulfill({ json: {
      coin_id: "bitcoin", score: 42, level: "medium", level_label: "中风险", metrics: [], calculated_at: now,
    } });
    if (url.pathname === "/api/news") return route.fulfill({ json: { articles: [], analysis_mode: "rules" } });
    return route.fulfill({ status: 401, json: { detail: "未登录" } });
  });
  await page.goto("/");
}

async function openChart(page: Page, respond: CandleResponder) {
  await startChart(page, respond);
  await expect(page.locator(".ohlc-strip")).toContainText("1299.50");
}

test("retries a stalled first history request before starting incremental polls", async ({ page }) => {
  const limits: number[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await startChart(page, async (route, url, full) => {
    limits.push(Number(url.searchParams.get("limit")));
    const first = limits.length === 1;
    if (first) await pending;
    await route.fulfill({ json: candles(url, first ? 800 : full ? 299 : 300) });
  });
  await expect.poll(() => limits).toEqual([300]);
  await page.clock.fastForward(15_100);
  const error = page.locator(".chart-state-error");
  await expect(error).toContainText("K 线请求超时，3 秒后自动重试");
  await expect(error.getByRole("button", { name: "重试" })).toBeVisible();
  expect(limits).toEqual([300]);
  await page.clock.fastForward(3_100);
  await expect(page.locator(".ohlc-strip")).toContainText("1299.50");
  await expect(error).toHaveCount(0);
  release();
  await page.clock.fastForward(2_100);
  await expect(page.locator(".ohlc-strip")).toContainText("1300.50");
  expect(limits.slice(0, 3)).toEqual([300, 300, 2]);
});

test("backs off repeated first-load failures and lets a manual retry replace the timer", async ({ page }) => {
  let fullRequests = 0;
  let ready = false;
  await startChart(page, async (route, url, full) => {
    if (full) fullRequests += 1;
    if (!ready) return route.fulfill({ status: 503, json: { detail: "服务启动中" } });
    return route.fulfill({ json: candles(url, 299) });
  });
  const error = page.locator(".chart-state-error");
  for (const seconds of [3, 8, 20]) {
    await expect(error).toContainText(`服务启动中，${seconds} 秒后自动重试`);
    await page.clock.fastForward(seconds * 1000 + 100);
  }
  await expect(error).toContainText("60 秒后自动重试");
  await page.clock.fastForward(30_000);
  expect(fullRequests).toBe(4);
  ready = true;
  await error.getByRole("button", { name: "重试" }).click();
  // Move off the recovered canvas so the OHLC strip shows the newest candle.
  await page.mouse.move(0, 0);
  await expect(page.locator(".ohlc-strip")).toContainText("1299.50");
  await page.clock.fastForward(35_000);
  await expect(page.locator(".incremental-status")).toHaveClass(/live/);
  expect(fullRequests).toBe(5);
});

test("drops a scheduled history retry when the timeframe changes", async ({ page }) => {
  const history: string[] = [];
  await startChart(page, async (route, url, full) => {
    const interval = url.searchParams.get("interval")!;
    if (full) history.push(interval);
    const data = candles(url, 500);
    if (interval === "15m") data.asset_id = "ethereum";
    return route.fulfill({ json: data });
  });
  await expect(page.locator(".chart-state-error")).toContainText("K 线数据不完整");
  await page.getByRole("button", { name: "5分", exact: true }).click();
  await expect(page.locator(".ohlc-strip")).toContainText("1500.50");
  await page.clock.fastForward(5_000);
  await expect(page.locator(".incremental-status")).toHaveClass(/live/);
  expect(history).toEqual(["15m", "5m"]);
});

test("rebuilds history across a gap without displaying a partial series", async ({ page }) => {
  let fullRequests = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await openChart(page, async (route, url, full) => {
    if (full && ++fullRequests > 1) await pending;
    await route.fulfill({ json: candles(url, full && fullRequests === 1 ? 299 : 306) });
  });
  await page.clock.fastForward(2100);
  await expect(page.locator(".incremental-status")).toContainText("正在补齐");
  await expect(page.locator(".ohlc-strip")).toContainText("1299.50");
  release();
  await expect(page.locator(".ohlc-strip")).toContainText("1306.50");
  await expect(page.locator(".current-quote")).toContainText("1,306.50");
  await expect(page.locator(".current-quote")).toContainText("BTC/USDT");
  await expect(page.locator(".native-chart-meta")).toContainText("300 根");
  await expect(page.locator(".incremental-status")).toHaveClass(/live/);
  expect(fullRequests).toBe(2);
});

test("cancels provider recovery on a timeframe change", async ({ page }) => {
  let initial = true;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await openChart(page, async (route, url, full) => {
    if (url.searchParams.get("interval") === "5m") return route.fulfill({ json: candles(url, 500) });
    if (initial) {
      initial = false;
      return route.fulfill({ json: candles(url, 299) });
    }
    if (full) await pending;
    await route.fulfill({ json: candles(url, 300, "Binance.US Spot") });
  });
  await page.clock.fastForward(2100);
  await expect(page.locator(".incremental-status")).toContainText("正在补齐");
  await page.getByRole("button", { name: "5分", exact: true }).click();
  await expect(page.locator(".ohlc-strip")).toContainText("1500.50");
  release();
  await page.clock.fastForward(2100);
  await expect(page.locator(".native-chart-meta")).toContainText("Binance Spot");
  await expect(page.locator(".ohlc-strip")).toContainText("1500.50");
});

test("recovers from a stalled poll, ignores an old response and rolls the window", async ({ page }) => {
  let polls = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await openChart(page, async (route, url, full) => {
    if (full) return route.fulfill({ json: candles(url, 299) });
    const poll = ++polls;
    if (poll === 1) await pending;
    await route.fulfill({ json: candles(url, poll === 1 ? 800 : poll === 2 ? 298 : 300) });
  });
  await page.clock.fastForward(2100);
  await expect.poll(() => polls).toBe(1);
  await page.clock.fastForward(15_100);
  await expect(page.locator(".incremental-status")).toHaveClass(/retrying/);
  release();
  await page.clock.fastForward(2100);
  await expect.poll(() => polls).toBe(2);
  await expect(page.locator(".ohlc-strip")).toContainText("1299.50");
  await page.clock.fastForward(2100);
  await expect(page.locator(".ohlc-strip")).toContainText("1300.50");
  await expect(page.locator(".native-chart-meta")).toContainText("300 根");
  await expect(page.locator(".incremental-status")).toHaveClass(/live/);
});

test("replaces the gold proxy with recovered spot history and adapts the refresh interval", async ({ page }) => {
  let exactRequests = 0;
  await openChart(page, async (route, url) => {
    if (url.searchParams.get("source") !== "exact") return route.fulfill({ json: candles(url, 299) });
    const proxy = ++exactRequests === 1;
    await route.fulfill({ json: candles(url, proxy ? 400 : 350, proxy ? "Binance Spot" : "Massive Forex") });
  });
  await page.getByRole("button", { name: /XAU Gold Spot/ }).click();
  await page.getByRole("button", { name: "站内备用图" }).click();
  await page.getByRole("button", { name: /现货 XAU\/USD/ }).click();
  await expect(page.locator(".proxy-notice")).toContainText("已切换到 PAXG");
  await page.clock.fastForward(2100);
  await expect(page.locator(".native-chart-meta")).toContainText("Massive Forex");
  await expect(page.locator(".ohlc-strip")).toContainText("1350.50");
  await page.clock.fastForward(10_000);
  expect(exactRequests).toBe(3);
  await page.getByRole("button", { name: "实时代理 PAXG" }).click();
  await expect(page.locator(".native-chart-meta")).toContainText("PAXG/USDT");
  await expect(page.locator(".ohlc-strip")).toContainText("1299.50");
});

test("marks cached emergency candles offline until a valid tail returns", async ({ page }) => {
  let calls = 0;
  await openChart(page, async (route, url) => {
    const call = ++calls;
    const bars = candles(url, call === 1 ? 299 : call === 2 ? 298 : 300);
    await route.fulfill({ json: { ...bars, is_stale: call < 3 } });
  });
  await expect(page.locator(".incremental-status")).toHaveClass(/retrying/);
  await expect(page.locator(".current-quote")).toContainText("上次 K 线报价");
  await page.clock.fastForward(2100);
  await expect.poll(() => calls).toBe(2);
  await expect(page.locator(".ohlc-strip")).toContainText("1299.50");
  await page.clock.fastForward(2100);
  await expect(page.locator(".incremental-status")).toHaveClass(/live/);
  await expect(page.locator(".ohlc-strip")).toContainText("1300.50");
});
