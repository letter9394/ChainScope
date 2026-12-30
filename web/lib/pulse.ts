import type { RiskAssessment } from "./types";

export const periods = { change_1h: "1h", change_24h: "24h", change_7d: "7d" } as const;
export type Period = keyof typeof periods;
export interface Asset {
  id: string; name: string; symbol: string; sector: string;
  current_price: number; market_cap: number | null; total_volume: number | null;
  change_1h: number | null; change_24h: number | null; change_7d: number | null;
  sparkline: number[];
}
export interface Overview {
  provider: string; updated_at: string; is_stale: boolean; assets: Asset[];
}

export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const signed = (v: number | null, digits = 2) =>
  finite(v) ? (v > 0 ? "+" : "") + v.toFixed(digits) + "%" : "—";
export const dollars = (v: number) => "$" + v.toLocaleString("en-US", v < 1
  ? { maximumSignificantDigits: 5 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const turnover = (v: number | null) => finite(v)
  ? "$" + Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 3 }).format(v) : "—";
export const stamp = (iso?: string | null) => iso && Number.isFinite(Date.parse(iso))
  ? new Date(iso).toLocaleTimeString("zh-CN", { hour12: false }) : "—";

const cryptoIds = new Map([["bitcoin","BTC"],["ethereum","ETH"],["solana","SOL"]]);

export function validateOverview(value: Overview): Overview {
  if (!value?.provider || !Number.isFinite(Date.parse(value.updated_at)) || !Array.isArray(value.assets)) throw Error();
  const ids = new Set<string>();
  const assets = value.assets.filter(a => {
    if (!a?.id || cryptoIds.get(a.id) !== a.symbol || ids.has(a.id) || !a.symbol || !a.name || !a.sector || !finite(a.current_price) || a.current_price <= 0) return false;
    ids.add(a.id);
    return true;
  });
  if (!assets.length) throw Error();
  return { ...value, assets };
}

export function breadth(assets: Asset[], key: Period) {
  const moves = assets.filter(a => finite(a[key])).sort((a, b) => b[key]! - a[key]!);
  const up = moves.filter(a => a[key]! > 0).length;
  const down = moves.filter(a => a[key]! < 0).length;
  return { moves, up, down, flat: moves.length - up - down };
}

export type Signal = {
  id: string; symbol: string; kind: "价格" | "成交量" | "杠杆";
  label: string; value: string; detail: string; magnitude: number; stamp: string;
};
export function scan(overview: Overview | null, risk: RiskAssessment | null, limit: number): Signal[] {
  const signals: Signal[] = [];
  if (overview && !overview.is_stale) {
    for (const asset of overview.assets) {
      const hours = [["change_1h", limit / 2], ["change_24h", limit]] as const;
      for (const [key, threshold] of hours) {
        const change = asset[key];
        if (finite(change) && Math.abs(change) >= threshold) {
          signals.push({ id: asset.id, symbol: asset.symbol, kind: "价格",
            label: periods[key] + (change > 0 ? " 快速上涨" : " 快速下跌"), value: signed(change),
            magnitude: Math.abs(change) / threshold, detail: "绝对涨跌幅 ≥ " + threshold + "%", stamp: overview.updated_at });
        }
      }
    }
  }
  if (risk) {
    const context = risk.market_context;
    const push = (kind: Signal["kind"], label: string, value: string, detail: string, magnitude: number) =>
      signals.push({ id: risk.coin_id, symbol: risk.symbol, kind, label, value, detail, magnitude, stamp: risk.calculated_at });
    const volume = risk.metrics.find(m => m.key === "volume");
    if (volume && finite(volume.value) && volume.value >= 2) {
      push("成交量", "成交放大", volume.value.toFixed(2) + "×", "近期均量的 2 倍以上", volume.value / 2);
    }
    if (context?.available) {
      const funding = context.funding_rate_percent;
      const oi = context.open_interest_change_5m_percent;
      if (finite(funding) && Math.abs(funding) >= 0.05)
        push("杠杆", "资金费率偏离", signed(funding, 3), "绝对费率 ≥ 0.05%", Math.abs(funding) / 0.05);
      if (finite(oi) && Math.abs(oi) >= 2)
        push("杠杆", "5 分钟持仓变化", signed(oi), "绝对变化 ≥ 2%", Math.abs(oi) / 2);
    }
  }
  return signals.sort((a, b) => b.magnitude - a.magnitude);
}
