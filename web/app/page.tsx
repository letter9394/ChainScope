"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { MarketBrief, MarketMap, Radar } from "@/components/MarketPulse";
import { DashboardNav } from "@/components/DashboardNav";
import { useOverview } from "@/hooks/useOverview";

import { AlertCenter } from "@/components/AlertCenter";
import { AccountPanel } from "@/components/AccountPanel";
import { DerivativesPanel } from "@/components/DerivativesPanel";
import { MarketCard, formatQuote } from "@/components/MarketCard";
import { NewsPanel } from "@/components/NewsPanel";
import { RiskPanel } from "@/components/RiskPanel";
import { CandlestickChart, type LatestChartQuote } from "@/components/CandlestickChart";
import { ChartErrorBoundary } from "@/components/ChartErrorBoundary";
import { GoldChart } from "@/components/GoldChart";
import { useAssetDetails } from "@/hooks/useAssetDetails";
import { mergeMarketSnapshot, useLiveCryptoPrices } from "@/hooks/useLiveCryptoPrices";
import { useLiquidationStream } from "@/hooks/useLiquidationStream";
import {
  addToWatchlist,
  acknowledgeAlertEvent,
  confirmEmailVerification,
  createAlertRule,
  confirmPasswordReset,
  deleteAlertRule,
  evaluateAlerts,
  getCurrentUser,
  getDriftEmailDeliveries,
  getAlertEvents,
  getAlertRules,
  getMarkets,
  getNotificationSettings,
  getWatchlist,
  loginUser,
  logoutUser,
  registerUser,
  resendEmailVerification,
  requestPasswordReset,
  removeFromWatchlist,
  sendTestEmail,
  setAlertRuleEnabled,
  updateNotificationSettings,
} from "@/lib/api";
import type {
  AlertEvaluationResponse,
  AlertEvent,
  AlertRule,
  AlertRuleInput,
  AuthUser,
  DriftEmailDelivery,
  MarketCoin,
  NotificationSettings,
} from "@/lib/types";

type AlertFeedback = { tone: "success" | "warning" | "error"; message: string };

const ComparePanel = dynamic(() => import("@/components/ComparePanel").then(mod => mod.ComparePanel),
  { loading: () => <div className="pulse-empty">正在打开多图对比…</div> });

const publicAssets = [
  { id: "bitcoin", symbol: "BTC", name: "Bitcoin" },
  { id: "ethereum", symbol: "ETH", name: "Ethereum" },
  { id: "solana", symbol: "SOL", name: "Solana" },
  { id: "gold", symbol: "XAU", name: "Gold Spot" },
];

function ShareAsset({ symbol }: { symbol: string }) {
  const [copied, setCopied] = useState(false);
  const [manualLink, setManualLink] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    // Only public asset identifiers belong in shared links.
    const url = new URL("/", window.location.origin);
    url.searchParams.set("asset", symbol);
    try {
      await navigator.clipboard.writeText(url.href);
      setManualLink("");
      setCopied(true);
    } catch {
      setManualLink(url.href);
    }
  };
  return (
    <div className="asset-share">
      <button type="button" onClick={() => void copy()} aria-live="polite">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
          <path d="M10 14a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 10a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2" />
        </svg>
        {copied ? "链接已复制" : `分享 ${symbol}`}
      </button>
      {manualLink && <input type="text" aria-label="手动复制行情链接" readOnly value={manualLink}
        autoFocus onFocus={(event) => event.target.select()} onClick={(event) => event.currentTarget.select()} />}
    </div>
  );
}

const MARKET_REFRESH_MS = 15_000;
const ALERT_REFRESH_MS = 60_000;

