"use client";

import { useEffect, useId, useRef, useState } from "react";
import { breadth, finite, signed, type Overview } from "@/lib/pulse";
import type { NewsResponse, RiskAssessment } from "@/lib/types";
import css from "./BriefReader.module.css";

interface Props {
  data: Overview | null;
  risk: RiskAssessment | null;
  news: NewsResponse | null;
  symbol: string;
}

const sectors: Record<string, string> = { 主流: "Majors", 公链: "Networks", 模因: "Meme" };
const factors: Record<string, string> = {
  volatility: "Annualized volatility", drawdown: "Maximum drawdown", volume: "Volume multiple",
  momentum: "Latest move", funding_rate: "Funding rate", open_interest: "5-minute open interest",
  position_crowding: "Position concentration", fear_greed: "Fear & Greed", news_sentiment: "Negative news share",
};

function timestamp(value: string) {
  return finite(Date.parse(value)) ? new Date(value).toISOString().slice(0, 19).replace("T", " ") + " UTC" : "—";
}

function digest({ data, risk, news, symbol }: Props, en: boolean) {
  const { moves, up, down, flat } = breadth(data?.assets ?? [], "change_24h");
  const groups = new Map<string, number[]>();
  for (const coin of moves) {
    if (!groups.has(coin.sector)) groups.set(coin.sector, []);
    groups.get(coin.sector)!.push(coin.change_24h!);
  }
  const rows = Array.from(groups, ([label, changes]) => ({
    name: en ? sectors[label] ?? label : label,
    mean: changes.reduce((a, b) => a + b, 0) / changes.length, count: changes.length,
  })).sort((a, b) => b.mean - a.mean);
  const strongest = moves[0], weakest = moves.at(-1);
  const summary = [
    en ? "24-hour change unavailable." : "暂无可比较的 24 小时涨跌数据。",
  ];
  if (moves.length) {
    summary[0] = en
      ? `Over 24 hours, ${up} of ${moves.length} assets rose, ${down} fell and ${flat} were flat.`
      : `近 24 小时，${moves.length} 个可比币种中，${up} 个上涨，${down} 个下跌，${flat} 个持平。`;
    if (weakest && strongest.change_24h !== weakest.change_24h) {
      const lead = strongest.symbol + " " + signed(strongest.change_24h);
      const tail = weakest.symbol + " " + signed(weakest.change_24h);
      summary.push(en ? `${lead} led the group and ${tail} ranked last.` : `表现最强的是 ${lead}，最弱的是 ${tail}。`);
    }
  }
  const hourly = breadth(data?.assets ?? [], "change_1h").moves
    .sort((a, b) => Math.abs(b.change_1h!) - Math.abs(a.change_1h!))[0];
  if (hourly && Math.abs(hourly.change_1h!) >= 2) {
    summary.push(en ? `${hourly.symbol} had the largest hourly move at ${signed(hourly.change_1h)}.`
      : `近 1 小时波动最大的是 ${hourly.symbol}，涨跌幅为 ${signed(hourly.change_1h)}。`);
  }
  const assessment = risk?.symbol === symbol && symbol !== "XAU" && finite(risk.score) ? risk : null;
  const drivers = (assessment?.metrics ?? [])
    .filter(m => finite(m.contribution) && m.contribution > 0 && finite(m.value) && /\d/.test(m.display_value))
    .sort((a,b) => b.contribution - a.contribution).slice(0, 3)
    .map(m => en
      ? `${factors[m.key] ?? m.key} · ${m.display_value.replace("多 ", "Long ").replace("空 ", "Short ")} · ${m.contribution} pts`
      : `${m.label} · ${m.display_value} · 贡献 ${m.contribution} 分`);
  const riskLine = assessment
    ? `${symbol}  ${assessment.score}/100 · ${en ? assessment.sample_days + " daily samples" : assessment.sample_days + " 个日样本"} · ${timestamp(assessment.calculated_at)}`
    : symbol === "XAU" ? (en ? "Gold is outside the crypto risk model." : "黄金不参与加密资产风险评分。")
      : en ? "No current risk assessment." : "当前没有可用的风险评分。";
  const articles = (news?.articles ?? []).filter(a => /^https?:\/\//i.test(a.url) && a.related_symbols?.includes(symbol))
    .slice(0, 3);
  const sources = data ? data.provider + " · " + timestamp(data.updated_at)
    + (data.is_stale ? (en ? " · Historical snapshot" : " · 历史快照") : "") : "";
  const headlines = articles.map(a => ({
    title: a.title, url: a.url, source: a.source + " · " + timestamp(a.published_at),
    note: !en && a.analysis_mode === "ai" && a.summary ? "AI 摘要 · " + a.summary : "",
  }));
  return { sources, summary, rows, riskLine, drivers, headlines };
}

export function BriefReader(props: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [snapshot, setSnapshot] = useState<(Props & { time: string }) | null>(null);
  const [en, setEn] = useState(false);
  const [status, setStatus] = useState<"ready" | "copied" | "manual">("ready");
  useEffect(() => {
    if (!snapshot || !ref.current) return;
    const dialog = ref.current;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [snapshot]);

  const button = <button type="button" className={css.launch} aria-haspopup="dialog"
    onClick={() => { setStatus("ready"); setSnapshot({ ...props, time: new Date().toISOString() }); }}>
    阅读完整简报 <span aria-hidden="true">↗</span>
  </button>;
  if (!snapshot) return button;
  const { sources, summary, rows, riskLine, drivers, headlines } = digest(snapshot, en);
  const title = en ? "Market briefing" : "市场简报";
  const sectorTitle = en ? "Sectors · Equal-weighted 24h returns" : "板块对比 · 24 小时等权平均涨跌幅";
  const riskTitle = en ? "Risk score and leading contributors" : "风险评分与主要贡献项";
  const newsTitle = snapshot.symbol + (en ? " · Related coverage" : " · 相关报道");
  const empty = en ? "No matching coverage in this feed." : "当前新闻里没有直接关联的报道。";
  const method = en ? "Rule-based analysis" : "规则摘要";
  const generated = "ChainScope · " + timestamp(snapshot.time);
  const text = [title, generated, method, sources, ...summary,
    ...(rows.length ? [sectorTitle, ...rows.map(r => `${r.name} (${r.count})  ${signed(r.mean)}`)] : []),
    riskTitle, riskLine, ...drivers, newsTitle,
    ...(headlines.length ? headlines.flatMap(h => [h.title, h.note, h.source, h.url]) : [empty]),
  ].filter(Boolean).join("\n");
  async function copy() {
    try { await navigator.clipboard.writeText(text); setStatus("copied"); }
    catch { setStatus("manual"); }
  }
  return <>{button}
    <dialog className={css.reader} ref={ref} aria-labelledby={heading} lang={en ? "en" : "zh-CN"}
      onClose={() => setSnapshot(null)} onClick={e => { if (e.target === ref.current) setSnapshot(null); }}>
      <div className={css.toolbar}>
        <strong id={heading}>{title}</strong>
        <button type="button" aria-pressed={!en} onClick={() => { setEn(false); setStatus("ready"); }}>中文</button>
        <button type="button" aria-pressed={en} onClick={() => { setEn(true); setStatus("ready"); }}>English</button>
        <button type="button" aria-label={en ? "Close briefing" : "关闭简报"} onClick={() => setSnapshot(null)}>×</button>
      </div>
      <article className={css.body}>
        <small>{generated} · {method}</small>
        <p className={css.lead}>{summary.join(en ? " " : "")}</p>
        {sources && <small className={snapshot.data?.is_stale ? css.negative : undefined}>{sources}</small>}
        {rows.length > 0 && <section>
          <h3>{sectorTitle}</h3>
          {rows.map(row => {
            const width = Math.abs(row.mean) / Math.max(...rows.map(r => Math.abs(r.mean)), 0.01) * 50;
            return <div className={css.row} key={row.name}>
              <span>{row.name} <small>({row.count})</small></span>
              <div aria-hidden="true"><i style={{ width: width + "%", left: (row.mean < 0 ? 50 - width : 50) + "%",
                background: row.mean < 0 ? "var(--danger)" : "var(--accent)" }} /></div>
              <b className={row.mean < 0 ? css.negative : row.mean > 0 ? css.positive : undefined}>{signed(row.mean)}</b>
            </div>;
          })}
        </section>}
        <section><h3>{riskTitle}</h3><small>{riskLine}</small>
          {drivers.map(driver => <p key={driver}>{driver}</p>)}
        </section>
        <section><h3>{newsTitle}</h3>
          {!headlines.length && <small>{empty}</small>}
          {headlines.map(h => <div key={h.url} className={css.story}>
            <a href={h.url} target="_blank" rel="noreferrer">{h.title} ↗</a>
            {h.note && <p>{h.note}</p>}
            <small>{h.source}</small>
          </div>)}
        </section>
      </article>
      <div className={css.footer}>
        <button type="button" onClick={copy} aria-live="polite">
          {status === "copied" ? (en ? "Copied" : "简报已复制") : (en ? "Copy briefing" : "复制简报")}
        </button>
        {status === "manual" && <textarea aria-label={en ? "Copy manually" : "手动复制简报"} value={text}
          readOnly autoFocus onFocus={e => e.currentTarget.select()} onClick={e => e.currentTarget.select()} />}
      </div>
    </dialog>
  </>;
}
