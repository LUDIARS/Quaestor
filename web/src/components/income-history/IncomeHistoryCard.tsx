import { useEffect, useState } from "react";
import {
  EXPENSE_SERIES,
  INCOME_HISTORY_FROM_YEAR,
  INCOME_SERIES,
  SERIES_LABEL,
  type IncomeHistoryView,
} from "../../../../src/shared/income-history";
import { IncomeHistoryChart } from "./IncomeHistoryChart";
import { SERIES_COLOR_VAR, yen } from "./series-style";
import "./income-history.css";

/**
 * 家計分析ページの 「年ごとの収入と支出」 カード (グラフ + 凡例 + 表)。 値はサーバーの計算をそのまま出す。
 * @implements SPEC-INCOME-HISTORY-004 (spec/feature/income-history.md)
 */
export function IncomeHistoryCard() {
  const [data, setData] = useState<IncomeHistoryView | null>(null);
  const [failed, setFailed] = useState(false);
  const [showTable, setShowTable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/v1/household/income-history", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load income history");
        return await response.json() as IncomeHistoryView;
      })
      .then((history) => { if (!controller.signal.aborted) setData(history); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);

  const all = [...INCOME_SERIES, ...EXPENSE_SERIES];
  return (
    <section className="income-history" aria-label="年ごとの収入と支出">
      <h3>年ごとの収入と支出 ({data?.from ?? INCOME_HISTORY_FROM_YEAR}〜{data?.to})</h3>
      {failed && <p className="error" role="alert">年ごとの収入と支出を読み込めませんでした。</p>}
      {!failed && !data && <p role="status">読み込み中…</p>}
      {data && (
        <>
          <div className="income-history-legend">
            <span>左の棒 = 収入:</span>
            {INCOME_SERIES.map((s) => <span key={s}><span className="swatch" style={{ background: `var(${SERIES_COLOR_VAR[s]})` }} />{SERIES_LABEL[s]}</span>)}
            <span>右の棒 = 支出:</span>
            {EXPENSE_SERIES.map((s) => <span key={s}><span className="swatch" style={{ background: `var(${SERIES_COLOR_VAR[s]})` }} />{SERIES_LABEL[s]}</span>)}
          </div>
          <IncomeHistoryChart years={data.years} />
          <p style={{ fontSize: 12 }}>
            ≈ と薄い色は概算です。 給与は源泉徴収票、 無い年は給与・賞与明細から、
            フリーランスは請求書 (請求額 − 源泉徴収)、 無い年は決算書の売上です。 クレカは光熱費・家賃を除いた利用額です。
            記録の無い年・項目は空けています。
          </p>
          <button type="button" aria-expanded={showTable} onClick={() => setShowTable((v) => !v)}>{showTable ? "表を閉じる" : "表で見る"}</button>
          {showTable && (
            <table>
              <thead><tr><th>年</th>{all.map((s) => <th key={s}>{SERIES_LABEL[s]}</th>)}</tr></thead>
              <tbody>
                {data.years.map((y) => (
                  <tr key={y.year}>
                    <th>{y.year}</th>
                    {all.map((s) => {
                      const v = y.values[s];
                      return <td key={s} style={{ textAlign: "right" }} title={v.basis ?? undefined}>{yen(v.amount)}{v.estimated ? " ≈" : ""}</td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
