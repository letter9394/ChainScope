import type { RiskAssessment } from "@/lib/types";

interface RiskPanelProps {
  risk: RiskAssessment | null;
  loading: boolean;
  unavailable?: boolean;
  failed: boolean;
  onRetry: () => void;
}

export function RiskPanel({ risk, loading, failed, onRetry, unavailable = false }: RiskPanelProps) {
  if (unavailable) {
    return (
      <aside className="panel risk-panel asset-note-panel">
        <div className="panel-eyebrow">GOLD MARKET CONTEXT</div>
        <h3>XAU 现货黄金</h3>
        <p>黄金与加密资产的数据结构不同，当前不套用加密货币风险评分。请结合 K 线周期、美元走势、利率和宏观事件观察。</p>
        <div className="model-note"><span>报价单位</span><strong>USD / 金衡盎司</strong></div>
      </aside>
    );
  }
  const warning = failed && (
    <div className="feed-warning" role="status">
      <span>{risk ? "更新失败，当前显示上次评分。" : "风险评分暂不可用。"}</span>
      <button type="button" disabled={loading} onClick={onRetry}>{loading ? "重试中…" : "重试评分"}</button>
    </div>
  );
  if (!risk) {
    return (
      <aside className="panel risk-panel">
        <h2>风险评分</h2>
        {warning || <p role="status">正在计算风险指标…</p>}
      </aside>
    );
  }

  const drivers = [...risk.metrics].sort((a, b) => b.contribution - a.contribution);
  const total = drivers.reduce((sum, item) => sum + item.contribution, 0);
  const calculated = new Date(risk.calculated_at);
  return (
    <aside className="panel risk-panel">
      <div className="risk-title">
        <h2>{risk.symbol} 风险评分</h2>
        <time dateTime={risk.calculated_at} title={calculated.toLocaleString("zh-CN")}>
          {calculated.toLocaleTimeString("zh-CN", { hour12: false })} 计算
        </time>
      </div>
      {warning}
      <div className="risk-overview">
        <div className={`risk-score ${risk.level}`} style={{ background: `conic-gradient(var(--ring) ${risk.score}%, var(--line) 0)` }}>
          <span>{risk.score}</span>
          <small>/ 100</small>
        </div>
        <div>
          <span className={`risk-badge ${risk.level}`}>{risk.level_label.replace(/风险$/, "")}风险</span>
          <p>{risk.summary}</p>
        </div>
      </div>
      <div className="metric-title"><strong>评分构成</strong><span>指标值 / 贡献分</span></div>
      <div className="metric-list">
        {drivers.map((metric) => (
          <div className="metric" key={metric.key}>
            <div className="metric-heading">
              <span>{metric.label}</span>
              <strong>{metric.display_value}</strong>
              <b>{metric.contribution} 分</b>
            </div>
            <div className="metric-bar" aria-hidden="true">
              <span style={{ width: `${total ? metric.contribution / total * 100 : 0}%` }} />
            </div>
            <p>{metric.explanation}</p>
          </div>
        ))}
      </div>
      <div className="model-note">
        <span>{risk.market_context?.available ? "复合模型 v0.2" : "基础模型 v0.1"}</span>
        <span>{risk.sample_days} 个日样本 · {risk.market_context?.available ? "含衍生品" : "仅基础指标"}</span>
      </div>
    </aside>
  );
}
