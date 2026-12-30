import { expect, test, type Page } from "@playwright/test";
import type { Asset } from "../../lib/pulse";

const assets: Asset[] = [
  ["bitcoin", "BTC", "Bitcoin", "主流", 60000, 1.99, 4, 1],
  ["ethereum", "ETH", "Ethereum", "主流", 3200, -2, -3.99, 12],
  ["solana", "SOL", "Solana", "主流", 140, 0, 8, -10],
  ["uniswap", "UNI", "Uniswap", "DeFi", 6, -0.5, -6, 1],
  ["aave", "AAVE", "Aave", "DeFi", 200, 0.2, 0, 0],
  ["render", "RENDER", "Render", "AI", 4, 0.1, null, 7],
  ["dogecoin", "DOGE", "Dogecoin", "Meme", 0.12, 0, 1, -20],
  ["litecoin", "LTC", "Litecoin", "支付", 75, 0, -0.3, 0],
].map(([id, symbol, name, sector, price, hour, day, week], i) => ({
  id: String(id), symbol: String(symbol), name: String(name), sector: String(sector),
  current_price: Number(price), market_cap: (10 - i) * 1e9, total_volume: (i + 1) * 1e8,
  change_1h: Number(hour), change_24h: day === null ? null : Number(day), change_7d: Number(week), sparkline: [],
}));

async function openPulse(page: Page, offline = false, url = "/") {
  const now = new Date().toISOString();
  const state = { offline, stale: false, reads: 0 };
  const core = assets.slice(0, 3);
  await page.routeWebSocket(/.*/, () => {});
  await page.route("https://**/*", route => route.abort());
  await page.route("**/api/**", route => {
    const url = new URL(route.request().url());
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (url.pathname === "/api/overview") {
      state.reads++;
      return state.offline ? reply({}, 503) : reply({
        assets, provider: "CoinGecko", updated_at: now, is_stale: state.stale,
      });
    }
    if (url.pathname === "/api/markets") return reply([
      ...core.map(a => ({
        ...a, last_updated: now, price_change_percentage_24h: a.change_24h,
        quote_source: "Binance Spot", quote_currency: "USDT",
      })),
      { id: "gold", symbol: "XAU", name: "Gold Spot", current_price: 2900, last_updated: now,
        quote_source: "Gold API", quote_currency: "USD", price_change_percentage_24h: null, sparkline: [] },
    ]);
    const id = url.searchParams.get("coin_id") ?? url.pathname.split("/")[3];
    const asset = core.find(a => a.id === id) ?? core[0];
    const btc = asset.id === "bitcoin";
    if (url.pathname.endsWith("/candles")) {
      const size = Number(url.searchParams.get("limit"));
      const time = Math.floor(Date.parse(now) / 900000) * 900;
      const close = asset.current_price - 1;
      return reply({
        asset_id: asset.id, symbol: asset.symbol + "USD", display_symbol: asset.symbol + "/USD",
        interval: url.searchParams.get("interval"), provider: "Kraken Spot", is_proxy: false, updated_at: now,
        candles: Array.from({ length: size }, (_, i) => ({
          time: time - (size - i - 1) * 900, open: close - 1, high: close + 1, low: close - 2, close, volume: 5,
        })),
      });
    }
    if (url.pathname.endsWith("/risk")) return reply({
      coin_id: asset.id, symbol: asset.symbol, score: 38, level: "medium", level_label: "中风险",
      sample_days: 30, calculated_at: now, summary: asset.symbol + " 波动观察",
      metrics: [
        { key: "volume", label: "成交量", value: btc ? 2 : 1.99, contribution: 8, display_value: "成交量变化" },
        { key: "volatility", label: "价格波动", value: 50, contribution: 30, display_value: "50%" },
      ],
      market_context: {
        coin_id: asset.id, available: true, fear_greed_value: 36, funding_rate_percent: btc ? -0.05 : -0.049,
        open_interest_change_5m_percent: btc ? 2 : 1.99,
      },
    });
    if (url.pathname === "/api/news") return reply({
      analysis_mode: btc ? "ai" : "rules", articles: [{
        id: asset.id, title: asset.symbol + " daily update", summary: asset.symbol + " 市场动态",
        url: "https://example.com/" + asset.id, source: "Decrypt", sentiment: "negative",
        sentiment_label: "偏消极", published_at: now, related_symbols: [asset.symbol], analysis_mode: btc ? "ai" : "rules",
      }],
    });
    return reply({}, 401);
  });
  await page.goto(url);
  const map = page.getByRole("region", { name: "市场热力图" });
  const radar = page.getByRole("region", { name: "异动雷达" });
  const brief = page.getByRole("region", { name: "今日市场简报" });
  if (!offline) await expect(map.locator(".heat-cell")).toHaveCount(assets.length);
  await expect(page.locator(".risk-title")).toContainText(url.includes("asset=ETH") ? "ETH" : "BTC");
  return { state, map, radar, brief };
}

