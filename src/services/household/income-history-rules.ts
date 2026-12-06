/**
 * 年次グラフの計算規則 (純関数)。 DB を読まず、 集めた材料から 1 年分の値を決める。
 *
 *  - 給与: 源泉徴収票の支払金額があればそれ (確定値)。 無ければ給与明細の額面を月数で 12 か月換算 (概算)。
 *          賞与明細は換算せずそのまま足す。
 *  - フリーランス: 請求書 (請求額 − 源泉徴収) があればそれ。 無ければ決算書の売上。
 *  - 支出: 取引のある月数が 12 未満なら 12 か月換算 (概算)。 月数 0 は null (推測で埋めない)。
 *
 * @implements SPEC-INCOME-HISTORY-002 (spec/feature/income-history.md)
 */

import { comparableKey, yenInteger } from "../../shared/scanned-documents.js";
import type { HistoryValue } from "../../shared/income-history.js";

export type SalaryDocKind = "withholding_slip" | "payslip" | "bonus_slip" | null;

/** 書類の種類名から給与系の書類かを判定する (表記ゆれは comparableKey で寄せる)。 */
export function salaryDocKind(docType: string | null): SalaryDocKind {
  const k = comparableKey(docType);
  if (!k) return null;
  if (k.includes("源泉徴収票") && !/退職所得|公的年金/.test(k)) return "withholding_slip";
  if (k.includes("賞与")) return "bonus_slip";
  if (k.includes("給与明細") || k.includes("給料明細") || k.includes("給与支給明細")) return "payslip";
  return null;
}

/**
 * 源泉徴収票が対象とする年。 年明け (1〜3 月) の日付は前年分の交付とみなし、 それ以外はその年。
 */
export function withholdingSlipYear(date: string): number {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return month <= 3 ? year - 1 : year;
}

const ERA_START: Record<string, number> = { 昭和: 1925, 平成: 1988, 令和: 2018 };

/**
 * 「平成27年4月分」「令和元年分」「2015年4月」などから西暦の年 (と月) を読む。 読めなければ null。
 */
export function parsePeriod(text: string | null | undefined): { year: number; month: number | null } | null {
  if (!text) return null;
  const s = text.normalize("NFKC");
  const era = /(昭和|平成|令和)\s*(元|\d{1,2})\s*年(?:\s*(\d{1,2})\s*月)?/.exec(s);
  const west = era ? null : /((?:19|20)\d{2})\s*[年/.-]\s*(?:(\d{1,2})\s*月?)?/.exec(s);
  const year = era ? (ERA_START[era[1] ?? ""] ?? 0) + (era[2] === "元" ? 1 : Number(era[2])) : west ? Number(west[1]) : null;
  if (year == null) return null;
  const rawMonth = era ? era[3] : west?.[2];
  const month = rawMonth ? Number(rawMonth) : null;
  return { year, month: month != null && month >= 1 && month <= 12 ? month : null };
}

/**
 * 給与系書類の年 (と月)。 書類の項目 (支給期間 pay_period / 対象年 tax_year) を優先し、 無ければ日付から。
 * 源泉徴収票の対象年は項目どおり、 日付から読むときだけ年明けを前年分とみなす。
 */
export function salaryDocPeriod(
  kind: Exclude<SalaryDocKind, null>,
  date: string | null,
  fields: { key: string; value: string }[],
): { year: number; month: number | null } | null {
  const key = kind === "withholding_slip" ? "tax_year" : "pay_period";
  const fromField = parsePeriod(fields.find((f) => f.key === key)?.value);
  if (fromField) return kind === "withholding_slip" ? { year: fromField.year, month: null } : fromField;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (kind === "withholding_slip") return { year: withholdingSlipYear(date), month: null };
  return { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) };
}

export interface SalaryMaterial {
  /** 源泉徴収票の支払金額 (同じ年に複数の勤務先があれば合計) */
  withholdingTotal: number | null;
  /** 給与明細の額面合計と、 その月数 (重複しない YYYY-MM の数) */
  payslipTotal: number;
  payslipMonths: number;
  /** 賞与明細の額面合計 */
  bonusTotal: number;
}

export function salaryValue(m: SalaryMaterial): HistoryValue {
  if (m.withholdingTotal != null) {
    return { amount: m.withholdingTotal, estimated: false, basis: "源泉徴収票" };
  }
  if (m.payslipMonths === 0) {
    return m.bonusTotal > 0
      ? { amount: m.bonusTotal, estimated: true, basis: "賞与明細のみ" }
      : { amount: null, estimated: false, basis: null };
  }
  const full = m.payslipMonths >= 12;
  const monthly = full ? m.payslipTotal : Math.round((m.payslipTotal * 12) / m.payslipMonths);
  return {
    amount: monthly + m.bonusTotal,
    estimated: !full,
    basis: full ? "給与明細 12 か月" : `給与明細 ${m.payslipMonths} か月を年換算`,
  };
}

export function freelanceValue(invoiceNet: number | null, statementSales: number | null): HistoryValue {
  if (invoiceNet != null) return { amount: invoiceNet, estimated: false, basis: "請求書 (請求額 − 源泉徴収)" };
  if (statementSales != null) return { amount: statementSales, estimated: false, basis: "決算書の売上" };
  return { amount: null, estimated: false, basis: null };
}

/** 支出の年換算。 months = その年に取引のある月数 */
export function expenseValue(total: number | null, months: number): HistoryValue {
  if (total == null || months <= 0) return { amount: null, estimated: false, basis: null };
  if (months >= 12) return { amount: total, estimated: false, basis: "取引 12 か月" };
  return { amount: Math.round((total * 12) / months), estimated: true, basis: `取引 ${months} か月を年換算` };
}

/** 額面として読む項目 (給与・賞与明細の総支給額、 源泉徴収票の支払金額) */
const GROSS_KEYS = ["gross_pay", "payment_amount"] as const;

/** 額面を読む。 GROSS_KEYS の項目があればそれ、 無ければ書類の主な金額 */
export function grossOf(amount: number | null, fields: { key: string; value: string }[]): number | null {
  for (const key of GROSS_KEYS) {
    const f = fields.find((x) => x.key === key);
    if (!f) continue;
    const value = yenInteger(f.value);
    if (value != null && Number.isSafeInteger(value) && value >= 0) return value;
  }
  return amount != null && Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}
