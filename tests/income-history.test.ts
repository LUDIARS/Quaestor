import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { buildApp } from "../src/app.js";
import type { IncomeHistoryView } from "../src/shared/income-history.js";
import {
  expenseValue,
  freelanceValue,
  grossOf,
  parsePeriod,
  salaryDocKind,
  salaryDocPeriod,
  salaryValue,
  withholdingSlipYear,
} from "../src/services/household/income-history-rules.js";

describe("income-history rules (SPEC-INCOME-HISTORY-002)", () => {
  it("給与系書類の種類を判定する", () => {
    expect(salaryDocKind("給与所得の源泉徴収票")).toBe("withholding_slip");
    expect(salaryDocKind("賞与明細書")).toBe("bonus_slip");
    expect(salaryDocKind("給与明細")).toBe("payslip");
    expect(salaryDocKind("検収書")).toBeNull();
    expect(salaryDocKind("源泉徴収税額明細")).toBeNull();
    expect(salaryDocKind("退職所得の源泉徴収票")).toBeNull();
    expect(salaryDocKind(null)).toBeNull();
  });

  it("1〜3 月付の源泉徴収票は前年分", () => {
    expect(withholdingSlipYear("2020-01-20")).toBe(2019);
    expect(withholdingSlipYear("2020-12-10")).toBe(2020);
  });

  it("源泉徴収票を優先し、 無ければ給与明細を年換算する", () => {
    expect(salaryValue({ withholdingTotal: 5_000_000, payslipTotal: 100, payslipMonths: 1, bonusTotal: 0 }))
      .toEqual({ amount: 5_000_000, estimated: false, basis: "源泉徴収票" });
    const v = salaryValue({ withholdingTotal: null, payslipTotal: 900_000, payslipMonths: 3, bonusTotal: 500_000 });
    expect(v.amount).toBe(3_600_000 + 500_000);
    expect(v.estimated).toBe(true);
    expect(salaryValue({ withholdingTotal: null, payslipTotal: 0, payslipMonths: 0, bonusTotal: 0 }).amount).toBeNull();
  });

  it("フリーランスは請求書、 無ければ決算書の売上", () => {
    expect(freelanceValue(1_000, 2_000).amount).toBe(1_000);
    expect(freelanceValue(null, 2_000).amount).toBe(2_000);
    expect(freelanceValue(null, null).amount).toBeNull();
  });

  it("支出は月数で年換算し、 0 か月は null", () => {
    expect(expenseValue(60_000, 6)).toEqual({ amount: 120_000, estimated: true, basis: "取引 6 か月を年換算" });
    expect(expenseValue(120_000, 12).estimated).toBe(false);
    expect(expenseValue(0, 0).amount).toBeNull();
    expect(expenseValue(null, 6).amount).toBeNull();
  });

  it("和暦・西暦の期間から年と月を読む", () => {
    expect(parsePeriod("平成27年4月分")).toEqual({ year: 2015, month: 4 });
    expect(parsePeriod("平成２３年１２月分 給与")).toEqual({ year: 2011, month: 12 });
    expect(parsePeriod("令和元年分")).toEqual({ year: 2019, month: null });
    expect(parsePeriod("2016年3月")).toEqual({ year: 2016, month: 3 });
    expect(parsePeriod("不明")).toBeNull();
    expect(parsePeriod(null)).toBeNull();
  });

  it("給与系書類の年は項目を優先し、 無ければ日付から", () => {
    expect(salaryDocPeriod("payslip", null, [{ key: "pay_period", value: "平成26年7月分" }])).toEqual({ year: 2014, month: 7 });
    expect(salaryDocPeriod("withholding_slip", null, [{ key: "tax_year", value: "平成25年分" }])).toEqual({ year: 2013, month: null });
    expect(salaryDocPeriod("withholding_slip", "2020-01-20", [])).toEqual({ year: 2019, month: null });
    expect(salaryDocPeriod("bonus_slip", "2018-12-10", [])).toEqual({ year: 2018, month: 12 });
    expect(salaryDocPeriod("payslip", null, [])).toBeNull();
  });

  it("額面は gross_pay を優先する", () => {
    expect(grossOf(250_000, [{ key: "gross_pay", value: "¥312,000" }])).toBe(312_000);
    expect(grossOf(250_000, [])).toBe(250_000);
    expect(grossOf(null, [{ key: "payment_amount", value: "4,800,000" }])).toBe(4_800_000);
    expect(grossOf(250_000, [{ key: "gross_pay", value: "¥" }])).toBe(250_000);
  });
});

describe("GET /v1/household/income-history (SPEC-INCOME-HISTORY-001, 003)", () => {
  it("集計対象と欠損値を区別し、応答をキャッシュさせない", async () => {
    const db = new Database(":memory:");
    try {
      const app = buildApp({ db });
      db.exec(`
        INSERT INTO scanned_documents (id, captured_at, ocr_status, doc_type, date, amount, created_at, updated_at)
        VALUES ('slip', 0, 'done', '給与所得の源泉徴収票', '2021-01-20', 1200000, 0, 0);
        INSERT INTO financial_statements (year, section, label, amount, display_order, source, created_at, updated_at)
        VALUES (2019, 'pl', '売上原価', 900, 0, 'manual', 0, 0),
               (2019, 'pl', '売上 (収入) 金額', 2000, 1, 'imported', 0, 0),
               (2020, 'pl', '売上高', 4000, 0, 'manual', 0, 0),
               (2021, 'pl', '売上 (収入) 金額', 0, 1, 'computed', 0, 0);
        INSERT INTO invoices (issued_at, client, work_summary, amount, withholding_tax, status, created_at, updated_at)
        VALUES ('2020-01-01', 'test', 'test', -100, 0, 'sent', 0, 0),
               ('2020-02-01', 'test', 'test', 300, 0, 'draft', 0, 0),
               ('2020-03-01', 'test', 'test', 400, 0, 'cancelled', 0, 0);
        INSERT INTO transactions (id, date, description, source, amount_in, amount_out, is_transfer, created_at, updated_at)
        VALUES ('utility', '2020-01-12', '電気料金', 'credit-card', NULL, 1200, 0, 0, 0),
               ('other', '2020-02-12', 'その他', 'bank', NULL, 500, 0, 0, 0),
               ('deposit', '2020-03-12', '入金', 'bank', 5000, NULL, 0, 0, 0),
               ('transfer', '2020-04-12', '振替', 'bank', NULL, 5000, 1, 0, 0);
      `);
      const response = await app.request("/v1/household/income-history");
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const history = await response.json() as IncomeHistoryView;
      expect(history.from).toBe(2011);
      expect(history.years.map(({ year }) => year)).toEqual(
        Array.from({ length: history.to - 2011 + 1 }, (_, i) => 2011 + i),
      );
      expect(history.years.find(({ year }) => year === 2019)?.values.freelance.amount).toBe(2000);
      expect(history.years.find(({ year }) => year === 2021)?.values.freelance.amount).toBeNull();
      expect(history.years.find(({ year }) => year === 2020)).toMatchObject({
        expense_months: 2,
        values: {
          salary: { amount: 1_200_000, estimated: false },
          freelance: { amount: -100, estimated: false },
          utilities: { amount: 7_200, estimated: true },
          rent: { amount: null },
          card: { amount: null },
        },
      });
    } finally {
      db.close();
    }
  });
});
