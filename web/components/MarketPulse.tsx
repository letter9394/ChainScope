"use client";

import { useEffect, useState } from "react";
import type { MarketCoin, NewsResponse, RiskAssessment } from "@/lib/types";
import { breadth, finite, periods, scan, signed, stamp } from "@/lib/pulse";
import { formatQuote } from "./MarketCard";
import type { Overview, Period } from "@/lib/pulse";
import type { useOverview } from "@/hooks/useOverview";
import { BriefReader } from "./BriefReader";

type Feed = ReturnType<typeof useOverview>;
type OpenChart = (id: string) => void;
const core = new Set(["bitcoin", "ethereum", "solana"]);
const sourceLink: Record<string, string> = {
  CoinLore: "https://www.coinlore.com/", CoinGecko: "https://www.coingecko.com/",
};
function Source({ data }: { data: Overview }) {
  return <span className="pulse-source">{data.is_stale && <b>历史快照 · </b>}
    <a href={sourceLink[data.provider]} target="_blank" rel="noreferrer">{data.provider}</a>
    {" · "}<time dateTime={data.updated_at}>{new Date(data.updated_at).toLocaleDateString("zh-CN", { month:"2-digit", day:"2-digit" })} {stamp(data.updated_at)}</time>
  </span>;
}

export function MarketBrief({ feed, risk, news, symbol }: {
  feed: Feed; risk: RiskAssessment | null; news: NewsResponse | null; symbol: string;
}) {
  const [open, setOpen] = useState(false);
  const { data } = feed;
  const { up, down, flat, moves } = breadth(data?.assets ?? [], "change_24h");
  const leader = moves[0];
  const laggard = moves.at(-1);
  const score = risk?.market_context?.fear_greed_value;
  const driver = risk?.metrics.slice().sort((a,b) => b.contribution - a.contribution)[0];
  const topStory = news?.articles.find(a => a.related_symbols?.includes(symbol) && a.analysis_mode === "ai")
    ?? news?.articles.find(a => a.related_symbols?.includes(symbol)) ?? news?.articles[0];
  const ai = topStory?.analysis_mode === "ai";
  const negative = news?.articles.filter(a => a.sentiment === "negative").length ?? 0;
  const count = moves.length;
  return (
    <section className="brief" aria-label="今日市场简报" id="brief">
      <button type="button" className="brief-toggle" aria-expanded={open} aria-controls="brief-detail" onClick={() => setOpen(v => !v)}>
        <span className="brief-name">
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 12h4l3-8 4 16 3-8h4"/><path d="M16 5h4m-2-2v4"/>
          </svg>市场简报
        </span>
        <span className="brief-copy">
          {count ? <>
            {data?.is_stale ? "历史快照 · " : ""}近 24 小时，{count} 项加密资产中
            <b className="rising"> {up} 涨</b> · <b className="falling">{down} 跌</b>{flat > 0 && " · " + flat + " 平"}
            <span className="brief-leaders">。{up > 0 && <>{leader.symbol} 领涨 <b className="rising">{signed(leader.change_24h)}</b></>}
              {up > 0 && down > 0 && "，"}{down > 0 && <>{laggard!.symbol} 领跌 <b className="falling">{signed(laggard!.change_24h)}</b></>}</span>
          </> : feed.loading ? "正在汇总市场数据…" : risk ? symbol + " 当前风险分 " + risk.score + " / 100" : "市场广度暂不可用"}
        </span>
        {finite(score) && <span className="mood">恐慌贪婪 <strong>{score}</strong>
          <span className="mood-scale"><i style={{ left: score + "%" }}/></span>
        </span>}
        <span className="brief-more">{open ? "收起" : "展开"}<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m3 6 5 5 5-5"/></svg></span>
      </button>
      <div className="brief-detail" id="brief-detail" hidden={!open}>
        {open && <>
        <div><h3>涨跌分布</h3>
          {count ? <>
            <div className="breadth-strip"><i style={{width: 100*up/count+"%"}}/><i style={{width:100*flat/count+"%"}}/><i style={{width:100*down/count+"%"}}/></div>
            <p>{up} 个上涨，{down} 个下跌，{flat} 个持平。统计仅包含有 24 小时涨跌数据的样本。</p>
            {data && <Source data={data}/>} <a href="#heatmap">看热力图 ↘</a>
          </> : <a href="#heatmap">查看市场数据状态 ↘</a>}
        </div>
        <div><h3>{symbol} 风险观察</h3>
          <p>{risk ? risk.summary : symbol === "XAU" ? "黄金不参与加密资产评分，可在多图对比中查看走势。" : "尚无可用的风险评分。"}</p>
          {risk && <small>{driver && driver.contribution > 0 && "首要因素为" + driver.label + "（" + driver.contribution + " 分） · "}{stamp(risk.calculated_at)} 计算</small>}
        </div>
        <div><h3>{ai ? "AI 新闻摘要" : "新闻焦点"}{topStory && <small>{topStory.source}</small>}</h3>
          {topStory ? <>
            <a className="brief-story" href={topStory.url} target="_blank" rel="noreferrer">{ai ? topStory.summary : topStory.title} ↗</a>
            <p>{news!.articles.length} 条报道中，{negative} 条被标为偏消极。<a href="#news">查看新闻 ↘</a></p>
          </> : <a href="#news">查看新闻加载状态 ↘</a>}
        </div>
        <BriefReader data={data} risk={risk} news={news} symbol={symbol}/>
        </>}
      </div>
    </section>
  );
}

