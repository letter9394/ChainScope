"use client";
import { useEffect, useState } from "react";
import type { LiveMarketStatus } from "@/hooks/useLiveCryptoPrices";

const links = [
  ["top", "行情", "M3 18h18M6 15V9m6 6V4m6 11V7"],
  ["heatmap", "热力图", "M3 4h9v16H3zM15 4h6v7h-6zM15 14h6v6h-6z"],
  ["radar", "异动雷达", "M20 9a8.5 8.5 0 1 1-6-5M16 12a4 4 0 1 1-4-4M12 12l8-8"],
  ["news", "新闻", "M4 4h13v15a2 2 0 0 0 2 2H6a2 2 0 0 1-2-2zM17 9h4v10a2 2 0 0 1-2 2M8 9h5M8 13h5M8 17h3"],
  ["alerts", "预警", "M4 17h16l-2-4V9A6 6 0 0 0 6 9v4zM10 20q2 2 4 0"],
];
export function DashboardNav({ status, unread, account }: {
  status: LiveMarketStatus; unread: number; account: string;
}) {
  const [active, setActive] = useState("top");
  const [light, setLight] = useState(false);
  useEffect(() => {
    try { setLight(localStorage.getItem("chainscope-theme") === "light"); } catch {}
    let frame = 0;
    function update() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        // Changing assets or signing in replaces the news and alert elements.
        let section = "top";
        for (const [id] of links) {
          const el = document.getElementById(id);
          if (el && el.getBoundingClientRect().top <= innerHeight * 0.34) section = id;
        }
        setActive(section);
      });
    }
    // Charts and risk metrics can move a linked section while loading.
    // Follow only the current destination, yielding immediately to input.
    let followUntil = 0;
    const stop = () => { followUntil = 0; };
    const inputEvents = ["pointerdown", "touchstart", "wheel", "keydown"];
    for (const event of inputEvents) window.addEventListener(event, stop, { passive: true });
    function onLayout() {
      const id = window.location.hash.slice(1);
      if (performance.now() < followUntil && (id === "brief" || links.some(([target]) => target === id))) {
        document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "instant" });
      }
      update();
    }
    function followLink() {
      followUntil = performance.now() + 20_000;
      onLayout();
    }
    const main = document.getElementById("top");
    const observer = new ResizeObserver(onLayout);
    if (main) observer.observe(main);
    followLink();
    window.addEventListener("hashchange", followLink);
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", followLink);
      for (const event of inputEvents) window.removeEventListener(event, stop);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = light ? "light" : "dark";
  }, [light]);
  function toggle() {
    setLight(!light);
    try { localStorage.setItem("chainscope-theme", light ? "dark" : "light"); } catch {}
  }
  return <header className="site-header">
    <a className="brand" href="#top" aria-label="ChainScope 首页">
      <img src="/icon.svg" width="34" height="34" alt="" /><span>ChainScope</span>
    </a>
    <nav aria-label="主导航">
      {links.map(([id,label,path]) =>
        <a key={id} href={"#"+id} aria-current={active === id ? "location" : undefined}>
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path}/></svg>
          {label}{id === "alerts" && unread > 0 && <b>{unread}</b>}
        </a>)}
    </nav>
    <div className={"live-status " + status} role="status" aria-live="polite">
      <i/>{status === "live" ? "加密行情实时推送" : status === "connecting" ? "正在连接实时行情" : "15 秒轮询模式"}
    </div>
    <button type="button" className="theme-switch" aria-label={light ? "切换深色主题" : "切换浅色主题"} onClick={toggle}>
      <svg viewBox="0 0 24 24" width="18" height="18" strokeWidth="1.7" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
        {light ? <path d="M20.8 13a9 9 0 0 1-10-10A9 9 0 1 0 20.8 13Z"/> : <>
          <circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M19 5l-1.4 1.4M6.4 17.6 5 19"/>
        </>}
      </svg>
    </button>
    <a className="account-link" href="#account">{account}</a>
  </header>;
}
