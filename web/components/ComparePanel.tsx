"use client";

import { useEffect, useMemo, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { getCandles } from "@/lib/api";
import type { CandlePoint, CandleSeries } from "@/lib/types";
import styles from "./ComparePanel.module.css";

const assets = [
  { id: "bitcoin", symbol: "BTC", accent: "#f7b654" },
  { id: "ethereum", symbol: "ETH", accent: "#94adff" },
  { id: "solana", symbol: "SOL", accent: "#6ce8bc" },
  { id: "gold", symbol: "XAU", accent: "#ffdb8b" },
] as const;
const periods = [
  { id: "15m", label: "15 分", seconds: 900, count: 96 },
  { id: "1h", label: "1 小时", seconds: 3600, count: 72 },
  { id: "4h", label: "4 小时", seconds: 14400, count: 84 },
  { id: "1d", label: "日线", seconds: 86400, count: 60 },
] as const;
type Asset = typeof assets[number];
type Period = typeof periods[number];
type Feed = { data?: CandleSeries; status: "pending" | "ready" | "failed" };
type Feeds = Partial<Record<Asset["id"], Feed>>;
type Bars = Map<number, CandlePoint>;
const price = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const stamp = new Intl.DateTimeFormat("zh-CN", {
  hourCycle: "h23", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function timeLabel(time: number) {
  return stamp.format(time * 1000);
}

function percent(value: number) {
  return (value > 0 ? "+" : "") + value.toFixed(2) + "%";
}

function validSeries(data: CandleSeries, asset: Asset, period: Period) {
  return data.asset_id === asset.id && data.interval === period.id
    && data.is_proxy === (asset.id === "gold") && data.provider
    && (asset.id === "gold" ? /^PAXG\/USDT?$/ : new RegExp("^" + asset.symbol + "/USDT?$")).test(data.display_symbol)
    && Number.isFinite(Date.parse(data.updated_at))
    && Array.isArray(data.candles) && data.candles.length >= 2
    && data.candles.every((bar, i, bars) =>
      Number.isSafeInteger(bar.time) && bar.time > 0 && bar.time <= Date.now() / 1000 + 60
      && (i === 0 || bar.time > bars[i - 1].time)
      && [bar.open, bar.high, bar.low, bar.close].every(v => Number.isFinite(v) && v > 0)
      && bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close));
}

// Only compare adjacent, closed returns with the exact same start and end time.
function correlation(reference: Bars, series: Bars, step: number) {
  const pairs: [number, number][] = [];
  for (const [t, current] of series) {
    if ((t + step) * 1000 > Date.now()) continue;
    const base = reference.get(t);
    const prev = series.get(t - step);
    const prevBase = reference.get(t - step);
    if (base && prev && prevBase) {
      pairs.push([base.close / prevBase.close - 1, current.close / prev.close - 1]);
    }
  }
  if (pairs.length < 20) return null;
  const meanX = pairs.reduce((sum, [x]) => sum + x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, [, y]) => sum + y, 0) / pairs.length;
  let xx = 0, xy = 0, yy = 0;
  for (const [x, y] of pairs) {
    xx += (x - meanX) ** 2;
    yy += (y - meanY) ** 2;
    xy += (x - meanX) * (y - meanY);
  }
  const norm = Math.sqrt(xx * yy);
  return norm > 0 ? { value: xy / norm, count: pairs.length } : null;
}

function alignedCharts(feeds: Feeds, period: Period) {
  const latest = Math.max(...assets.map(a => feeds[a.id]?.data?.candles.at(-1)?.time ?? 0));
  const first = latest - (period.count - 1) * period.seconds;
  const charts = assets.map(asset => {
    const feed = feeds[asset.id];
    const bars: Bars = new Map();
    for (const bar of feed?.data?.candles ?? []) {
      if (bar.time >= first && (latest - bar.time) % period.seconds === 0) bars.set(bar.time, bar);
    }
    return { asset, feed, bars };
  });
  const available = charts.filter(({ bars }) => bars.size >= 2);
  const ticks = Array.from({ length: period.count }, (_, i) => first + i * period.seconds);
  const shared = available.length < 2 ? [] : ticks.filter(t => available.every(c => c.bars.has(t)));
  const start = shared.length > 1 ? shared[0] : undefined;
  const end = shared.length > 1 ? shared.at(-1) : undefined;
  let range = 0.01;
  const rows = charts.map(chart => {
    const anchor = start && chart.bars.get(start)?.close;
    const changes = new Map<number, number>();
    if (start && end && anchor) {
      for (const [t, bar] of chart.bars) {
        if (t < start || t > end) continue;
        const change = (bar.close / anchor - 1) * 100;
        range = Math.max(range, Math.abs(change));
        changes.set(t, change);
      }
    }
    const corr = chart.asset.id === "bitcoin" ? null : correlation(charts[0].bars, chart.bars, period.seconds);
    return { ...chart, changes, corr };
  });
  return { rows, ticks, start, end, range };
}

type Row = ReturnType<typeof alignedCharts>["rows"][number];

function Plot({ row, ticks, cursor, setCursor, range, relative }: {
  row: Row; ticks: number[]; cursor: number | null; setCursor: (time: number | null) => void;
  range: number; relative: boolean;
}) {
  const width = 500, height = 160;
  const candles = Array.from(row.bars.values());
  const high = relative ? range : Math.max(...candles.map(b => b.high));
  const low = relative ? -range : Math.min(...candles.map(b => b.low));
  const span = high - low || 1;
  const y = (value: number) => high === low ? height / 2 : 7 + (high - value) / span * (height - 14);
  const cell = width / ticks.length;
  const x = (i: number) => (i + 0.5) * cell;
  const active = cursor === null ? -1 : ticks.indexOf(cursor);
  const time = ticks[active];
  const focus = relative ? row.changes.get(time) : row.bars.get(time)?.close;
  const label = relative ? percent : price.format;
  let line = "", up = "", down = "";
  ticks.forEach((t, i) => {
    const bar = row.bars.get(t);
    if (!bar) return;
    const cx = x(i);
    if (relative) {
      const change = row.changes.get(t);
      if (change !== undefined) {
        line += (row.changes.has(ticks[i - 1]) ? "L" : "M") + cx + " " + y(change);
      }
    } else {
      const top = y(Math.max(bar.open, bar.close));
      const size = Math.max(1, Math.abs(y(bar.close) - y(bar.open)));
      const shape = `M${cx} ${y(bar.high)}V${y(bar.low)}M${cx - cell * .28} ${top}h${cell * .56}v${size}h-${cell * .56}Z`;
      if (bar.close >= bar.open) up += shape;
      else down += shape;
    }
  });
  const select = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const index = Math.floor((event.clientX - rect.left) / rect.width * ticks.length);
    setCursor(ticks[Math.max(0, Math.min(ticks.length - 1, index))]);
  };
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") return setCursor(null);
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = active < 0 ? ticks.length - 1 : active;
    const next = event.key === "Home" ? 0 : event.key === "End" ? ticks.length - 1
      : index + (event.key === "ArrowLeft" ? -1 : 1);
    setCursor(ticks[Math.max(0, Math.min(ticks.length - 1, next))]);
  };
  const sliderIndex = active < 0 ? ticks.length - 1 : active;
  const value = relative ? row.changes.get(ticks[sliderIndex]) : row.bars.get(ticks[sliderIndex])?.close;
  return (
    <div className={styles.plot}>
      <div className={styles.surface} role="slider" tabIndex={0}
        aria-label={row.asset.symbol + " 联动时间"} aria-valuemin={0} aria-valuemax={ticks.length - 1}
        aria-valuenow={sliderIndex}
        aria-valuetext={timeLabel(ticks[sliderIndex]) + " " + (value === undefined ? "暂无数据" : label(value))}
        onKeyDown={navigate} onBlur={() => setCursor(null)} onPointerDown={select}
        onPointerMove={e => { if (e.pointerType === "mouse" || e.buttons) select(e); }}
        onPointerLeave={e => { if (e.pointerType === "mouse") setCursor(null); }}>
        <svg viewBox="0 0 500 160" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 7H500M0 80H500M0 153H500M125 0V160M250 0V160M375 0V160" stroke="var(--line)" />
          {relative ? <path d={line} stroke={row.asset.accent} fill="none" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" /> : (
            <>
              <path d={up} fill="var(--accent)" stroke="var(--accent)" strokeWidth={0.8} />
              <path d={down} fill="var(--danger)" stroke="var(--danger)" strokeWidth={0.8} />
            </>
          )}
          {active >= 0 && <path d={`M${x(active)} 0V160`} stroke="var(--text)" strokeDasharray="4 3" />}
        </svg>
        {focus !== undefined && <i style={{ left: x(active) / width * 100 + "%", top: y(focus) / height * 100 + "%" }} />}
      </div>
      <div className={styles.axis} aria-hidden="true">
        <span>{label(high)}</span><span>{label((high + low) / 2)}</span><span>{label(low)}</span>
      </div>
      <div className={styles.dates}>
        <span>{timeLabel(ticks[0])}</span><span>{timeLabel(ticks[ticks.length - 1])}</span>
      </div>
    </div>
  );
}

