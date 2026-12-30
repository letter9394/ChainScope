"use client";

import { useEffect, useState } from "react";
import type { NewsResponse, RiskAssessment } from "@/lib/types";
import { breadth, dollars, finite, periods, scan, signed, stamp, turnover } from "@/lib/pulse";
import type { Asset, Overview, Period } from "@/lib/pulse";
import type { useOverview } from "@/hooks/useOverview";
import { BriefReader } from "./BriefReader";

type Feed = ReturnType<typeof useOverview>;
type OpenChart = (id: string) => void;
const core = new Set(["bitcoin", "ethereum", "solana"]);
const sourceLink: Record<string, string> = {
  CoinLore: "https://www.coinlore.com/", CoinGecko: "https://www.coingecko.com/",
};
const shade = (value: number | null) => !finite(value) || value === 0 ? "flat" : value > 0 ? "rising" : "falling";
const signature = (asset: Asset) => asset.name + " " + asset.symbol;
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
            {data?.is_stale ? "历史快照 · " : ""}近 24 小时，{count} 个币种中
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

function Ranked({ data, period, onSelect }: { data: Asset[]; period: Period; onSelect: (id: string) => void }) {
  const [rising, setRising] = useState(true);
  const ordered = breadth(data, period).moves;
  const rows = (rising ? ordered.filter(a => a[period]! > 0) : ordered.reverse().filter(a => a[period]! < 0)).slice(0, 6);
  return <div className="ranked">
    <div className="pulse-tabs">
      <button type="button" aria-pressed={rising} onClick={() => setRising(true)}>涨幅榜</button>
      <button type="button" aria-pressed={!rising} onClick={() => setRising(false)}>跌幅榜</button>
    </div>
    {!rows.length && <p>本组暂无{rising ? "上涨" : "下跌"}记录</p>}
    {rows.map((a, i) => <button key={a.id} type="button" className="ranking" onClick={() => onSelect(a.id)}>
      <span>{String(i+1).padStart(2,"0")}</span><b>{a.symbol}</b><span>{dollars(a.current_price)}</span>
      <strong className={shade(a[period])}>{signed(a[period])}</strong>
    </button>)}
  </div>;
}

