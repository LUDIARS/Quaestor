import type { HistorySeries } from "../../../../src/shared/income-history";

/**
 * 系列ごとの色 (CSS 変数名)。 dataviz の検証済みカテゴリ順 (青 / 橙 / 水 / 黄 / 桃) を系列の固定順に割り当てる。
 * 色の値は income-history.css で定義する。
 */
export const SERIES_COLOR_VAR: Record<HistorySeries, string> = {
  salary: "--ih-series-1",
  freelance: "--ih-series-2",
  utilities: "--ih-series-3",
  rent: "--ih-series-4",
  card: "--ih-series-5",
};

/** 軸・ツールチップ用の万円表記 */
export function manYen(v: number): string {
  if (v === 0) return "0";
  const man = v / 10_000;
  return `${man.toLocaleString("ja-JP", { maximumFractionDigits: Math.abs(man) >= 10 ? 0 : 4 })}万円`;
}

export const yen = (v: number | null): string => (v == null ? "—" : `¥${v.toLocaleString("ja-JP")}`);
