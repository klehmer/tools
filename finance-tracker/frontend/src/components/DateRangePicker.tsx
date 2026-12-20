import { useEffect, useState } from "react";
import type { DateRangeValue } from "../types";

export const DEFAULT_PRESETS = [7, 14, 30, 60, 90, 180, 365];

const DEFAULT_RANGE_KEY = "finance-tracker.defaultRangeDays";
const FALLBACK_DEFAULT_DAYS = 90;

/** The one default period every page opens with (set in Settings). */
export function getDefaultRangeDays(): number {
  const saved = Number(localStorage.getItem(DEFAULT_RANGE_KEY));
  return DEFAULT_PRESETS.includes(saved) ? saved : FALLBACK_DEFAULT_DAYS;
}

export function setDefaultRangeDays(days: number): void {
  localStorage.setItem(DEFAULT_RANGE_KEY, String(days));
}

/** Starting range for a page; `minDays` is for pages that need a longer period. */
export function defaultRange(minDays = 0): DateRangeValue {
  return { kind: "preset", days: Math.max(getDefaultRangeDays(), minDays) };
}

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  // Local calendar date, not UTC, so "today" matches the user's clock.
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The last 12 calendar months, newest first, so each month name appears once. */
function recentMonths(): { label: string; start: string; end: string }[] {
  const today = new Date();
  return Array.from({ length: 12 }, (_, i) => {
    const first = new Date(today.getFullYear(), today.getMonth() - i, 1);
    const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
    return {
      label:
        first.toLocaleDateString("en-US", { month: "long", year: "numeric" }) + (i === 0 ? " (so far)" : ""),
      start: iso(first),
      // The current month stops at today.
      end: iso(last > today ? today : last),
    };
  });
}

export function presetLabel(days: number): string {
  return days === 365 ? "1 year" : `${days} days`;
}

/** Human label for the period a response covers, e.g. "last 30 days" or "Mar 1 – Jun 30, 2026". */
export function describeRange(range: DateRangeValue): string {
  if (range.kind === "preset") {
    return range.days === 365 ? "last year" : `last ${range.days} days`;
  }
  const fmt = (iso: string, withYear: boolean) =>
    new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      ...(withYear ? { year: "numeric" } : {}),
    });
  const sameYear = range.start.slice(0, 4) === range.end.slice(0, 4);
  return `${fmt(range.start, !sameYear)} – ${fmt(range.end, true)}`;
}

/**
 * Period selector: preset look-back windows plus a custom start/end range.
 * A custom range is only reported once both dates are valid and in order.
 */
export function DateRangePicker({
  value,
  onChange,
  presets = DEFAULT_PRESETS,
}: {
  value: DateRangeValue;
  onChange: (value: DateRangeValue) => void;
  presets?: number[];
}) {
  const [start, setStart] = useState(value.kind === "custom" ? value.start : isoDaysAgo(30));
  const [end, setEnd] = useState(value.kind === "custom" ? value.end : isoDaysAgo(0));
  const custom = value.kind === "custom";
  const months = recentMonths();
  const selectedMonth = months.find((m) => m.start === start && m.end === end);
  const invalid = custom && (!start || !end || end < start);

  // Push edits up once they form a valid range.
  useEffect(() => {
    if (!custom || !start || !end || end < start) return;
    if (value.kind === "custom" && value.start === start && value.end === end) return;
    onChange({ kind: "custom", start, end });
  }, [custom, start, end]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {custom && (
        <>
          <select
            value={selectedMonth?.start ?? ""}
            onChange={(e) => {
              const m = months.find((x) => x.start === e.target.value);
              if (!m) return;
              setStart(m.start);
              setEnd(m.end);
            }}
            aria-label="Pick a month"
            className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
          >
            <option value="">Pick a month…</option>
            {months.map((m) => (
              <option key={m.start} value={m.start}>
                {m.label}
              </option>
            ))}
          </select>
          <input
            type="date"
            value={start}
            max={end || undefined}
            onChange={(e) => setStart(e.target.value)}
            aria-label="Start date"
            className={`rounded-md border bg-white px-2 py-1 text-sm ${invalid ? "border-rose-400" : "border-slate-300"}`}
          />
          <span className="text-xs text-slate-400">to</span>
          <input
            type="date"
            value={end}
            min={start || undefined}
            max={isoDaysAgo(0)}
            onChange={(e) => setEnd(e.target.value)}
            aria-label="End date"
            className={`rounded-md border bg-white px-2 py-1 text-sm ${invalid ? "border-rose-400" : "border-slate-300"}`}
          />
        </>
      )}
      <select
        value={custom ? "custom" : String(value.days)}
        onChange={(e) => {
          if (e.target.value === "custom") {
            // Start the custom range from whatever preset was showing.
            const from = value.kind === "preset" ? isoDaysAgo(value.days) : start;
            const to = isoDaysAgo(0);
            setStart(from);
            setEnd(to);
            onChange({ kind: "custom", start: from, end: to });
          } else {
            onChange({ kind: "preset", days: Number(e.target.value) });
          }
        }}
        className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
      >
        {presets.map((d) => (
          <option key={d} value={d}>
            {presetLabel(d)}
          </option>
        ))}
        <option value="custom">Custom range…</option>
      </select>
    </div>
  );
}
