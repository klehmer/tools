import { useMemo, useState } from "react";
import { formatCurrency, formatCurrencyCents } from "../services/api";
import type { SpendingTransaction } from "../types";

type Grain = "week" | "month";

const BAR = "#257de0";

interface Period {
  key: string;
  start: Date;
  /** Last day of the period that falls inside the selected range. */
  end: Date;
  label: string;
  longLabel: string;
  total: number;
  count: number;
  /** The range starts or ends partway through this week or month. */
  partial: boolean;
}

const day = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00`);
const fmt = (d: Date, opts: Intl.DateTimeFormatOptions) => d.toLocaleDateString("en-US", opts);
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

function periodStart(d: Date, grain: Grain): Date {
  if (grain === "month") return new Date(d.getFullYear(), d.getMonth(), 1);
  return addDays(d, -((d.getDay() + 6) % 7)); // Monday
}

function buildPeriods(txns: SpendingTransaction[], startIso: string, endIso: string, grain: Grain): Period[] {
  const rangeStart = day(startIso);
  const rangeEnd = day(endIso);
  const periods: Period[] = [];
  for (let s = periodStart(rangeStart, grain); s <= rangeEnd; ) {
    const next = grain === "month" ? new Date(s.getFullYear(), s.getMonth() + 1, 1) : addDays(s, 7);
    const fullEnd = addDays(next, -1);
    const from = s < rangeStart ? rangeStart : s;
    const to = fullEnd > rangeEnd ? rangeEnd : fullEnd;
    periods.push({
      key: `${s.getFullYear()}-${s.getMonth()}-${s.getDate()}`,
      start: from,
      end: to,
      label:
        grain === "month"
          ? fmt(s, { month: "short" }) + (s.getMonth() === 0 ? ` ${fmt(s, { year: "2-digit" })}` : "")
          : fmt(s, { month: "short", day: "numeric" }),
      longLabel:
        grain === "month"
          ? fmt(s, { month: "long", year: "numeric" })
          : `Week of ${fmt(s, { month: "short", day: "numeric", year: "numeric" })}`,
      total: 0,
      count: 0,
      partial: s < rangeStart || fullEnd > rangeEnd,
    });
    s = next;
  }
  const index = new Map(periods.map((p, i) => [p.key, i]));
  for (const t of txns) {
    const s = periodStart(day(t.date), grain);
    const i = index.get(`${s.getFullYear()}-${s.getMonth()}-${s.getDate()}`);
    if (i === undefined) continue;
    periods[i].total += t.amount;
    periods[i].count += 1;
  }
  return periods;
}

/** A "nice" step so the axis has 3–5 round gridlines. */
function niceStep(span: number): number {
  const rough = span / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(rough, 1))));
  const unit = rough / pow;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * pow;
}

const axisLabel = (v: number) =>
  Math.abs(v) >= 1000 ? `${v < 0 ? "−" : ""}$${Math.abs(v) / 1000}k` : `${v < 0 ? "−" : ""}$${Math.abs(v)}`;

/**
 * Net spending (purchases minus refunds) per week or month across the
 * selected range. Follows the page's category, account and search filters.
 */
export function SpendingTrend({
  transactions,
  start,
  end,
  filtered,
}: {
  transactions: SpendingTransaction[];
  start: string;
  end: string;
  filtered: boolean;
}) {
  const days = Math.round((day(end).getTime() - day(start).getTime()) / 86400000) + 1;
  const [choice, setChoice] = useState<Grain | null>(null);
  const grain: Grain = choice ?? (days > 75 ? "month" : "week");
  const [hover, setHover] = useState<number | null>(null);
  const periods = useMemo(
    () => buildPeriods(transactions, start, end, grain),
    [transactions, start, end, grain]
  );
  if (periods.length === 0) return null;

  const whole = periods.filter((p) => !p.partial);
  const basis = whole.length > 0 ? whole : periods;
  const average = basis.reduce((sum, p) => sum + p.total, 0) / basis.length;
  const highest = periods.reduce((a, b) => (b.total > a.total ? b : a));

  // Geometry
  const W = 960;
  const H = 240;
  const left = 52;
  const right = 8;
  const top = 12;
  const bottom = 26;
  const hi = Math.max(0, ...periods.map((p) => p.total));
  const lo = Math.min(0, ...periods.map((p) => p.total));
  const step = niceStep(hi - lo || 1);
  const yMax = Math.max(step, Math.ceil(hi / step) * step);
  const yMin = Math.floor(lo / step) * step;
  const y = (v: number) => top + ((yMax - v) / (yMax - yMin)) * (H - top - bottom);
  const slot = (W - left - right) / periods.length;
  const barW = Math.max(2, Math.min(56, slot - 2)); // at least a 2px gap between bars
  const ticks: number[] = [];
  for (let v = yMin; v <= yMax + step / 2; v += step) ticks.push(v);
  const labelEvery = Math.ceil(periods.length / 13);
  const shown = hover !== null ? periods[hover] : null;

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Spending by {grain}
            {filtered && <span className="ml-2 font-normal normal-case text-slate-400">filtered</span>}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {shown ? (
              <>
                <span className="font-medium text-slate-800">{shown.longLabel}</span>:{" "}
                <span className="tabular-nums text-slate-800">{formatCurrencyCents(shown.total)}</span> ·{" "}
                {shown.count} transaction{shown.count === 1 ? "" : "s"}
                {shown.partial &&
                  ` · partial (${fmt(shown.start, { month: "short", day: "numeric" })} – ${fmt(shown.end, {
                    month: "short",
                    day: "numeric",
                  })})`}
              </>
            ) : (
              <>
                Average {formatCurrency(average)} per {grain}
                {whole.length > 0 && whole.length < periods.length ? ` over ${whole.length} full ${grain}s` : ""} ·
                highest {highest.longLabel} at {formatCurrency(highest.total)}. Refunds are subtracted.
              </>
            )}
          </div>
        </div>
        <div className="flex overflow-hidden rounded-md border border-slate-300 text-xs">
          {(["week", "month"] as Grain[]).map((g) => (
            <button
              key={g}
              onClick={() => setChoice(g)}
              aria-pressed={grain === g}
              className={`px-2.5 py-1 ${
                grain === g ? "bg-slate-800 text-white" : "bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              By {g}
            </button>
          ))}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-3 w-full"
        role="img"
        aria-label={`Bar chart of spending by ${grain}. ${periods
          .map((p) => `${p.longLabel} ${formatCurrency(p.total)}`)
          .join(", ")}.`}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((v) => (
          <g key={v}>
            <line x1={left} x2={W - right} y1={y(v)} y2={y(v)} stroke={v === 0 ? "#94a3b8" : "#e2e8f0"} strokeWidth={1} />
            <text x={left - 8} y={y(v) + 4} textAnchor="end" fontSize={11} fill="#64748b">
              {axisLabel(v)}
            </text>
          </g>
        ))}
        {periods.map((p, i) => {
          const x = left + i * slot + (slot - barW) / 2;
          const h = Math.abs(y(p.total) - y(0));
          const r = Math.min(4, barW / 2, h);
          const yTop = p.total >= 0 ? y(p.total) : y(0);
          // Rounded at the data end, square on the baseline.
          const path =
            p.total >= 0
              ? `M${x},${yTop + h} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${yTop + h} Z`
              : `M${x},${yTop} V${yTop + h - r} Q${x},${yTop + h} ${x + r},${yTop + h} H${x + barW - r} Q${x + barW},${yTop + h} ${x + barW},${yTop + h - r} V${yTop} Z`;
          return (
            <g key={p.key}>
              {h > 0 && (
                <path d={path} fill={BAR} opacity={(hover !== null && hover !== i ? 0.45 : 1) * (p.partial ? 0.6 : 1)} />
              )}
              {i % labelEvery === 0 && (
                <text x={left + i * slot + slot / 2} y={H - 8} textAnchor="middle" fontSize={11} fill="#64748b">
                  {p.label}
                </text>
              )}
              {/* Full-height hit area so thin or empty bars are still hoverable. */}
              <rect x={left + i * slot} y={top} width={slot} height={H - top - bottom} fill="transparent" onMouseEnter={() => setHover(i)}>
                <title>{`${p.longLabel}: ${formatCurrencyCents(p.total)} (${p.count} transactions)`}</title>
              </rect>
            </g>
          );
        })}
      </svg>

      <details className="mt-1 text-xs text-slate-500">
        <summary className="cursor-pointer hover:text-slate-700">Show as table</summary>
        <table className="mt-2 w-full max-w-md text-sm">
          <thead>
            <tr className="border-b border-slate-100 text-xs uppercase tracking-wide text-slate-400">
              <th className="py-1 text-left font-medium">{grain === "month" ? "Month" : "Week"}</th>
              <th className="py-1 text-right font-medium">Transactions</th>
              <th className="py-1 text-right font-medium">Spending</th>
            </tr>
          </thead>
          <tbody>
            {periods.map((p) => (
              <tr key={p.key} className="border-t border-slate-50">
                <td className="py-1 text-slate-700">
                  {p.longLabel}
                  {p.partial && <span className="ml-1 text-slate-400">(partial)</span>}
                </td>
                <td className="py-1 text-right tabular-nums text-slate-600">{p.count}</td>
                <td className="py-1 text-right tabular-nums text-slate-900">{formatCurrencyCents(p.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
