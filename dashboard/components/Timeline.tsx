"use client";

import { useMemo, useState } from "react";
import { SOURCES, formatDate, plural, sourceColor, sourceLabel } from "@/lib/format";

export type WeekRow = { week: string; source: string; n: number };

const RANGES = [
  { id: "13", label: "3 месяца", weeks: 13 },
  { id: "52", label: "Год", weeks: 52 },
  { id: "all", label: "Всё время", weeks: 0 },
] as const;

const W = 820;
const H = 250;
const PAD = { top: 12, right: 8, bottom: 26, left: 34 };
const WEEK_MS = 7 * 86_400_000;

const mondayOf = (date: Date) => {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.getTime();
};
const shortDate = (ms: number) => new Date(ms).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", timeZone: "UTC" });

// Порядок рядов фиксирован порядком источников, а не их размером: цвет закреплён за источником.
const sourceOrder = (source: string) => SOURCES[source]?.slot ?? 99;

export default function Timeline({ rows }: { rows: WeekRow[] }) {
  const [range, setRange] = useState<(typeof RANGES)[number]["id"]>("13");
  const [hover, setHover] = useState<number | null>(null);

  const model = useMemo(() => {
    const byWeek = new Map<number, Map<string, number>>();
    for (const row of rows) {
      const week = Date.parse(`${row.week}T00:00:00Z`);
      if (!byWeek.has(week)) byWeek.set(week, new Map());
      byWeek.get(week)!.set(row.source, row.n);
    }
    const last = mondayOf(new Date());
    const weeksWanted = RANGES.find((r) => r.id === range)!.weeks;
    const earliest = byWeek.size ? Math.min(...byWeek.keys()) : last;
    // «Всё время» ограничено пятью годами, чтобы столбцы оставались различимыми.
    const first = weeksWanted ? last - (weeksWanted - 1) * WEEK_MS : Math.max(earliest, last - 259 * WEEK_MS);

    const weeks: { start: number; parts: { source: string; n: number }[]; total: number }[] = [];
    const totals = new Map<string, number>();
    for (let start = first; start <= last; start += WEEK_MS) {
      const parts = [...(byWeek.get(start) ?? new Map<string, number>())]
        .map(([source, n]) => ({ source, n }))
        .sort((a, b) => sourceOrder(a.source) - sourceOrder(b.source));
      for (const part of parts) totals.set(part.source, (totals.get(part.source) ?? 0) + part.n);
      weeks.push({ start, parts, total: parts.reduce((sum, part) => sum + part.n, 0) });
    }
    const max = Math.max(1, ...weeks.map((week) => week.total));
    const step = max <= 4 ? 1 : Math.ceil(max / 4);
    const top = Math.ceil(max / step) * step;
    const sources = [...totals.keys()].sort((a, b) => sourceOrder(a) - sourceOrder(b));
    return { weeks, totals, sources, top, step, total: weeks.reduce((sum, week) => sum + week.total, 0) };
  }, [rows, range]);

  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = plotW / model.weeks.length;
  const barW = Math.max(2, Math.min(28, slot - 4));
  const y = (value: number) => PAD.top + plotH - (value / model.top) * plotH;
  const labelEvery = Math.max(1, Math.ceil(model.weeks.length / 8));
  const hovered = hover === null ? null : model.weeks[hover];

  return (
    <section className="plain" aria-label="Записи по неделям">
      <div className="chart-head">
        <div>
          <h2 style={{ margin: 0 }}>Записи по неделям</h2>
          <p className="muted small" style={{ margin: 0 }}>
            {plural(model.total, "запись", "записи", "записей")} за период, по дате последней активности
          </p>
        </div>
        <div className="seg" role="group" aria-label="Период">
          {RANGES.map((r) => (
            <button key={r.id} type="button" aria-pressed={range === r.id} onClick={() => { setRange(r.id); setHover(null); }}>
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {model.total === 0 ? (
        <p className="empty">За этот период записей нет.</p>
      ) : (
        <>
          <ul className="legend">
            {model.sources.map((source) => (
              <li key={source}>
                <span className="dot" style={{ background: sourceColor(source) }} />
                {sourceLabel(source)} <span className="muted">{model.totals.get(source)}</span>
              </li>
            ))}
          </ul>
          <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img"
            aria-label={`Столбчатая диаграмма: число записей по неделям и источникам, всего ${model.total}`}>
            {Array.from({ length: model.top / model.step + 1 }, (_, i) => i * model.step).map((tick) => (
              <g key={tick}>
                <line className="gridline" x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
                <text x={PAD.left - 6} y={y(tick) + 4} textAnchor="end">{tick}</text>
              </g>
            ))}
            {model.weeks.map((week, i) => {
              const x = PAD.left + i * slot + (slot - barW) / 2;
              let acc = 0;
              return (
                <g key={week.start}>
                  {week.parts.map((part) => {
                    const yTop = y(acc + part.n);
                    // Зазор 2px между сегментами: их граница читается и без различения цвета.
                    const height = Math.max(1, y(acc) - yTop - (acc > 0 ? 2 : 0));
                    acc += part.n;
                    return <rect key={part.source} x={x} y={yTop} width={barW} height={height} rx={2} fill={sourceColor(part.source)} />;
                  })}
                  {i % labelEvery === 0 && (
                    <text x={PAD.left + i * slot + slot / 2} y={H - 8} textAnchor="middle">{shortDate(week.start)}</text>
                  )}
                  <rect className="hit" x={PAD.left + i * slot} y={PAD.top} width={slot} height={plotH} tabIndex={0}
                    aria-label={`Неделя с ${formatDate(new Date(week.start).toISOString())}: ${week.total}`}
                    onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(i)} onBlur={() => setHover(null)} />
                </g>
              );
            })}
          </svg>
          <p className="tip" aria-live="polite">
            {hovered
              ? <>Неделя с {formatDate(new Date(hovered.start).toISOString())}: <strong>{hovered.total}</strong>
                {hovered.parts.length > 0 && <span className="muted"> — {hovered.parts.map((p) => `${sourceLabel(p.source)} ${p.n}`).join(", ")}</span>}</>
              : <span className="muted">Наведите на столбец, чтобы увидеть неделю подробно.</span>}
          </p>
          <details>
            <summary>Показать таблицей</summary>
            <table>
              <thead>
                <tr>
                  <th>Неделя с</th>
                  {model.sources.map((source) => <th key={source} className="num">{sourceLabel(source)}</th>)}
                  <th className="num">Всего</th>
                </tr>
              </thead>
              <tbody>
                {model.weeks.filter((week) => week.total > 0).reverse().map((week) => (
                  <tr key={week.start}>
                    <td>{formatDate(new Date(week.start).toISOString())}</td>
                    {model.sources.map((source) => (
                      <td key={source} className="num">{week.parts.find((p) => p.source === source)?.n ?? 0}</td>
                    ))}
                    <td className="num">{week.total}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
    </section>
  );
}