const pinKey = "chainscope:public-pins:v1";
const universe = [
  ["bitcoin", "BTC", "Bitcoin"], ["ethereum", "ETH", "Ethereum"],
  ["solana", "SOL", "Solana"], ["gold", "XAU", "现货黄金"],
];

export function MarketMap({ feed, onOpen, markets }: { feed: Feed; onOpen: OpenChart; markets: MarketCoin[] }) {
  const { data, loading, failed, refresh } = feed;
  const [period, setPeriod] = useState<Period>("change_24h");
  const [pins, setPins] = useState<string[]>([]);
  const [storageFailed, setStorageFailed] = useState(false);
  useEffect(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(pinKey) || "[]");
      if (Array.isArray(stored)) setPins(universe.map(([id]) => id).filter(id => stored.includes(id)));
    } catch { setStorageFailed(true); }
  }, []);
  function toggle(id: string) {
    const next = pins.includes(id) ? pins.filter(p => p !== id) : [...pins, id];
    setPins(next);
    try { localStorage.setItem(pinKey, JSON.stringify(next)); } catch { setStorageFailed(true); }
  }
  const scale = period === "change_1h" ? 2 : period === "change_24h" ? 6 : 14;
  const order = [...universe].sort(([a],[b]) => Number(pins.includes(b)) - Number(pins.includes(a)));
  return <section className="market-map panel" id="heatmap" aria-label="市场热力图">
    <div className="pulse-heading">
      <div><h2>市场热力图</h2>{data && <Source data={data}/>}</div>
      <div className="map-filters">
        <div className="pulse-tabs" aria-label="涨跌周期">
          {(Object.keys(periods) as Period[]).map(p => <button type="button" key={p}
            onClick={() => setPeriod(p)} aria-pressed={p===period}>{periods[p]}</button>)}
        </div>
        <button type="button" disabled={loading} onClick={refresh} className="map-refresh"
          aria-label={failed ? "重试热力图" : "刷新热力图"}>{loading ? "更新中" : failed ? "重试" : "刷新"}</button>
      </div>
    </div>
    {failed && <p role="status" className="feed-warning">{data ? "热力图更新失败，涨跌幅为历史快照。" : "涨跌数据暂不可用，仍可查看各资产 K 线。"}</p>}
    <div className="four-grid">
      {order.map(([id, symbol, name]) => {
        const asset = data?.assets.find(a => a.id === id);
        const quote = markets.find(q => q.id === id);
        const change = asset?.[period];
        const pinned = pins.includes(id);
        const color = !finite(change) || change === 0 ? "var(--muted)" : change > 0 ? "var(--accent)" : "var(--danger)";
        const intensity = finite(change) ? 7 + 22 * Math.min(Math.abs(change)/scale, 1) : 0;
        return <article key={id} className="four-asset" style={{backgroundColor:"color-mix(in srgb,"+color+" "+intensity+"%,var(--surface))"}}>
          <button className="heat-cell" type="button" aria-label={"查看 " + symbol + " K 线"} onClick={()=>onOpen(id)}>
            <span><b>{symbol}</b> {name}</span>
            <strong>{quote ? formatQuote(quote.current_price,quote.quote_currency) : asset ? formatQuote(asset.current_price) : "—"}</strong>
            <small>{quote ? [quote.is_stale && "历史", quote.quote_source, id==="gold" ? "USD / 金衡盎司" : quote.quote_currency, stamp(quote.last_updated)].filter(Boolean).join(" · ")
              : asset ? data?.provider + " · USD" : "报价暂缺"}</small>
            <span className="four-change" style={{color}}>{id==="gold" ? "现货参考价" : finite(change) ? signed(change) : loading ? "加载中" : "暂无数据"}<i>↗</i></span>
          </button>
          <button type="button" className="four-pin" aria-pressed={pinned} aria-label={"本机关注 " + symbol}
            onClick={()=>toggle(id)}>{pinned ? "★" : "☆"}</button>
        </article>;
      })}
    </div>
    <p className="radar-context">星标置顶，点选资产查看 K 线。颜色表示加密资产的美元涨跌幅，黄金仅展示现货参考价。</p>
    {storageFailed && <small>当前仅保留本次访问的关注</small>}
  </section>;
}