const pinKey = "chainscope:public-pins:v1";
type SizeBy = "equal" | "market_cap" | "total_volume";
export function MarketMap({ feed, onOpen }: { feed: Feed; onOpen: OpenChart }) {
  const {data, loading, failed, refresh} = feed;
  const [period, setPeriod] = useState<Period>("change_24h");
  const [size, setSize] = useState<SizeBy>("market_cap");
  const [sector, setSector] = useState("");
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState("");
  const [pins, setPins] = useState<string[]>([]);
  const [storageFailed, setStorageFailed] = useState(false);
  useEffect(() => {
    try {
      const ids: unknown = JSON.parse(localStorage.getItem(pinKey) || "[]");
      if (Array.isArray(ids)) setPins(ids.filter(v => typeof v === "string"));
    } catch { setStorageFailed(true); }
  }, []);
  function toggle(id: string) {
    const next = pins.includes(id) ? pins.filter(p => p !== id) : [...pins, id];
    setPins(next);
    try { localStorage.setItem(pinKey, JSON.stringify(next)); } catch { setStorageFailed(true); }
  }
  const all = data?.assets ?? [];
  const sectors = Array.from(new Set(all.map(a => a.sector)));
  const visible = all.filter(a =>
    (!sector || (sector === "pins" ? pins.includes(a.id) : a.sector === sector)) &&
    signature(a).toLowerCase().includes(query.trim().toLowerCase()));
  const field = size !== "equal" && size;
  if (field) visible.sort((a,b) => (b[field] ?? -1) - (a[field] ?? -1));
  const selected = visible.find(a => a.id === selection) ?? visible[0];
  const scale = period === "change_1h" ? 2 : period === "change_24h" ? 6 : 14;
  return (
    <section className="market-map panel" id="heatmap" aria-label="市场热力图">
      <div className="pulse-heading">
        <div><h2>市场热力图</h2>{data && <Source data={data}/>}</div>
        <div className="map-filters">
          <div className="pulse-tabs" aria-label="涨跌周期">
            {(Object.keys(periods) as Period[]).map(p => <button type="button" key={p} onClick={() => setPeriod(p)} aria-pressed={p===period}>{periods[p]}</button>)}
          </div>
          <select aria-label="热力图面积" value={size} onChange={e => setSize(e.target.value as SizeBy)}>
            <option value="market_cap">市值排名</option><option value="total_volume">成交额排名</option><option value="equal">等面积</option>
          </select>
          <button type="button" onClick={refresh} disabled={loading} className="map-refresh" aria-label="刷新热力图">
            <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <path d="M16 7a7 7 0 1 0 .5 5M16 2v5h-5"/>
            </svg>
          </button>
        </div>
      </div>
      {failed && <div className="feed-warning" role="status"><span>{data ? "热力图更新失败，当前为历史快照。" : "热力图暂时无法加载，核心行情仍可独立使用。"}</span>
        <button type="button" disabled={loading} onClick={refresh}>重试热力图</button></div>}
      {!data && !failed && <p className="pulse-empty">正在加载各板块行情…</p>}
      {data && <>
        <div className="sector-line">
          <div>{["",...sectors,"pins"].map(s => <button key={s} type="button" aria-pressed={sector === s} onClick={() => setSector(s)}>
            {s === "pins" ? "★ 本机关注 " + pins.length : s || "全部 " + all.length}
          </button>)}</div>
          <input type="search" aria-label="搜索热力图币种" placeholder="搜索名称或代码" value={query} onChange={e=>setQuery(e.target.value)}/>
        </div>
        {visible.length ? <div className="heat-layout">
          <div>
            <div className="heat-grid" data-count={Math.min(visible.length,6)}>
              {visible.map((a,i) => {
                const v = a[period];
                const weighted = field && finite(a[field]) && visible.length >= 8;
                const span = weighted ? (i === 0 ? "large" : i < 4 ? "medium" : "") : "";
                const lightness = finite(v) ? 17 + Math.min(Math.abs(v) / scale, 1) * 18 : 16;
                return <button type="button" key={a.id} className={"heat-cell " + span}
                  style={{ backgroundColor: !finite(v) || v === 0 ? "#27383b" : "hsl(" + (v > 0 ? "161 68% " : "349 60% ") + lightness + "%)" }}
                  aria-pressed={a.id === selected.id} onClick={() => setSelection(a.id)}
                  title={signature(a) + " · " + dollars(a.current_price) + " · " + periods[period] + " " + signed(v)}>
                  <b>{a.symbol}</b><span>{signed(v)}</span>{pins.includes(a.id) && <i>★</i>}
                </button>;
              })}
            </div>
            <div className="heat-caption"><span>{field ? "面积按" + (field === "total_volume" ? "24h 成交额" : "市值") + "排名分档" : "各币种等面积"} · 颜色越深，涨跌幅越小</span>
              <span>≤ −{scale}% <i/> ≥ +{scale}%</span></div>
          </div>
          <aside className="asset-inspect">
            <div className="inspect-head">
              <strong>{selected.symbol}</strong><span>{selected.name}</span>
              <button type="button" aria-pressed={pins.includes(selected.id)} aria-label={"本机关注 " + selected.symbol}
                onClick={() => toggle(selected.id)}>{pins.includes(selected.id) ? "★" : "☆"}</button>
            </div>
            {storageFailed && <small>当前仅保留本次访问的关注</small>}
            <div className="inspect-price">{dollars(selected.current_price)} <span className={shade(selected[period])}>{signed(selected[period])}</span></div>
            <dl>{(Object.keys(periods) as Period[]).map(p => <div key={p}><dt>{periods[p]}</dt><dd className={shade(selected[p])}>{signed(selected[p])}</dd></div>)}</dl>
            <div className="market-totals"><span>市值 <b>{turnover(selected.market_cap)}</b></span><span>24h 成交 <b>{turnover(selected.total_volume)}</b></span></div>
            {core.has(selected.id) && <button type="button" className="open-asset" onClick={()=>onOpen(selected.id)}>查看 {selected.symbol} K 线 ↗</button>}
            <Ranked data={visible} period={period} onSelect={setSelection}/>
          </aside>
        </div> : <div className="pulse-empty">
          {sector === "pins" && !pins.length ? "点选热力图中的币种，再点击星标即可在这台设备关注。" : "没有匹配的币种。"}
          <button type="button" onClick={() => {setQuery(""); setSector("");}}>显示全部</button>
        </div>}
      </>}
    </section>
  );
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
    <p className="radar-context">{incomplete ? "价格扫描等待最新快照" : "价格扫描覆盖热力图中 " + feed.data!.assets.length + " 个币种"}。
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