function evaluationFeedback(result: AlertEvaluationResponse, createdId?: number): AlertFeedback {
  const skipped = result.skipped_rules ?? 0;
  const added = result.triggered_events.length;
  if (skipped > 0) {
    const saved = createdId === undefined ? ""
      : result.skipped_rule_ids?.includes(createdId) ? "规则已保存，首次检查暂未完成。" : "规则已保存。";
    return {
      tone: "warning",
      message: `${saved}已检查 ${result.evaluated_rules} 条，新增 ${added} 条预警。数据不足，${skipped} 条规则未检查，请稍后重试。`,
    };
  }
  if (result.evaluated_rules === 0) {
    return { tone: "warning", message: createdId === undefined
      ? "本次没有检查任何规则，请确认已启用规则且数据可用。"
      : "规则已保存，首次检查暂未完成。请稍后重试。" };
  }
  if (createdId !== undefined) {
    return { tone: "success", message: result.triggered_events.some((event) => event.rule_id === createdId)
      ? "规则已保存，并产生了新预警。请在事件列表中查看。"
      : "规则已保存并完成首次检查。达到条件时会记录预警。" };
  }
  return { tone: "success", message: added
    ? `检查完成，新增 ${added} 条预警。请在预警事件区查看并确认。`
    : `检查完成，本次没有新增预警。已检查 ${result.evaluated_rules} 条规则。` };
}

