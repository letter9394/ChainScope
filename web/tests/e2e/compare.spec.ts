import { expect, test, type Page } from "@playwright/test";

const names = {
  bitcoin: ["BTC", "Bitcoin"], ethereum: ["ETH", "Ethereum"],
  solana: ["SOL", "Solana"], gold: ["XAU", "Gold Spot"],
};
const now = "2025-12-01T00:00:00Z";
const quotes = Object.entries(names).map(([id, [symbol, name]]) => ({
  id, name, symbol, current_price: 1200, price_change_percentage_24h: null, last_updated: now,
}));

async function openCompare(page: Page, faults = false) {
  const requests: string[] = [];
  await page.routeWebSocket(/.*/, () => {});
  await page.route("https://**/*", route => route.abort());
  await page.route("**/api/**", route => {
    const url = new URL(route.request().url());
    const answer = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (url.pathname === "/api/markets") return answer(quotes);
    if (url.pathname === "/api/news") return answer({ articles: [], analysis_mode: "rules" });
    if (url.pathname.endsWith("/risk")) return answer({
      coin_id: "bitcoin", symbol: "BTC", score: 40, level: "medium", level_label: "中风险",
      metrics: [], sample_days: 30, calculated_at: now,
    });
    if (!url.pathname.endsWith("/candles")) return answer({}, 401);
    const id = url.pathname.split("/")[3] as keyof typeof names;
    const limit = Number(url.searchParams.get("limit"));
    const interval = url.searchParams.get("interval")!;
    const inCompare = limit > 2 && limit < 300;
    if (inCompare) requests.push(id);
    const proxy = id === "gold" && url.searchParams.get("source") === "proxy";
    const symbol = proxy ? "PAXG" : names[id][0];
    const seconds = ({ "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 } as Record<string, number>)[interval];
    const points = Array.from({ length: limit }, (_, index) => {
      const open = 999 + index;
      return {
        time: Date.parse(now) / 1000 - (limit - index) * seconds,
        open, high: open + 2, low: open - 1, close: open + 1, volume: 123,
      };
    });
    if (faults && id === "solana" && requests.filter(v => v === id).length === 1)
      return answer({ detail: "source offline" }, 503);
    return answer({
      asset_id: id, symbol: symbol + "USD", display_symbol: symbol + "/USD", interval, is_proxy: proxy,
      provider: "Kraken Spot", updated_at: now, is_stale: faults && id === "bitcoin",
      candles: faults && id === "ethereum" ? points.filter((_, i) => i % 2 === 0) : points,
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /多图对比/ }).first().click();
  const panel = page.getByRole("region", { name: "多资产对比", exact: true });
  await expect(panel.getByRole("button", { name: "刷新快照" })).toBeEnabled();
  return { panel, requests };
}

test("synchronizes all four charts, aligns returns and opens a single market", async ({ page }) => {
  const { panel, requests } = await openCompare(page);
  const sliders = panel.getByRole("slider");
  await expect(sliders).toHaveCount(4);
  await expect(panel.getByText("PAXG/USD")).toBeVisible();
  await expect(panel.getByText("黄金代币代理")).toBeVisible();
  await expect(panel.getByText("与 BTC 相关 1.00 · 71 组")).toHaveCount(3);
  await panel.getByRole("button", { name: "同起点涨跌" }).click();
  const btc = sliders.first();
  await expect(btc).toHaveAttribute("aria-valuetext", /\+7\.10%$/);
  await btc.focus();
  await btc.press("Home");
  await btc.press("ArrowRight");
  for (const slider of await sliders.all()) {
    await expect(slider).toHaveAttribute("aria-valuenow", "1");
    await expect(slider).toHaveAttribute("aria-valuetext", /\+0\.10%$/);
  }
  expect(requests.length).toBe(4);
  await panel.getByRole("button", { name: "4 小时" }).click();
  await expect(sliders.last()).toHaveAttribute("aria-valuemax", "83");
  expect(requests.length).toBe(8);
  await panel.getByRole("button", { name: "查看 ETH 单图" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".chart-panel h2")).toContainText("Ethereum");
});

test("isolates a failed market and excludes nonadjacent returns on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const { panel, requests } = await openCompare(page, true);
  await expect(panel.getByText("历史快照")).toBeVisible();
  await expect(panel.getByRole("article", { name: "ETH 对比图" })).toContainText("与 BTC 相关 —");
  await expect(panel.getByRole("slider")).toHaveCount(3);
  await panel.getByRole("button", { name: "重试 SOL" }).click();
  await expect(panel.getByRole("slider")).toHaveCount(4);
  expect(requests.filter(id => id === "solana")).toHaveLength(2);
  expect(requests).toHaveLength(5);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});