export function ComparePanel({ onSelect }: { onSelect: (id: string) => void }) {
  const [request, setRequest] = useState<{ period: Period; target?: string }>({ period: periods[1] });
  const { period, target } = request;
  const [feeds, setFeeds] = useState<Feeds>({});
  const [relative, setRelative] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const busy = assets.some(a => !feeds[a.id] || feeds[a.id]?.status === "pending");
  const { rows, ticks, start, end, range } = useMemo(() => alignedCharts(feeds, period), [feeds, period]);
  const load = (next: Period, id?: string) => {
    setCursor(null);
    setFeeds(previous => id ? { ...previous, [id]: { status: "pending" } } : {});
    setRequest({ period: next, target: id });
  };

  useEffect(() => {
    const queue = assets.filter(a => !target || target === a.id);
    const active = new Set<AbortController>();
    let stopped = false;
    async function worker() {
      while (!stopped && queue.length) {
        const asset = queue.shift()!;
        const controller = new AbortController();
        active.add(controller);
        const timer = window.setTimeout(() => controller.abort(), 18_000);
        try {
          const data = await getCandles(asset.id, period.id, period.count, controller.signal,
            asset.id === "gold" ? "proxy" : undefined);
          if (!validSeries(data, asset, period)) throw new Error("Invalid chart data");
          if (!stopped) setFeeds(prev => ({ ...prev, [asset.id]: { status: "ready", data } }));
        } catch {
          if (!stopped) setFeeds(prev => ({ ...prev, [asset.id]: { status: "failed" } }));
        } finally {
          window.clearTimeout(timer);
          active.delete(controller);
        }
      }
    }
    // No extra streams or recurring polling. Two requests at a time per snapshot.
    void worker();
    void worker();
    return () => {
      stopped = true;
      active.forEach(controller => controller.abort());
    };
  }, [request, period, target]);

  return (
    <section className={styles.compare} aria-label="多资产对比">
      <div className={styles.toolbar}>
        <h2>多资产对比</h2>
        <div className={styles.modes} role="group" aria-label="图表类型">
          <button type="button" aria-pressed={!relative} onClick={() => setRelative(false)}>K 线</button>
          <button type="button" aria-pressed={relative} onClick={() => setRelative(true)}>同起点涨跌</button>
        </div>
        <div className={styles.periods} role="group" aria-label="对比周期">
          {periods.map(p => <button key={p.id} type="button" aria-pressed={period.id === p.id}
            onClick={() => { if (period.id !== p.id) load(p); }}>{p.label}</button>)}
        </div>
        <button type="button" disabled={busy} className={styles.refresh} onClick={() => load(period)}>
          {busy ? "加载中…" : "刷新快照"}
        </button>
      </div>
      <div className={styles.caption}>
        <span>{start && end ? `共同区间 ${timeLabel(start)} 至 ${timeLabel(end)} · 以首根收盘价为基准`
          : busy ? "正在对齐各市场的时间…" : "没有足够的共同时间点，暂不计算区间涨跌"}</span>
        <span>本地时间 · 移动、轻触或按左右键联动查看</span>
      </div>
      <div className={styles.grid}>
        {rows.map(row => {
          const { asset, feed, bars, changes, corr } = row;
          const data = feed?.data;
          const focusTime = cursor ?? end ?? ticks.at(-1)!;
          const point = bars.get(focusTime);
          const change = changes.get(focusTime);
          const loading = !feed || feed.status === "pending";
          return (
            <article className={styles.card} key={asset.id} aria-label={asset.symbol + " 对比图"}>
              <header>
                <strong><i style={{ background: asset.accent }} />{data?.display_symbol ?? asset.symbol}</strong>
                {asset.id === "gold" && <b>黄金代币代理</b>}
                {data?.is_stale && <b>历史快照</b>}
                <button type="button" onClick={() => onSelect(asset.id)} aria-label={`查看 ${asset.symbol} 单图`}>单图 ↗</button>
              </header>
              {data && bars.size >= 2 ? (
                <>
                  <div className={styles.summary}>
                    <strong>{point ? price.format(point.close) : "—"}</strong>
                    {change !== undefined && <b style={{ color: change >= 0 ? "var(--accent)" : "var(--danger)" }}>{percent(change)}</b>}
                    <span>{timeLabel(focusTime)} {point ? "收" : "无数据"}</span>
                  </div>
                  {relative && changes.size < 2 ? <div className={styles.empty}>共同时间点不足</div>
                    : <Plot row={row} ticks={ticks} range={range} relative={relative} cursor={cursor} setCursor={setCursor} />}
                  <footer>
                    <span>{data.provider} · {timeLabel(Date.parse(data.updated_at) / 1000)} 更新</span>
                    <span>{asset.id === "bitcoin" ? "相关性基准" : "与 BTC 相关 " + (corr ? `${corr.value.toFixed(2)} · ${corr.count} 组` : "—")}</span>
                  </footer>
                </>
              ) : (
                <div className={styles.empty} role="status">
                  {loading ? "正在获取 K 线…" : data ? "当前区间无可对齐的行情" : "行情暂不可用"}
                  {!loading && <button type="button" disabled={busy} onClick={() => load(period, asset.id)}>
                    重试 {asset.symbol}
                  </button>}
                </div>
              )}
            </article>
          );
        })}
      </div>
      <p>黄金使用 PAXG 代币代理，现货 XAU/USD 请打开黄金单图。末根 K 线可能尚未收盘。相关性按与 BTC 同步的已收盘单期涨跌幅计算，少于 20 组或无波动时显示「—」。</p>
    </section>
  );
}