test("heatmap ranks the filtered period and jumps from a search result to its chart", async ({ page }) => {
  const { map, state } = await openPulse(page);
  const ranked = map.locator(".ranking b");
  const cells = map.locator(".heat-cell b");
  await expect(cells.first()).toHaveText("BTC");
  await expect(ranked).toHaveText(["SOL", "BTC", "DOGE"]);
  await map.getByLabel("热力图面积").selectOption("total_volume");
  await expect(cells.first()).toHaveText("LTC");
  await map.getByRole("button", { name: "跌幅榜" }).click();
  await expect(ranked).toHaveText(["UNI", "ETH", "LTC"]);
  await map.getByRole("button", { name: "7d", exact: true }).click();
  await expect(ranked).toHaveText(["DOGE", "SOL"]);
  await ranked.first().click();
  await expect(map.locator(".inspect-head strong")).toHaveText("DOGE");
  await map.getByRole("button", { name: "DeFi" }).click();
  await expect(cells).toHaveText(["AAVE", "UNI"]);
  const search = map.getByRole("searchbox");
  await search.fill("eth");
  await expect(map.getByText("没有匹配的币种。", { exact: false })).toBeVisible();
  await map.getByRole("button", { name: "显示全部" }).click();
  await search.fill(" eTheReum ");
  await expect(cells).toHaveText(["ETH"]);
  await map.getByRole("button", { name: /查看 ETH K 线/ }).click();
  await expect(page.locator(".chart-panel h2")).toContainText("Ethereum");
  expect(state.reads).toBe(1);
});

test("guest pins persist across reloads and stay usable without writable local storage", async ({ page }) => {
  const { map } = await openPulse(page);
  await map.locator(".heat-cell").filter({ hasText: "UNI" }).click();
  await map.getByRole("button", { name: "本机关注 UNI" }).click();
  await page.reload();
  await map.getByRole("button", { name: /本机关注 1/ }).click();
  await expect(map.locator(".heat-cell b")).toHaveText(["UNI"]);
  await map.getByRole("button", { name: "本机关注 UNI" }).click();
  await expect(map.getByText(/点击星标即可/)).toBeVisible();
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => { throw new DOMException("Storage unavailable", "QuotaExceededError"); };
  });
  await page.reload();
  await map.getByRole("button", { name: "本机关注 BTC" }).click();
  await expect(map.getByText(/当前仅保留本次访问/)).toBeVisible();
  await map.getByRole("button", { name: /本机关注 1/ }).click();
  await expect(map.locator(".heat-cell b")).toHaveText(["BTC"]);
});

test("radar enforces inclusive thresholds, excludes stale prices and resets metrics on asset change", async ({ page }) => {
  const { state, map, radar } = await openPulse(page);
  const rows = radar.locator(".signal-row");
  const filter = (name: string) => radar.getByRole("button", { name, exact: true }).click();
  await filter("价格");
  await expect(rows.locator("strong")).toHaveText(["SOL", "UNI", "BTC", "ETH"]);
  await expect(rows.locator("b")).toHaveText(["+8.00%", "-6.00%", "+4.00%", "-2.00%"]);
  await radar.getByLabel("价格异动阈值").selectOption("8");
  await expect(rows.locator("strong")).toHaveText(["SOL"]);
  state.stale = true;
  await map.getByRole("button", { name: "刷新热力图" }).click();
  await expect(radar).toContainText("价格扫描等待最新快照");
  await expect(rows).toHaveCount(0);
  await filter("杠杆");
  await expect(rows.locator("b")).toHaveText(["-0.050%", "+2.00%"]);
  await filter("成交量");
  await expect(rows.locator("b")).toHaveText("2.00×");
  await page.locator(".market-grid .market-card").filter({ hasText: "ETH" }).click();
  await expect(radar).toContainText("仅检查 ETH");
  await expect(rows).toHaveCount(0);
  await filter("杠杆");
  await expect(rows).toHaveCount(0);
});

test("overview failures preserve working candles and a failed refresh retires price signals", async ({ page }) => {
  const { state, map, radar } = await openPulse(page, true);
  await expect(map.getByRole("button", { name: "重试热力图" })).toBeVisible();
  await expect(page.locator(".ohlc-strip")).toContainText("59999.00");
  state.offline = false;
  await map.getByRole("button", { name: "重试热力图" }).click();
  await radar.getByRole("button", { name: "价格", exact: true }).click();
  await expect(radar.locator(".signal-row")).toHaveCount(4);
  state.offline = true;
  await map.getByRole("button", { name: "刷新热力图" }).click();
  await expect(map).toContainText("热力图更新失败");
  await expect(map.locator(".heat-cell")).toHaveCount(assets.length);
  await expect(radar.locator(".signal-row")).toHaveCount(0);
  await expect(page.locator(".ohlc-strip")).toContainText("59999.00");
});