export function Radar({ feed, risk, onOpen }: { feed: Feed; risk: RiskAssessment | null; onOpen: OpenChart }) {
  const [limit,setLimit] = useState(4);
  const [kind,setKind] = useState("全部");
  const [expanded,setExpanded] = useState(false);
  const signals = scan(feed.data,risk,limit).filter(s => kind === "全部" || s.kind === kind);
  const incomplete = !feed.data || feed.data.is_stale;
  return <section className="radar panel" id="radar" aria-label="异动雷达">
    <div className="pulse-heading">
      <div><h2>异动雷达</h2><span className="pulse-source">按超出阈值的倍数排序 · {signals.length} 条</span></div>
      <div className="map-filters">
        <div className="pulse-tabs">{["全部","价格","成交量","杠杆"].map(k=>
          <button type="button" key={k} aria-pressed={kind === k} onClick={()=>{setKind(k);setExpanded(false);}}>{k}</button>)}</div>
        <select value={limit} aria-label="价格异动阈值" onChange={e=>setLimit(Number(e.target.value))}>
          {[2,4,8].map(n=><option key={n} value={n}>24h ±{n}% · 1h ±{n/2}%</option>)}
        </select>
      </div>
    </div>
    <p className="radar-context">{incomplete ? "价格扫描等待最新快照" : "价格扫描覆盖 " + feed.data!.assets.filter(a=>core.has(a.id)).map(a=>a.symbol).join("、")}。
      {risk ? "成交量和杠杆仅检查 " + risk.symbol + " 的可用指标。" : "当前没有可用的成交量或杠杆评分。"}阈值仅用于本页筛选。</p>
    {signals.length ? <div className="signals">
      {(expanded ? signals : signals.slice(0,5)).map(s => <div className="signal-row" key={s.id + s.label}>
        <time>{stamp(s.stamp)}</time><strong>{s.symbol}</strong><span>{s.label}</span>
        <b className={s.kind === "价格" ? (s.value.startsWith("-") ? "falling" : "rising") : ""}>{s.value}</b>
        <small>{s.detail}</small>
        {core.has(s.id) ? <button type="button" onClick={()=>onOpen(s.id)} aria-label={"查看 " + s.symbol + " 异动图表"}>K 线 ↗</button> : <span/>}
      </div>)}
      {signals.length>5 && <button type="button" className="all-signals" onClick={()=>setExpanded(!expanded)}>{expanded ? "收起" : "查看全部 " + signals.length + " 条"}</button>}
    </div> : <p className="pulse-empty">当前可用数据中没有符合筛选条件的信号。</p>}
  </section>;
}
