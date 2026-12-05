import { useState } from "react";
import {
  EXPENSE_SERIES,
  INCOME_SERIES,
  SERIES_LABEL,
  type HistorySeries,
  type HistoryYear,
} from "../../../../src/shared/income-history";
import { SERIES_COLOR_VAR, manYen, yen } from "./series-style";

/**
 * 年ごとに 「収入」 と 「支出」 の 2 本の積み上げ棒を並べる (1 軸、 円)。
 * 概算 (年換算) の区切りは薄く塗り、 年の下に ≈ を付ける。 データの無い系列は描かない。
 * @implements SPEC-INCOME-HISTORY-004 (spec/feature/income-history.md)
 */

const H = 260;
const PAD = { top: 12, right: 8, bottom: 34, left: 68 };
const BAR = 9;
const GAP = 2;
const GROUP = 34;

function niceMax(v: number): number {
  if (v <= 0) return 1_000_000;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function isEstimated(y: HistoryYear): boolean {
  return [...INCOME_SERIES, ...EXPENSE_SERIES].some((s) => y.values[s].amount != null && y.values[s].estimated);
}

export function IncomeHistoryChart({ years }: { years: HistoryYear[] }) {
  const [hover, setHover] = useState<number | null>(null);
  let low = 0;
  let high = 0;
  for (const year of years) {
    for (const series of [INCOME_SERIES, EXPENSE_SERIES]) {
      let positive = 0;
      let negative = 0;
      for (const key of series) {
        const amount = year.values[key].amount ?? 0;
        positive += Math.max(amount, 0);
        negative += Math.min(amount, 0);
      }
      low = Math.min(low, negative);
      high = Math.max(high, positive);
    }
  }
  const step = niceMax((high - low) / 4);
  const firstTick = Math.floor(low / step);
  const lastTick = Math.max(Math.ceil(high / step), low === 0 && high === 0 ? 4 : 0);
  const min = firstTick * step;
  const max = lastTick * step;
  const plotH = H - PAD.top - PAD.bottom;
  const width = PAD.left + PAD.right + years.length * GROUP;
  const yOf = (v: number) => PAD.top + ((max - v) / (max - min)) * plotH;
  const ticks = Array.from({ length: lastTick - firstTick + 1 }, (_, i) => (firstTick + i) * step);

  const stack = (y: HistoryYear, series: readonly HistorySeries[], x: number) => {
    let positive = 0;
    let negative = 0;
    return series.map((s) => {
      const amount = y.values[s].amount ?? 0;
      if (amount === 0) return null;
      const start = amount > 0 ? positive : negative;
      const end = start + amount;
      if (amount > 0) positive = end;
      else negative = end;
      const top = yOf(Math.max(start, end));
      const height = yOf(Math.min(start, end)) - top;
      return (
        <rect key={s} x={x} y={top} width={BAR} height={height}
          stroke="var(--c-bg)" strokeWidth={Math.min(0.75, height / 2)}
          fill={`var(${SERIES_COLOR_VAR[s]})`} opacity={y.values[s].estimated ? 0.5 : 1} />
      );
    });
  };

  const hovered = hover == null ? null : years[hover];

  return (
    <div className="income-history-chart">
      <div className="income-history-plot">
        <svg width={width} height={H} role="img" aria-label="年ごとの収入と支出の積み上げ棒グラフ">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={yOf(t)} y2={yOf(t)}
                stroke={t === 0 ? "var(--c-subtle)" : "var(--ih-grid)"} strokeWidth={1} />
              <text x={PAD.left - 6} y={yOf(t) + 4} textAnchor="end" fontSize={10} fill="var(--ih-text-secondary)">{manYen(t)}</text>
            </g>
          ))}
          {years.map((y, i) => {
            const gx = PAD.left + i * GROUP + (GROUP - (BAR * 2 + GAP)) / 2;
            return (
              <g key={y.year} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                <rect x={PAD.left + i * GROUP} y={PAD.top} width={GROUP} height={plotH} fill={hover === i ? "var(--ih-hover)" : "transparent"} />
                {stack(y, INCOME_SERIES, gx)}
                {stack(y, EXPENSE_SERIES, gx + BAR + GAP)}
                <text x={PAD.left + i * GROUP + GROUP / 2} y={H - PAD.bottom + 14} textAnchor="middle" fontSize={10} fill="var(--ih-text-secondary)">
                  {y.year}
                </text>
                {isEstimated(y) && (
                  <text x={PAD.left + i * GROUP + GROUP / 2} y={H - PAD.bottom + 27} textAnchor="middle" fontSize={10} fill="var(--ih-text-secondary)">≈</text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {hovered && (
        <div className="income-history-tooltip" role="status">
          <b>{hovered.year} 年</b>
          {[...INCOME_SERIES, ...EXPENSE_SERIES].map((s) => {
            const v = hovered.values[s];
            return (
              <div key={s} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <span aria-hidden style={{ width: 8, height: 8, borderRadius: 2, background: `var(${SERIES_COLOR_VAR[s]})`, display: "inline-block" }} />
                <span>{SERIES_LABEL[s]}</span>
                <span style={{ marginLeft: "auto" }}>{yen(v.amount)}{v.estimated ? " (概算)" : ""}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
