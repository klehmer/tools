import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { api, formatCurrencyCents } from "../services/api";
import type { DateRangeValue, IncomeSummary, IncomeSource, LedgerTransaction } from "../types";
import { DateRangePicker, describeRange, defaultRange } from "./DateRangePicker";

/** Group label for a deposit that is not pay: the description without reference numbers. */
function otherSourceName(t: LedgerTransaction): string {
  const transfer = t.name.match(/transfer\s+from\s+[x*#\s]*(\d{4})\b/i);
  if (transfer) return `Transfer from account ending ${transfer[1]}`;
  const words = (t.merchant_name || t.name)
    .split(/\s+/)
    .filter((w) => !/\d/.test(w) && !/^[x*#—-]+$/i.test(w));
  const name = words.join(" ").replace(/\b(ACH|CREDIT|CORPORATE)\b/gi, "").replace(/\s+/g, " ").trim();
  return name || "Other deposits";
}

function groupOther(rows: LedgerTransaction[], months: number): IncomeSource[] {
  const groups = new Map<string, { label: string; rows: LedgerTransaction[] }>();
  for (const t of rows) {
    const label = otherSourceName(t);
    const key = label.toLowerCase();
    if (!groups.has(key)) groups.set(key, { label, rows: [] });
    groups.get(key)!.rows.push(t);
  }
  return [...groups.values()]
    .map(({ label, rows }) => {
      const total = rows.reduce((sum, t) => sum - t.amount, 0);
      return {
        name: label,
        average_monthly: total / months,
        transaction_count: rows.length,
        deposits: rows.map((t) => ({ date: t.date, amount: -t.amount, description: t.name })),
      };
    })
    .sort((a, b) => b.average_monthly - a.average_monthly);
}

const sourceTotal = (s: IncomeSource) => s.deposits.reduce((sum, d) => sum + d.amount, 0);

export function IncomePanel() {
  const [range, setRange] = useState<DateRangeValue>(() => defaultRange(30));
  const [data, setData] = useState<IncomeSummary | null>(null);
  const [other, setOther] = useState<LedgerTransaction[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setOther(null);
    Promise.all([api.income(range), api.ledger(range)])
      .then(([income, ledger]) => {
        setData(income);
        setOther(ledger.transactions.filter((t) => t.kind === "other_in"));
      })
      .catch((e) => setError(e.message));
  }, [range]);

  if (error) return <div className="text-rose-600">Error: {error}</div>;
  if (!data || !other) return <div className="text-slate-500">Loading…</div>;

  const months = Math.max(data.window_days / 30, 1 / 30);
  const otherSources = groupOther(other, months);
  const payTotal = data.sources.reduce((sum, s) => sum + sourceTotal(s), 0);
  const otherTotal = other.reduce((sum, t) => sum - t.amount, 0);

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex flex-wrap gap-8">
            <Stat label="Total money in" value={formatCurrencyCents(payTotal + otherTotal)} />
            <Stat
              label="Pay & salary"
              value={formatCurrencyCents(payTotal)}
              sub={`${formatCurrencyCents(data.total_monthly)}/mo`}
            />
            <Stat
              label="Other money in"
              value={formatCurrencyCents(otherTotal)}
              sub={`${formatCurrencyCents(otherTotal / months)}/mo`}
            />
          </div>
          <DateRangePicker value={range} onChange={setRange} presets={[30, 60, 90, 180, 365]} />
        </div>
        <div className="mt-2 text-xs text-slate-500">
          Totals for {describeRange(range)}. Refunds and transfers between your own accounts are left
          out. Only pay and salary count as income on the Dashboard.
        </div>
      </div>

      <Section
        title="Pay & salary"
        total={payTotal}
        count={data.sources.reduce((n, s) => n + s.transaction_count, 0)}
        empty="No pay or salary deposits in this period."
        sources={data.sources}
        startExpanded
      />
      <Section
        title="Other money in"
        total={otherTotal}
        count={other.length}
        empty="No other money in for this period."
        sources={otherSources}
        startExpanded={false}
        note="Deposits from outside your accounts that are not pay or refunds: gifts, payouts, interest, deposited checks. To count one as a refund instead, mark it on the Transactions tab."
      />
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{value}</div>
      {sub && <div className="mt-0.5 text-xs tabular-nums text-slate-500">{sub}</div>}
    </div>
  );
}

function Section({
  title,
  total,
  count,
  empty,
  sources,
  startExpanded,
  note,
}: {
  title: string;
  total: number;
  count: number;
  empty: string;
  sources: IncomeSource[];
  startExpanded: boolean;
  note?: string;
}) {
  return (
    <section className="space-y-3">
      <div className="flex items-baseline justify-between border-b border-slate-200 pb-1.5">
        <h2 className="text-sm font-semibold text-slate-800">
          {title}
          <span className="ml-2 text-xs font-normal text-slate-500">
            {count} deposit{count === 1 ? "" : "s"}
          </span>
        </h2>
        <span className="text-sm font-semibold tabular-nums text-slate-900">
          {formatCurrencyCents(total)}
        </span>
      </div>
      {note && <div className="text-xs text-slate-500">{note}</div>}
      {sources.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">
          {empty}
        </div>
      ) : (
        sources.map((s) => <SourceCard key={s.name} source={s} startExpanded={startExpanded} />)
      )}
    </section>
  );
}

function SourceCard({ source, startExpanded }: { source: IncomeSource; startExpanded: boolean }) {
  const [expanded, setExpanded] = useState(startExpanded);

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between px-5 py-3 text-left hover:bg-slate-50"
      >
        <div className="flex items-center gap-2">
          {expanded ? (
            <ChevronDown className="h-4 w-4 text-slate-400" />
          ) : (
            <ChevronRight className="h-4 w-4 text-slate-400" />
          )}
          <span className="text-sm font-semibold text-slate-900">{source.name}</span>
          <span className="text-xs text-slate-500">
            {source.transaction_count} deposit{source.transaction_count === 1 ? "" : "s"}
          </span>
        </div>
        <span className="text-sm font-semibold tabular-nums text-slate-900">
          {formatCurrencyCents(sourceTotal(source))}
          <span className="ml-2 text-xs font-normal text-slate-500">
            {formatCurrencyCents(source.average_monthly)}/mo
          </span>
        </span>
      </button>

      {expanded && (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-t border-slate-100 text-xs uppercase tracking-wide text-slate-400">
              <th className="px-5 py-1.5 text-left font-medium">Date</th>
              <th className="px-5 py-1.5 text-left font-medium">Description</th>
              <th className="px-5 py-1.5 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {source.deposits.map((d, i) => (
              <tr key={i} className="border-t border-slate-50">
                <td className="px-5 py-2 tabular-nums text-slate-600">{d.date}</td>
                <td className="px-5 py-2 text-slate-600 truncate max-w-xs">{d.description}</td>
                <td className="px-5 py-2 text-right tabular-nums font-medium text-emerald-700">
                  {formatCurrencyCents(d.amount)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