test("brief uses known moves and attributed news while live quotes and candle currencies stay distinct", async ({ page }) => {
  const { brief } = await openPulse(page);
  await brief.getByRole("button", { name: /市场简报/ }).click();
  await expect(brief).toContainText("3 个上涨，3 个下跌，1 个持平");
  await expect(brief).toContainText("首要因素为价格波动（30 分）");
  await expect(brief).toContainText("AI 新闻摘要");
  await expect(brief.getByRole("link", { name: /BTC 市场动态/ })).toHaveAttribute("href", "https://example.com/bitcoin");
  const quote = page.locator(".chart-panel .current-quote");
  const card = page.locator(".market-grid .market-card.active");
  await expect(card.locator(".coin-price")).toContainText("60,000.00");
  await expect(card.locator(".coin-meta")).toContainText("Binance Spot · USDT");
  await expect(quote.locator("strong")).toHaveText("60,000.00");
  await expect(quote).toContainText("BTC/USDT · Binance Spot");
  await expect(quote.locator(".chart-close")).toContainText("BTC/USD 59,999.00");
  await expect(page.locator(".native-chart-meta")).toContainText("Kraken Spot");
  await page.locator(".market-grid .market-card").filter({ hasText: "ETH" }).click();
  await expect(brief.getByRole("link", { name: /ETH daily update/ })).toBeVisible();
  await expect(brief).not.toContainText("AI 新闻摘要");
});

test("visitor can read and copy a bilingual snapshot with sources on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 790 });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  const { brief } = await openPulse(page);
  await brief.getByRole("button", { name: /市场简报/ }).click();
  await brief.getByRole("button", { name: "阅读完整简报" }).click();
  const modal = page.getByRole("dialog");
  await expect(modal).toContainText("板块对比");
  await expect(modal).toContainText("AI 摘要");
  await modal.getByRole("button", { name: "English" }).click();
  await expect(modal).toContainText("Market briefing");
  await expect(modal).toContainText("3 of 7 assets rose");
  await modal.getByRole("button", { name: "Copy briefing" }).click();
  await expect(modal.getByRole("textbox")).toHaveValue(/CoinGecko[\s\S]*https:\/\/example.com\/bitcoin/);
  await expect.poll(() => modal.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
});

test("mobile navigation follows replaced news and guest alert panels", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPulse(page, false, "/?asset=ETH");
  const active = page.locator("nav [aria-current]");
  await expect(active).toHaveAttribute("href", "#top");
  await page.locator(".market-card").filter({ hasText: "SOL" }).click();
  await expect(page.locator(".risk-title")).toContainText("SOL");
  for (const hash of ["#heatmap", "#radar", "#news", "#alerts", "#top"]) {
    await page.locator('nav a[href="' + hash + '"]').click();
    await expect(active).toHaveAttribute("href", hash);
  }
});

test("direct radar links survive layout shifts until the visitor interacts", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { radar } = await openPulse(page, false, "/#radar");
  const top = () => radar.evaluate(el => Math.round(el.getBoundingClientRect().top));
  const chart = page.locator("#chart");
  await chart.evaluate(el => { el.style.paddingBottom = "570px"; });
  await expect.poll(top).toBe(20);
  await expect(page.locator("nav [aria-current]")).toHaveAttribute("href", "#radar");
  await page.locator('nav a[href="#heatmap"]').click();
  await chart.evaluate(el => { el.style.paddingBottom = "280px"; });
  await expect(page.locator("nav [aria-current]")).toHaveAttribute("href", "#heatmap");
  await expect(page.locator("#heatmap h2")).toBeInViewport();
  await page.keyboard.press("End");
  await expect(page.locator("footer")).toBeInViewport();
  await chart.evaluate(el => { el.style.paddingBottom = "290px"; });
  await expect(page.locator("nav [aria-current]")).toHaveAttribute("href", "#alerts");
  await expect(page.locator("footer")).toBeInViewport();
});

test("mobile navigation and saved themes work without horizontal page overflow", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const { brief, map } = await openPulse(page);
  const root = page.locator("html");
  const overflow = () => root.evaluate(el => el.scrollWidth - el.clientWidth);
  await page.getByRole("button", { name: "切换浅色主题" }).click();
  await expect(root).toHaveAttribute("data-theme", "light");
  await page.reload();
  await expect(root).toHaveAttribute("data-theme", "light");
  await brief.getByRole("button", { name: /市场简报/ }).click();
  await expect(brief.locator(".brief-detail")).toBeVisible();
  await expect(map.locator(".heat-cell")).toHaveCount(assets.length);
  await expect.poll(overflow).toBeLessThanOrEqual(1);
  await page.getByRole("navigation", { name: "主导航" }).getByRole("link", { name: "热力图" }).click();
  await expect(page).toHaveURL(/#heatmap$/);
  await expect(map.getByRole("searchbox")).toBeInViewport();
  await page.getByRole("button", { name: "切换深色主题" }).click();
  await expect(root).toHaveAttribute("data-theme", "dark");

  await expect.poll(overflow).toBeLessThanOrEqual(1);
});
