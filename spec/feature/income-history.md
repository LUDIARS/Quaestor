# 年ごとの収入と支出 (income-history)

2011 年から現在までの給与・フリーランス収入と、光熱費・家賃・クレジットカード利用額を年単位で比較する。

## SPEC-INCOME-HISTORY-001 — 契約

- `src/shared/income-history.ts`。 2011 年 (`INCOME_HISTORY_FROM_YEAR`) から今年までの年ごとに、
  系列 給与 / フリーランス (収入) と 光熱費 / 家賃 / クレカ (支出) の値 `{amount, estimated, basis}` を返す。
- `amount=null` は記録が無い。 推測で埋めない。

## SPEC-INCOME-HISTORY-002 — 計算規則 (概算)

- 給与: 源泉徴収票 (書類スキャン) の支払金額があればそれ。 1〜3 月付の源泉徴収票は前年分とみなす。
- 給与系書類の年 (と月) は書類の項目を優先する: 給与・賞与明細は支給期間 `pay_period`、 源泉徴収票は対象年 `tax_year`。 和暦 (昭和・平成・令和、 元年) と西暦を読む。 項目が読めないときだけ書類の日付を使い、 どちらも無い書類は数えない。
  無ければ給与明細の額面 (項目 `gross_pay`、 無ければ主な金額) を明細のある月数で 12 か月換算し、 賞与明細を足す (概算)。
- フリーランス: 請求書 (下書き・取消を除く) の 請求額 − 源泉徴収 を発行年で合計。 無い年は取込済みまたは手入力の決算書 (financial_statements pl) の売上。
- 支出: 円建ての出金 (振替を除く) が記録された月数が 12 未満の年は 12 か月換算 (概算)。 該当する出金が無い系列は null。
- 実装は `src/services/household/income-history-rules.ts` (純関数)。

## SPEC-INCOME-HISTORY-003 — 材料と API

- `GET /v1/household/income-history`。 実装は `src/services/household/income-history.ts`。 家計 API と同じアクセス範囲で、応答に `Cache-Control: no-store` を付ける。
- 支出は取引 1 件を排他的に 1 系列へ: cost_rules の utility あり = 光熱費 / label 「住居」 = 家賃 /
  それ以外で `source = 'credit-card'` = クレカ。 どれにも当たらない出金 (銀行の引落し等) は載せない。

## SPEC-INCOME-HISTORY-004 — 画面

- 家計分析ページの先頭に 「年ごとの収入と支出」。 年ごとに収入と支出の 2 本の積み上げ棒 (1 軸・円)。
  概算は薄い色 + 年の下に ≈。 凡例・ホバーの内訳・表 (「表で見る」) を持つ。
- 負の金額は同じ軸の 0 より下に描く。 実装は `web/src/components/income-history/`。 色は暗色テーマ用の dataviz 参照パレットの 1〜5 番。

## 実装の置き場所

| 条項 | 実装 | テスト |
| --- | --- | --- |
| 001 | `src/shared/income-history.ts` | `tests/income-history.test.ts` |
| 002 | `src/services/household/income-history-rules.ts` | `tests/income-history.test.ts` |
| 003 | `src/services/household/income-history.ts`、 `src/api/household.ts`、 `src/app.ts` | `tests/income-history.test.ts` |
| 004 | `web/src/components/income-history/*`、 `web/src/pages/HouseholdAnalysis.tsx` | — |
