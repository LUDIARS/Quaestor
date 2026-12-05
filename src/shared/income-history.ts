/**
 * 年次の収入・支出グラフ (2011 年ごろ〜現在) の契約。 backend と web が同じ形を読む。
 *
 * @implements SPEC-INCOME-HISTORY-001 (spec/feature/income-history.md)
 */

/** 系列。 並び順はグラフの積み上げ順・凡例順 (色の割り当て順) の正本 */
export const INCOME_SERIES = ["salary", "freelance"] as const;
export const EXPENSE_SERIES = ["utilities", "rent", "card"] as const;
export type IncomeSeries = (typeof INCOME_SERIES)[number];
export type ExpenseSeries = (typeof EXPENSE_SERIES)[number];
export type HistorySeries = IncomeSeries | ExpenseSeries;

export const SERIES_LABEL: Record<HistorySeries, string> = {
  salary: "給与",
  freelance: "フリーランス",
  utilities: "光熱費",
  rent: "家賃",
  card: "クレカ",
};

/** 1 年 1 系列の値。 amount=null はデータが無い (推測で埋めない) */
export interface HistoryValue {
  amount: number | null;
  /** 年換算または賞与明細のみの概算 */
  estimated: boolean;
  /** 何から数えたか (人が読む一言) */
  basis: string | null;
}

export interface HistoryYear {
  year: number;
  values: Record<HistorySeries, HistoryValue>;
  /** 円建ての出金 (振替を除く) が記録された月数。 0 なら支出は null */
  expense_months: number;
}

export interface IncomeHistoryView {
  from: number;
  to: number;
  years: HistoryYear[];
}

export const INCOME_HISTORY_FROM_YEAR = 2011;
