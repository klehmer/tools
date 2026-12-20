import { useState } from "react";
import { formatCurrencyCents } from "../services/api";
import type { SpendingBucket } from "../types";

// Categorical palette, used in this fixed order and never cycled. Categories
// beyond the eighth are folded into one neutral slice instead of getting a
// generated colour.
const SLICE_COLORS = [
  "#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647",
];
const FOLD_COLOR = "#94a3b8";
const MAX_SLICES = SLICE_COLORS.length;

interface Slice {
  key: string;
  label: string;
  total: number;
  color: string;
  /** Category keys in this slice: one, or several for the folded slice. */
  keys: string[];
}

function buildSlices(buckets: SpendingBucket[]): Slice[] {
  // Colour follows the category's place in the user's own order, so a
  // category keeps its colour when the period or the amounts change.
  const spent = buckets.filter((b) => b.total > 0);
  const bySize = [...spent].sort((a, b) => b.total - a.total);
  const shown = new Set(
    (bySize.length > MAX_SLICES ? bySize.slice(0, MAX_SLICES - 1) : bySize).map((b) => b.key)
  );
  const slices: Slice[] = spent
    .filter((b) => shown.has(b.key))
    .map((b, i) => ({
      key: b.key,
      label: b.label,
      total: b.total,
      color: SLICE_COLORS[i],
      keys: [b.key],
    }))
    .sort((a, b) => b.total - a.total);
  const folded = spent.filter((b) => !shown.has(b.key));
  if (folded.length > 0) {
    slices.push({
      key: "__smaller__",
      label: `${folded.length} smaller categories`,
      total: folded.reduce((sum, b) => sum + b.total, 0),
      color: FOLD_COLOR,
      keys: folded.map((b) => b.key),
    });
  }
  return slices;
}

function arcPath(cx: number, cy: number, r: number, start: number, end: number): string {
  // Angles in turns (0–1), starting at 12 o'clock, clockwise.
  const point = (turn: number) => {
    const a = turn * 2 * Math.PI - Math.PI / 2;
    return `${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`;
  };
  const large = end - start > 0.5 ? 1 : 0;
  return `M ${cx} ${cy} L ${point(start)} A ${r} ${r} 0 ${large} 1 ${point(end)} Z`;
}

/**
 * Spending by category as a pie, with a legend that doubles as the data
 * table (name, amount, share). Click a slice or legend row to filter the
 * page to that category.
 */
export function SpendingPie({
  buckets,
  selected,
  onToggle,
  onClear,
}: {
  buckets: SpendingBucket[];
  selected: Set<string>;
  onToggle: (keys: string[]) => void;
  onClear: () => void;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const slices = buildSlices(buckets);
  const total = slices.reduce((sum, s) => sum + s.total, 0);
  if (total <= 0) return null;

  const filtering = buckets.some((b) => selected.has(b.key));
  const isActive = (s: Slice) => !filtering || s.keys.some((k) => selected.has(k));
  const size = 220;
  const r = size / 2 - 4;
  let cursor = 0;

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          Spending by category
        </div>
        {filtering ? (
          <button
            onClick={onClear}
            className="rounded-md border border-indigo-300 bg-indigo-50 px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
          >
            Show all categories
          </button>
        ) : (
          <span className="text-xs text-slate-400">Click a category to filter; click it again to clear</span>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-8">
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          role="img"
          aria-label={`Pie chart of spending by category. ${slices
            .map((s) => `${s.label} ${((s.total / total) * 100).toFixed(0)}%`)
            .join(", ")}.`}
          className="shrink-0"
        >
          {slices.map((s) => {
            const start = cursor;
            const share = s.total / total;
            cursor += share;
            const dim = !isActive(s);
            const common = {
              fill: s.color,
              stroke: "#ffffff",
              strokeWidth: hovered === s.key ? 4 : 2, // surface-coloured gap between slices; wider on the hovered one
              opacity: dim ? 0.35 : 1,
              className: "cursor-pointer transition-opacity",
              onMouseEnter: () => setHovered(s.key),
              onMouseLeave: () => setHovered(null),
              onClick: () => onToggle(s.keys),
            };
            // A single 100% slice can't be drawn as an arc back to its own start.
            return share > 0.9999 ? (
              <circle key={s.key} cx={size / 2} cy={size / 2} r={r} {...common}>
                <title>{`${s.label}: ${formatCurrencyCents(s.total)} (100%)`}</title>
              </circle>
            ) : (
              <path key={s.key} d={arcPath(size / 2, size / 2, r, start, cursor)} {...common}>
                <title>{`${s.label}: ${formatCurrencyCents(s.total)} (${(share * 100).toFixed(1)}%)`}</title>
              </path>
            );
          })}
        </svg>

        <table className="min-w-[280px] flex-1 text-sm">
          <tbody>
            {slices.map((s) => {
              const dim = !isActive(s);
              return (
                <tr
                  key={s.key}
                  onMouseEnter={() => setHovered(s.key)}
                  onMouseLeave={() => setHovered(null)}
                  onClick={() => onToggle(s.keys)}
                  title={
                    filtering && isActive(s)
                      ? "Click to remove this category from the filter"
                      : "Click to filter the page to this category"
                  }
                  className={`cursor-pointer border-t border-slate-50 transition-opacity first:border-t-0 hover:bg-slate-50 ${
                    dim ? "opacity-40" : ""
                  } ${hovered === s.key ? "bg-slate-50" : ""}`}
                >
                  <td className="py-1.5 pr-2">
                    <span className="flex items-center gap-2">
                      <span
                        className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
                        style={{ backgroundColor: s.color }}
                      />
                      <span className="text-slate-700">{s.label}</span>
                    </span>
                  </td>
                  <td className="py-1.5 text-right tabular-nums text-slate-900">
                    {formatCurrencyCents(s.total)}
                  </td>
                  <td className="w-14 py-1.5 text-right tabular-nums text-slate-500">
                    {((s.total / total) * 100).toFixed(1)}%
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