export default function Home() {
  const [markets, setMarkets] = useState<MarketCoin[]>([]);
  const [selectedId, setSelectedId] = useState("bitcoin");
  const [compare, setCompare] = useState(false);
  const snapshot = useOverview();
  const [follow, setFollow] = useState(false);
  const gold = markets.find(m => m.id === "gold" && m.symbol === "XAU");
  const overview = { ...snapshot, data: useMemo(() => {
    if (!snapshot.data || !gold || gold.is_stale || !Number.isFinite(gold.current_price) || gold.current_price <= 0) return snapshot.data;
    return { ...snapshot.data, assets: [...snapshot.data.assets, {
      id: "gold", symbol: "XAU", name: "Gold Spot", sector: "贵金属", current_price: gold.current_price,
      market_cap: null, total_volume: null, change_1h: null, change_24h: null, change_7d: null,
      sparkline: [],
    }] };
  }, [snapshot.data, gold]) };
  const [assetReady, setAssetReady] = useState(false);
  // Resolve the public link before issuing asset-specific requests.
  const { risk, news } = useAssetDetails(assetReady ? selectedId : null);
  const [draftCoin, setDraftCoin] = useState("bitcoin");
  const [returnToAlerts, setReturnToAlerts] = useState(false);
  const [marketError, setMarketError] = useState(false);
  const marketRequest = useRef<AbortController | null>(null);
  const [watchlist, setWatchlist] = useState<string[]>([]);
  const [user, setUser] = useState<AuthUser | null | undefined>(undefined);
  const [notificationSettings, setNotificationSettings] = useState<NotificationSettings | null>(null);
  const [driftEmailDeliveries, setDriftEmailDeliveries] = useState<DriftEmailDelivery[] | null>(null);
  const [driftEmailDeliveryError, setDriftEmailDeliveryError] = useState<string | null>(null);
  const [accountBusy, setAccountBusy] = useState(false);
  const [passwordResetToken, setPasswordResetToken] = useState<string | null>(null);
  const [emailVerificationToken, setEmailVerificationToken] = useState<string | null>(null);
  const [emailVerificationMessage, setEmailVerificationMessage] = useState<string | null>(null);
  const [alertRules, setAlertRules] = useState<AlertRule[]>([]);
  const [alertEvents, setAlertEvents] = useState<AlertEvent[]>([]);
  const [alertsBusy, setAlertsBusy] = useState(false);
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [alertFeedback, setAlertFeedback] = useState<AlertFeedback | null>(null);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [watchlistBusy, setWatchlistBusy] = useState(false);
  const [loadingMarkets, setLoadingMarkets] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chartQuote, setChartQuote] = useState<LatestChartQuote | null>(null);
  const liveMarketStatus = useLiveCryptoPrices(setMarkets);
  const liquidationStats = useLiquidationStream(assetReady ? selectedId : "");

  useEffect(() => {
    try { setFollow(localStorage.getItem("chainscope-follow-chart") === "1"); } catch {}
    const query = new URLSearchParams(window.location.search);
    const target = publicAssets.find((asset) => asset.symbol === query.get("asset")?.toUpperCase());
    if (target) {
      setSelectedId(target.id);
      if (target.id !== "gold") setDraftCoin(target.id);
    }
    setAssetReady(true);
    setPasswordResetToken(query.get("reset_token"));
    setEmailVerificationToken(query.get("verify_email_token"));
  }, []);

  const selectedAsset = publicAssets.find((asset) => asset.id === selectedId)!;
  const spot = useMemo(
    () => markets.find((coin) => coin.id === selectedId),
    [markets, selectedId],
  );
  const selectedChartQuote = !compare && chartQuote?.assetId === selectedId ? chartQuote : null;
  const linked = follow && selectedId !== "gold" && selectedChartQuote && !selectedChartQuote.isProxy
    && !selectedChartQuote.stale && [selectedAsset.symbol + "/USD", selectedAsset.symbol + "/USDT"].includes(selectedChartQuote.displaySymbol)
    ? selectedChartQuote : null;
  // Keep the underlying spot feed and account data independent of the chart display.
  const selectedCoin: MarketCoin | undefined = linked && spot ? {
    ...spot, current_price: linked.price, quote_source: linked.provider,
    quote_currency: linked.displaySymbol.endsWith("/USDT") ? "USDT" : "USD",
    price_change_percentage_24h: null, last_updated: linked.updatedAt, is_stale: false,
  } : spot;
  function toggleFollow() {
    setFollow(!follow);
    try { localStorage.setItem("chainscope-follow-chart", follow ? "0" : "1"); } catch {}
  }
  const chartLabel = selectedChartQuote?.stale ? "上次 K 线报价"
    : selectedChartQuote?.isProxy ? "K 线代理价"
    : selectedId === "gold" ? "历史 K 线" : "K 线最新价";
  function openSingle(id: string) {
    setCompare(false);
    setSelectedId(id);
  }
  function jumpToChart(id: string) {
    openSingle(id);
    requestAnimationFrame(() => document.getElementById("chart")?.scrollIntoView());
  }
  const currentRisk = risk.failed ? null : risk.data;
  const activeAlerts = useMemo(
    () => alertEvents.filter((event) => !event.acknowledged_at),
    [alertEvents],
  );

  const loadMarkets = useCallback(async () => {
    if (marketRequest.current) return;
    const controller = new AbortController();
    marketRequest.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 30_000);
    setLoadingMarkets(true);
    try {
      const result = await getMarkets(controller.signal);
      if (marketRequest.current !== controller) return;
      setMarkets((current) => mergeMarketSnapshot(current, result));
      setMarketError(false);
    } catch {
      if (marketRequest.current === controller) setMarketError(true);
    } finally {
      window.clearTimeout(timeout);
      if (marketRequest.current === controller) {
        marketRequest.current = null;
        setLoadingMarkets(false);
      }
    }
  }, []);

  const loadAlertData = useCallback(async (signal?: AbortSignal) => {
    const [rules, events] = await Promise.all([
      getAlertRules(signal),
      getAlertEvents(signal),
    ]);
    if (signal?.aborted) return;
    setAlertRules(rules);
    setAlertEvents(events);
  }, []);

  const loadPrivateData = useCallback(async (signal?: AbortSignal) => {
    setAlertsLoading(true);
    try {
      const [watchlistItems, rules, events, settings, deliveryResult] = await Promise.all([
        getWatchlist(signal),
        getAlertRules(signal),
        getAlertEvents(signal),
        getNotificationSettings(signal),
        getDriftEmailDeliveries(signal)
          .then((items) => ({ items, error: null }))
          .catch(() => ({ items: [], error: "邮件投递记录暂时无法加载" })),
      ]);
      if (signal?.aborted) return;
      setWatchlist(watchlistItems.map((item) => item.coin_id));
      setAlertRules(rules);
      setAlertEvents(events);
      setNotificationSettings(settings);
      setDriftEmailDeliveries(deliveryResult.items);
      setDriftEmailDeliveryError(deliveryResult.error);
    } finally {
      if (!signal?.aborted) setAlertsLoading(false);
    }
  }, []);

  const refreshDriftEmailDeliveries = async () => {
    try {
      setDriftEmailDeliveries(await getDriftEmailDeliveries());
      setDriftEmailDeliveryError(null);
    } catch {
      setDriftEmailDeliveryError("邮件投递记录暂时无法加载");
    }
  };

  useEffect(() => {
    if (!emailVerificationToken) return;
    let active = true;
    setAccountBusy(true);
    void confirmEmailVerification(emailVerificationToken)
      .then(async (verifiedUser) => {
        if (!active) return;
        setUser(verifiedUser);
        await loadPrivateData();
        if (active) {
          setEmailVerificationMessage("邮箱验证成功，邮件风险预警现在可以启用了。");
          setError(null);
        }
      })
      .catch((reason) => {
        if (!active) return;
        const message = reason instanceof Error ? reason.message : "邮箱验证失败";
        setEmailVerificationMessage(message);
        setError(message);
      })
      .finally(() => {
        if (!active) return;
        setAccountBusy(false);
        setEmailVerificationToken(null);
        const url = new URL(window.location.href);
        url.searchParams.delete("verify_email_token");
        window.history.replaceState({}, "", `${url.pathname}${url.search}#account`);
      });
    return () => {
      active = false;
    };
  }, [emailVerificationToken, loadPrivateData]);

  const checkAlerts = useCallback(async () => {
    if (!user) return;
    setAlertsBusy(true);
    setAlertFeedback(null);
    try {
      const result = await evaluateAlerts();
      await loadAlertData();
      setAlertFeedback(evaluationFeedback(result));
      setError(null);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "预警检查失败";
      setAlertFeedback({ tone: "error", message: `检查失败：${message}` });
    } finally {
      setAlertsBusy(false);
    }
  }, [loadAlertData, user]);

  useEffect(() => {
    void loadMarkets();
    const reloadVisible = () => { if (!document.hidden) void loadMarkets(); };
    const marketRefreshTimer = window.setInterval(reloadVisible, MARKET_REFRESH_MS);
    document.addEventListener("visibilitychange", reloadVisible);
    return () => {
      document.removeEventListener("visibilitychange", reloadVisible);
      marketRequest.current?.abort();
      marketRequest.current = null;
      window.clearInterval(marketRefreshTimer);
    };
  }, [loadMarkets]);

  useEffect(() => {
    const controller = new AbortController();
    void getCurrentUser(controller.signal)
      .then(async (currentUser) => {
        if (controller.signal.aborted) return;
        setUser(currentUser);
        await loadPrivateData(controller.signal);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setUser(null);
        setAlertsLoading(false);
        setWatchlist([]);
        setAlertRules([]);
        setAlertEvents([]);
        setNotificationSettings(null);
        setDriftEmailDeliveries(null);
        setDriftEmailDeliveryError(null);
      });
    return () => controller.abort();
  }, [loadPrivateData]);

  useEffect(() => {
    if (!user || alertsBusy || alertsLoading) return;
    const controller = new AbortController();
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void loadAlertData(controller.signal).catch(() => undefined).finally(() => { pending = false; });
    }, ALERT_REFRESH_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [user, alertsBusy, alertsLoading, loadAlertData]);

  const authenticate = async (mode: "login" | "register", email: string, password: string) => {
    setAccountBusy(true);
    try {
      const authenticated = mode === "login" ? await loginUser(email, password) : await registerUser(email, password);
      setUser(authenticated);
      await loadPrivateData();
      setEmailVerificationMessage(
        mode === "register" && !authenticated.email_verified
          ? "账号已创建。现在可以设置站内预警。"
          : null,
      );
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "登录失败");
    } finally {
      setAccountBusy(false);
    }
  };

  const clearPasswordResetToken = useCallback(() => {
    setPasswordResetToken(null);
    const url = new URL(window.location.href);
    url.searchParams.delete("reset_token");
    window.history.replaceState({}, "", `${url.pathname}${url.search}#account`);
  }, []);

  const sendPasswordReset = async (email: string) => {
    setAccountBusy(true);
    try {
      const result = await requestPasswordReset(email);
      setError(null);
      return result.message;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "重置邮件发送失败";
      setError(message);
      throw new Error(message);
    } finally {
      setAccountBusy(false);
    }
  };

  const resetPassword = async (token: string, password: string) => {
    setAccountBusy(true);
    try {
      const authenticated = await confirmPasswordReset(token, password);
      setUser(authenticated);
      clearPasswordResetToken();
      await loadPrivateData();
      setError(null);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "密码重置失败";
      setError(message);
      throw new Error(message);
    } finally {
      setAccountBusy(false);
    }
  };

  const logout = async () => {
    setAccountBusy(true);
    try {
      await logoutUser();
      setReturnToAlerts(false);
      setWatchlistError(null);
      setDraftCoin("bitcoin");
      setUser(null);
      setWatchlist([]);
      setAlertRules([]);
      setAlertEvents([]);
      setAlertFeedback(null);
      setAlertsLoading(false);
      setNotificationSettings(null);
      setDriftEmailDeliveries(null);
      setDriftEmailDeliveryError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "退出登录失败");
    } finally {
      setAccountBusy(false);
    }
  };

  const saveNotificationSettings = async (settings: Pick<NotificationSettings, "email_enabled" | "drift_email_enabled">) => {
    setAccountBusy(true);
    try {
      setNotificationSettings(await updateNotificationSettings(settings));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "通知设置保存失败");
    } finally {
      setAccountBusy(false);
    }
  };

  const testEmailNotification = async () => {
    setAccountBusy(true);
    try {
      const result = await sendTestEmail();
      setError(null);
      return result.message;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "测试邮件发送失败";
      setError(message);
      throw new Error(message);
    } finally {
      setAccountBusy(false);
    }
  };

  const resendVerification = async () => {
    setAccountBusy(true);
    try {
      const result = await resendEmailVerification();
      setEmailVerificationMessage(result.message);
      setError(null);
      return result.message;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "验证邮件发送失败";
      setError(message);
      throw new Error(message);
    } finally {
      setAccountBusy(false);
    }
  };

  const createRule = async (input: AlertRuleInput) => {
    if (alertRules.some((rule) => rule.coin_id === input.coin_id
      && rule.metric === input.metric
      && rule.operator === input.operator
      && rule.threshold === input.threshold)) {
      setAlertFeedback({ tone: "warning", message: "相同的预警规则已存在，请在下方查看已有规则。" });
      setError(null);
      return;
    }
    setAlertsBusy(true);
    setAlertFeedback(null);
    try {
      const created = await createAlertRule(input);
      setAlertRules((current) => [created, ...current]);
      try {
        const result = await evaluateAlerts();
        await loadAlertData();
        setAlertFeedback(evaluationFeedback(result, created.id));
      } catch {
        setAlertFeedback({
          tone: "warning",
          message: "规则已保存，但首次检查未完成。请稍后点击“立即检查”；后台也会继续检查。",
        });
      }
      setError(null);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "预警规则创建失败";
      setAlertFeedback({ tone: "error", message: `保存失败：${message}` });
    } finally {
      setAlertsBusy(false);
    }
  };

  const deleteRule = async (ruleId: number) => {
    setAlertsBusy(true);
    setAlertFeedback(null);
    try {
      await deleteAlertRule(ruleId);
      setAlertRules((rules) => rules.filter((rule) => rule.id !== ruleId));
      setAlertEvents((events) => events.filter((event) => event.rule_id !== ruleId));
      setAlertFeedback({ tone: "success", message: "规则及关联的预警历史已删除。" });
      setError(null);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "预警规则删除失败";
      setAlertFeedback({ tone: "error", message: `删除失败：${message}` });
    } finally {
      setAlertsBusy(false);
    }
  };

  const toggleRule = async (ruleId: number, enabled: boolean) => {
    setAlertsBusy(true);
    setAlertFeedback(null);
    try {
      const updated = await setAlertRuleEnabled(ruleId, enabled);
      setAlertRules((rules) => rules.map((rule) => rule.id === ruleId ? updated : rule));
      setAlertFeedback({
        tone: "success",
        message: enabled
          ? "规则已启用，后台会继续检查；已有预警历史保持不变。"
          : "规则已停用，不再检查；规则和预警历史均已保留。",
      });
      setError(null);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "预警规则状态更新失败";
      setAlertFeedback({ tone: "error", message: `状态更新失败：${message}` });
    } finally {
      setAlertsBusy(false);
    }
  };

  const acknowledgeEvent = async (eventId: number) => {
    setAlertsBusy(true);
    setAlertFeedback(null);
    try {
      const acknowledged = await acknowledgeAlertEvent(eventId);
      setAlertEvents((events) => events.map((event) => event.id === eventId ? acknowledged : event));
      setAlertFeedback({ tone: "success", message: "已确认这条预警；记录会保留在历史中。" });
      setError(null);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "预警确认失败";
      setAlertFeedback({ tone: "error", message: `确认失败：${message}` });
    } finally {
      setAlertsBusy(false);
    }
  };

  const toggleWatchlist = async () => {
    if (!selectedCoin || watchlistBusy) return;
    if (!user) {
      document.querySelector("#account")?.scrollIntoView({ behavior: "smooth" });
      return;
    }
    setWatchlistBusy(true);
    setWatchlistError(null);
    try {
      if (watchlist.includes(selectedCoin.id)) {
        await removeFromWatchlist(selectedCoin.id);
        setWatchlist((items) => items.filter((item) => item !== selectedCoin.id));
      } else {
        await addToWatchlist(selectedCoin.id);
        setWatchlist((items) => [...new Set([...items, selectedCoin.id])]);
      }
    } catch (reason) {
      setWatchlistError(reason instanceof Error ? reason.message : "自选列表更新失败");
    } finally {
      setWatchlistBusy(false);
    }
  };

  const startAlert = () => {
    if (selectedId === "gold") return;
    setDraftCoin(selectedId);
    setAlertFeedback(null);
    setReturnToAlerts(true);
    if (!user) document.getElementById("account")?.scrollIntoView();
  };

  useEffect(() => {
    if (user && !alertsLoading && returnToAlerts) {
      document.getElementById("alerts")?.scrollIntoView();
      document.getElementById("alert-asset")?.focus({ preventScroll: true });
      setReturnToAlerts(false);
    }
  }, [user, alertsLoading, returnToAlerts]);

  useEffect(() => {
    if (passwordResetToken || emailVerificationToken) document.getElementById("account")?.scrollIntoView();
  }, [passwordResetToken, emailVerificationToken]);

  return (
    <main id="top">
      <DashboardNav status={liveMarketStatus} unread={activeAlerts.length}
        account={user === undefined ? "账户" : user ? user.email : "登录 / 注册"} />

      <div className="market-heading" id="markets">
        <h1>市场概览</h1>
        <div className="view-actions">
          <button type="button" className="compare-button" aria-pressed={compare} onClick={() => { setChartQuote(null); setCompare(v => !v); }}>
            <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.4" fill="none" aria-hidden="true">
              <rect x="1.5" y="1.5" width="13" height="13" rx="2"/><path d="M8 2v12M2 8h12"/>
            </svg>{compare ? "返回单图" : "多图对比"}
          </button>
          <ShareAsset key={selectedId} symbol={selectedAsset.symbol} />
        </div>
      </div>

      {marketError && (
        <section className="feed-warning" role="alert">
          <span>行情快照更新失败，部分报价可能已过期。</span>
          <button type="button" disabled={loadingMarkets} onClick={() => void loadMarkets()}>重试行情</button>
        </section>
      )}

      {activeAlerts.length > 0 ? (
        <section className={`alert-banner ${activeAlerts[0].severity}`} role="alert">
          <div>
            <span>{activeAlerts.length} 条风险事件待确认</span>
            <strong>{activeAlerts[0].title}</strong>
            <p>{activeAlerts[0].message}</p>
          </div>
          <a href="#alerts">查看预警中心</a>
        </section>
      ) : null}

      <section className="market-grid" aria-label="核心资产行情">
        {publicAssets.map((asset) => {
          const quote = asset.id === selectedId ? selectedCoin : markets.find((coin) => coin.id === asset.id);
          return quote ? (
            <MarketCard key={asset.id} coin={quote} linked={!!linked && asset.id === selectedId} active={!compare && asset.id === selectedId}
              saved={watchlist.includes(asset.id)} onSelect={openSingle} />
          ) : (
            <button key={asset.id} type="button" className={`market-card missing-quote ${!compare && selectedId === asset.id ? "active" : ""}`}
              aria-pressed={!compare && selectedId === asset.id} onClick={() => openSingle(asset.id)}>
              <strong>{asset.symbol} {asset.name}</strong>
              <span>{loadingMarkets && !marketError ? "正在获取报价…" : asset.id === "gold" ? "现货报价暂缺" : "报价暂缺"}</span>
              <small>查看{asset.id === "gold" ? "黄金" : asset.symbol} K 线 →</small>
            </button>
          );
        })}
      </section>

      <MarketBrief feed={overview} risk={currentRisk} news={news.data} symbol={selectedAsset.symbol} />
      {compare ? <div id="chart"><ComparePanel onSelect={openSingle} /></div> :
      <section className="dashboard-grid" id="chart">
        <div className="panel chart-panel">
          <div className="panel-header">
            <div>
              <h2>{selectedId === "gold" ? "黄金 K线图" : `${selectedCoin?.name ?? selectedAsset.name} K线图`}</h2>
              <div className="chart-actions">
                {selectedCoin && (
                  <button
                    className={`watch-button ${watchlist.includes(selectedCoin.id) ? "saved" : ""}`}
                    type="button"
                    onClick={() => void toggleWatchlist()}
                    disabled={watchlistBusy || user === undefined}
                  >
                    {!user ? "登录后加入自选" : watchlist.includes(selectedCoin.id) ? "★ 已加入自选" : "☆ 加入自选"}
                  </button>
                )}
                {selectedId !== "gold" && <button type="button" className="watch-button follow-quote"
                  aria-pressed={follow} title="选中资产的主报价与 K 线收盘价同步，仅影响本页显示"
                  onClick={toggleFollow}>跟随 K 线</button>}
                {selectedId !== "gold" && selectedCoin && (
                  <button type="button" className="watch-button create-alert" onClick={startAlert}
                    disabled={user === undefined || alertsBusy} aria-label={`设置 ${selectedCoin.symbol} 预警`}>
                    设置预警
                  </button>
                )}
              </div>
            </div>
            <div className="current-quote">
              <strong>{selectedCoin ? formatQuote(selectedCoin.current_price,selectedCoin.quote_currency) : "—"}</strong>
              <span>{selectedId === "gold" ? (selectedCoin ? "XAU/USD 当前参考价" : "XAU/USD 参考价暂缺")
                : selectedCoin ? `${selectedCoin.symbol}/${selectedCoin.quote_currency || "USD"} · ${selectedCoin.quote_source || "现货"}${selectedCoin.is_stale ? " · 历史快照" : ""}` : "暂无报价"}</span>
              {linked && spot ? <span className="chart-close">现货参考 · {formatQuote(spot.current_price, spot.quote_currency)} {spot.quote_currency}{spot.is_stale ? " · 历史" : ""}</span>
                : follow && selectedId !== "gold" ? <span className="chart-close">等待 K 线同步 · 当前显示现货</span>
                : selectedChartQuote && <span className="chart-close">{chartLabel} · {selectedChartQuote.displaySymbol} {selectedChartQuote.price.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:4})}</span>}
            </div>
          </div>
          {watchlistError && <p className="feed-warning" role="alert">{watchlistError}</p>}
          <ChartErrorBoundary resetKey={selectedId}>
            {!assetReady ? <p role="status">正在打开行情…</p> : selectedId === "gold" ? (
              <GoldChart onLatestQuoteChange={setChartQuote} />
            ) : (
              <CandlestickChart
                assetId={selectedId}
                symbol={selectedAsset.symbol}
                onLatestQuoteChange={setChartQuote}
              />
            )}
          </ChartErrorBoundary>
        </div>
        <RiskPanel risk={risk.data} loading={!assetReady || risk.pending} failed={risk.failed}
          onRetry={risk.retry} unavailable={selectedId === "gold"} />
      </section>}

      <MarketMap feed={overview} onOpen={jumpToChart} markets={markets} />
      <Radar feed={overview} risk={currentRisk} onOpen={jumpToChart} />
      <DerivativesPanel
        snapshot={risk.data?.market_context ?? null}
        stale={risk.failed}
        liquidation={liquidationStats}
        unavailable={selectedId === "gold"}
      />

      <NewsPanel key={selectedId} symbol={selectedAsset.symbol} news={news.data} loading={!assetReady || news.pending} failed={news.failed} onRetry={news.retry} />

      <AlertCenter
        key={user === null ? "guest" : "session"}
        coinId={draftCoin}
        onChangeCoin={(id) => {
          setDraftCoin(id);
          openSingle(id);
        }}
        markets={marketError ? [] : markets}
        risk={risk.failed ? null : risk.data}
        onViewAsset={jumpToChart}
        authenticated={Boolean(user)}
        loading={alertsLoading || user === undefined}
        rules={alertRules}
        events={alertEvents}
        busy={alertsBusy}
        feedback={alertFeedback}
        onCreate={createRule}
        onSetEnabled={toggleRule}
        onDelete={deleteRule}
        onAcknowledge={acknowledgeEvent}
        onEvaluate={checkAlerts}
      />

      {error && (
        <section className="error-banner" role="alert">
          <div><strong>操作未完成</strong><span>{error}</span></div>
          <button type="button" onClick={() => setError(null)}>关闭</button>
        </section>
      )}
      <AccountPanel
        user={user}
        settings={notificationSettings}
        driftDeliveries={driftEmailDeliveries}
        driftDeliveryError={driftEmailDeliveryError}
        onRefreshDriftDeliveries={refreshDriftEmailDeliveries}
        busy={accountBusy}
        passwordResetToken={passwordResetToken}
        emailVerificationMessage={emailVerificationMessage}
        onAuthenticate={authenticate}
        onRequestPasswordReset={sendPasswordReset}
        onConfirmPasswordReset={resetPassword}
        onClearPasswordResetToken={clearPasswordResetToken}
        onResendEmailVerification={resendVerification}
        onLogout={logout}
        onSaveSettings={saveNotificationSettings}
        onSendTestEmail={testEmailNotification}
      />

      <section className="methodology">
        <p className="kicker">HOW THE SCORE WORKS</p>
        <h2>风险分由哪些指标组成？</h2>
        <div className="method-grid">
          <article><span>01</span><h3>价格波动</h3><p>衡量日收益率离散程度，识别市场是否进入不稳定阶段。</p></article>
          <article><span>02</span><h3>最大回撤</h3><p>计算观察期内从高点到低点的最大跌幅，反映下行风险。</p></article>
          <article><span>03</span><h3>成交异常</h3><p>将最新成交量与近期均值比较，发现市场活跃度突然变化。</p></article>
          <article><span>04</span><h3>短期动量</h3><p>监测最近一期的剧烈涨跌，提示可能的追涨或抛售风险。</p></article>
          <article><span>05</span><h3>杠杆与拥挤</h3><p>综合资金费率、持仓量变化和多空比例，识别杠杆堆积及连锁强平风险。</p></article>
          <article><span>06</span><h3>市场情绪</h3><p>将恐慌贪婪指数和负面新闻占比纳入评分，观察极端情绪带来的反转风险。</p></article>
        </div>
      </section>

      <footer>
        <div><strong>ChainScope</strong><span>Web3智能市场分析与风险预警平台</span></div>
        <a className="github-link" href="https://github.com/letter9394/ChainScope" target="_blank" rel="noreferrer">GitHub ↗</a>
        <p>仅用于学习和市场研究，不构成投资建议。</p>
      </footer>
    </main>
  );
}
