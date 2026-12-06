/**
 * 年次の収入・支出グラフの材料集め。 DB から年ごとに集め、 規則 (income-history-rules.ts) で 1 年分の値にする。
 *
 *  - 給与: scanned_documents (読み取り済み) の給与明細・賞与明細・源泉徴収票
 *  - フリーランス: invoices (下書き・取消を除く) の 請求額 − 源泉徴収、 無い年は financial_statements の売上
 *  - 支出: transactions の出金 (振替を除く) を 1 件ずつ排他的に分類する。
 *      光熱費 = cost_rules の utility あり / 家賃 = cost_rules の label 「住居」 / クレカ = それ以外で source=credit-card
 *
 * @implements SPEC-INCOME-HISTORY-003 (spec/feature/income-history.md)
 */

import type Database from "better-sqlite3";
import type { CostRulesRepo } from "../../db/cost-rules-repo.js";
import { matchRule } from "../../db/seed.js";
import { parseDocumentFields } from "../../shared/scanned-documents.js";
import { isIsoDate, normalizePayee } from "../../shared/text.js";
import {
  INCOME_HISTORY_FROM_YEAR,
  type ExpenseSeries,
  type HistoryYear,
  type IncomeHistoryView,
} from "../../shared/income-history.js";
import {
  expenseValue,
  freelanceValue,
  grossOf,
  salaryDocKind,
  salaryDocPeriod,
  salaryValue,
  type SalaryMaterial,
} from "./income-history-rules.js";

export interface IncomeHistoryDeps {
  db: Database.Database;
  rules: CostRulesRepo;
}

const RENT_LABEL = "住居";

function yearsBetween(from: number, to: number): number[] {
  const out: number[] = [];
  for (let y = from; y <= to; y++) out.push(y);
  return out;
}

function emptySalary(): SalaryMaterial {
  return { withholdingTotal: null, payslipTotal: 0, payslipMonths: 0, bonusTotal: 0 };
}

/** 給与系書類を年ごとの材料にまとめる */
function collectSalary(db: Database.Database): Map<number, SalaryMaterial> {
  const rows = db.prepare(`SELECT id, doc_type, date, amount, fields FROM scanned_documents
    WHERE ocr_status IN ('done','manual')`).all() as
    { id: number; doc_type: string | null; date: string | null; amount: number | null; fields: string | null }[];
  const byYear = new Map<number, SalaryMaterial>();
  const payslipMonths = new Map<number, Set<string>>();
  const get = (y: number) => {
    let m = byYear.get(y);
    if (!m) { m = emptySalary(); byYear.set(y, m); }
    return m;
  };
  for (const r of rows) {
    const kind = salaryDocKind(r.doc_type);
    if (!kind) continue;
    const fields = parseDocumentFields(r.fields);
    const period = salaryDocPeriod(kind, r.date, fields);
    if (!period) continue;
    const gross = grossOf(r.amount, fields);
    if (gross == null) continue;
    const m = get(period.year);
    if (kind === "withholding_slip") {
      m.withholdingTotal = (m.withholdingTotal ?? 0) + gross;
      continue;
    }
    if (kind === "bonus_slip") { m.bonusTotal += gross; continue; }
    m.payslipTotal += gross;
    let months = payslipMonths.get(period.year);
    if (!months) { months = new Set(); payslipMonths.set(period.year, months); }
    // 月が読めない明細は 1 枚を 1 か月として数える (同じ月の重複は月が読める場合だけ寄せる)
    months.add(period.month != null ? String(period.month) : `doc:${r.id}`);
    m.payslipMonths = months.size;
  }
  return byYear;
}

function collectInvoiceNet(db: Database.Database): Map<number, number> {
  const rows = db.prepare(`SELECT substr(issued_at, 1, 4) AS y, SUM(amount - withholding_tax) AS net FROM invoices
    WHERE status NOT IN ('draft','cancelled') GROUP BY y`).all() as { y: string; net: number }[];
  return new Map(rows.map((r) => [Number(r.y), r.net]));
}

function collectStatementSales(db: Database.Database): Map<number, number> {
  const rows = db.prepare(`SELECT year, amount FROM financial_statements
    WHERE section = 'pl' AND source <> 'computed' AND amount IS NOT NULL
      AND label IN ('売上 (収入) 金額', '売上高', '売上', '純売上高')
    ORDER BY (label = '売上 (収入) 金額') DESC, display_order, id`).all() as
    { year: number; amount: number }[];
  const out = new Map<number, number>();
  for (const r of rows) if (!out.has(r.year)) out.set(r.year, r.amount);
  return out;
}

interface ExpenseMaterial { totals: Partial<Record<ExpenseSeries, number>>; months: Set<string> }

function collectExpenses(deps: IncomeHistoryDeps, from: number, to: number): Map<number, ExpenseMaterial> {
  const rows = deps.db.prepare(`SELECT date, payee, description, amount_out, source FROM transactions
    WHERE is_transfer = 0 AND amount_out > 0 AND currency = 'JPY' AND date >= ? AND date <= ?`)
    .iterate(`${from}-01-01`, `${to}-12-31`) as Iterable<{
      date: string; payee: string | null; description: string; amount_out: number; source: string;
    }>;
  const rules = deps.rules.list();
  const matches = new Map<string, "utilities" | "rent" | null>();
  const byYear = new Map<number, ExpenseMaterial>();
  for (const t of rows) {
    if (!isIsoDate(t.date)) continue;
    const year = Number(t.date.slice(0, 4));
    let m = byYear.get(year);
    if (!m) {
      m = { totals: {}, months: new Set() };
      byYear.set(year, m);
    }
    m.months.add(t.date.slice(0, 7));
    const payee = normalizePayee(t.payee) || normalizePayee(t.description);
    let category = matches.get(payee);
    if (category === undefined) {
      const rule = payee ? matchRule(rules, payee) : null;
      category = rule?.utility ? "utilities" : rule?.label === RENT_LABEL ? "rent" : null;
      matches.set(payee, category);
    }
    const series = category ?? (t.source === "credit-card" ? "card" : null);
    if (series) m.totals[series] = (m.totals[series] ?? 0) + t.amount_out;
  }
  return byYear;
}

/** 2011 年 (INCOME_HISTORY_FROM_YEAR) から anchor の年までの年次の値 */
export function buildIncomeHistory(deps: IncomeHistoryDeps, anchor: string): IncomeHistoryView {
  const to = Number(anchor.slice(0, 4));
  const from = INCOME_HISTORY_FROM_YEAR;
  const salary = collectSalary(deps.db);
  const invoices = collectInvoiceNet(deps.db);
  const sales = collectStatementSales(deps.db);
  const expenses = collectExpenses(deps, from, to);

  const years: HistoryYear[] = yearsBetween(from, to).map((year) => {
    const e = expenses.get(year);
    const months = e?.months.size ?? 0;
    return {
      year,
      expense_months: months,
      values: {
        salary: salaryValue(salary.get(year) ?? emptySalary()),
        freelance: freelanceValue(invoices.get(year) ?? null, sales.get(year) ?? null),
        utilities: expenseValue(e?.totals.utilities ?? null, months),
        rent: expenseValue(e?.totals.rent ?? null, months),
        card: expenseValue(e?.totals.card ?? null, months),
      },
    };
  });
  return { from, to, years };
}
