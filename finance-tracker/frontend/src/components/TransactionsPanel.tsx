import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { api, formatCurrencyCents } from "../services/api";
import type { DateRangeValue, Ledger, LedgerKind, LedgerTransaction, SpendingCategoryDef } from "../types";
import { DateRangePicker, defaultRange, describeRange } from "./DateRangePicker";

/** "external" flows cross the edge of your own accounts; transfers stay inside. */
type Flow = "all" | "in_external" | "out_external" | "internal";
const FLOW_KINDS: Record<Exclude<Flow, "all">, LedgerKind[]> = {
  in_external: ["income", "refund", "other_in"],
  out_external: ["spending"],
  internal: ["transfer"],
};
type SortKey = "date_desc" | "date_asc" | "amount_desc" | "amount_asc";

const KIND_LABEL: Record<LedgerKind, string> = {
  spending: "Spending",
  refund: "Refund",
  income: "Income",
  other_in: "Other money in",
  transfer: "Transfer",
  ignored_account: "Ignored account",
};

const KIND_HINT: Record<LedgerKind, string> = {
  spending: "Money out of your accounts. Counted as spending.",
  refund: "Money back. Counted as negative spending in its category.",
  income: "Payroll. Counted as income.",
  other_in: "Money in from outside your accounts that is not payroll or a refund: a gift, a deposit, a payout.",
  transfer:
    "Not money in or out overall: a move between your own accounts, a card payment, a duplicate, or activity inside an investment or loan account.",
  ignored_account: "This account is ignored, so it is left out of every total.",
};

const PAGE = 200;

/** Every transaction across all accounts, money in and out. */
export function TransactionsPanel() {
  const [range, setRange] = useState<DateRangeValue>(defaultRange);
  const [data, setData] = useState<Ledger | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [accountId, setAccountId] = useState("");
  const [flow, setFlow] = useState<Flow>("all");
  const [categories, setCategories] = useState<SpendingCategoryDef[]>([]);
  const [saving, setSaving] = useState<string | null>(null);
  const [kind, setKind] = useState<LedgerKind | "">("");
  const [sort, setSort] = useState<SortKey>("date_desc");
  const [shown, setShown] = useState(PAGE);

  useEffect(() => {
    setData(null);
    setError(null);
    api.ledger(range).then(setData).catch((e) => setError(e.message));
    api.listSpendingCategories().then(setCategories).catch(() => {});
  }, [range]);

  const changeExcluded = async (t: LedgerTransaction, excluded: boolean) => {
    setSaving(t.transaction_id);
    try {
      await api.excludeTransaction(t.transaction_id, excluded);
      setData(await api.ledger(range));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(null);
    }
  };

  /** value: "refund:<category key>", "not_refund" or "auto". */
  const changeRefund = async (t: LedgerTransaction, value: string) => {
    setSaving(t.transaction_id);
    try {
      if (value.startsWith("refund:")) await api.tagRefund(t.transaction_id, true, value.slice(7));
      else await api.tagRefund(t.transaction_id, value === "not_refund" ? false : null);
      setData(await api.ledger(range));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(null);
    }
  };

  // Back to the first page whenever the list being shown changes.
  useEffect(() => setShown(PAGE), [query, accountId, flow, kind, sort, range]);

  const accounts = useMemo(() => {
    const byId = new Map<string, string>();
    for (const t of data?.transactions ?? []) {
      const label = t.institution_name ? `${t.institution_name} — ${t.account_name}` : t.account_name;
      byId.set(t.account_id, label);
    }
    return [...byId.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [data]);

  const rows = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out = (data?.transactions ?? []).filter((t) => {
      if (accountId && t.account_id !== accountId) return false;
      if (flow !== "all" && !FLOW_KINDS[flow].includes(t.kind)) return false;
      if (kind && t.kind !== kind) return false;
      if (words.length === 0) return true;
      const text = `${t.name} ${t.merchant_name ?? ""} ${t.account_name} ${t.institution_name ?? ""} ${
        t.date
      } ${Math.abs(t.amount).toFixed(2)} ${t.category ?? ""} ${KIND_LABEL[t.kind]}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
    const cmp: Record<SortKey, (a: LedgerTransaction, b: LedgerTransaction) => number> = {
      date_desc: (a, b) => b.date.localeCompare(a.date),
      date_asc: (a, b) => a.date.localeCompare(b.date),
      amount_desc: (a, b) => Math.abs(b.amount) - Math.abs(a.amount),
      amount_asc: (a, b) => Math.abs(a.amount) - Math.abs(b.amount),
    };
    return [...out].sort(cmp[sort]);
  }, [data, query, accountId, flow, kind, sort]);

  if (error) return <div className="text-rose-600">Error: {error}</div>;
  if (!data) return <div className="text-slate-500">Loading…</div>;

  const moneyOut = rows.filter((t) => t.amount > 0).reduce((sum, t) => sum + t.amount, 0);
  const moneyIn = rows.filter((t) => t.amount < 0).reduce((sum, t) => sum - t.amount, 0);
  const narrowed = query.trim() !== "" || accountId !== "" || flow !== "all" || kind !== "";
  const selectClass = "rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-700";

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex flex-wrap gap-8">
            <Stat label="Transactions" value={rows.length.toLocaleString()} />
            <Stat label="Money out" value={formatCurrencyCents(moneyOut)} />
            <Stat label="Money in" value={formatCurrencyCents(moneyIn)} />
          </div>
          <DateRangePicker value={range} onChange={setRange} />
        </div>
        <div className="mt-2 text-xs text-slate-500">
          All accounts, {describeRange(range)}
          {narrowed && ` · filtered from ${data.transactions.length.toLocaleString()}`}. Money in and
          out here include transfers between your own accounts and card payments unless you pick one of
          the "my accounts" filters.
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name, amount, date, account or category"
            aria-label="Search transactions"
            className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-2 text-sm text-slate-800 placeholder:text-slate-400"
          />
        </div>
        <select value={accountId} onChange={(e) => setAccountId(e.target.value)} aria-label="Filter by account" className={selectClass}>
          <option value="">All accounts</option>
          {accounts.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <select value={flow} onChange={(e) => setFlow(e.target.value as Flow)} aria-label="Money in or out of your accounts" className={selectClass}>
          <option value="all">Everything</option>
          <option value="in_external">Into my accounts (income, refunds, other)</option>
          <option value="out_external">Out of my accounts (spending)</option>
          <option value="internal">Transfers between my accounts</option>
        </select>
        <select value={kind} onChange={(e) => setKind(e.target.value as LedgerKind | "")} aria-label="Filter by type" className={selectClass}>
          <option value="">All types</option>
          {(Object.keys(KIND_LABEL) as LedgerKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
        <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort" className={selectClass}>
          <option value="date_desc">Newest first</option>
          <option value="date_asc">Oldest first</option>
          <option value="amount_desc">Largest first</option>
          <option value="amount_asc">Smallest first</option>
        </select>
        {narrowed && (
          <button
            onClick={() => {
              setQuery("");
              setAccountId("");
              setFlow("all");
              setKind("");
            }}
            className="text-xs font-medium text-indigo-600 hover:underline"
          >
            Clear
          </button>
        )}
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        {rows.length === 0 ? (
          <div className="px-5 py-4 text-sm text-slate-500">
            No transactions match in {describeRange(range)}. Try a longer period.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-xs uppercase tracking-wide text-slate-400">
                <th className="px-4 py-2 text-left font-medium">Date</th>
                <th className="px-2 py-2 text-left font-medium">Description</th>
                <th className="px-2 py-2 text-left font-medium">Account</th>
                <th className="px-2 py-2 text-left font-medium">Type</th>
                <th className="px-4 py-2 text-right font-medium">Amount</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, shown).map((t) => (
                <tr key={t.transaction_id} className="border-t border-slate-50 align-top">
                  <td className="whitespace-nowrap px-4 py-2 tabular-nums text-slate-500">{t.date}</td>
                  <td className="px-2 py-2 text-slate-800">
                    <div className="break-words">{t.name}</div>
                    {t.pending && <div className="text-[10px] text-slate-400">Pending</div>}
                  </td>
                  <td className="px-2 py-2 text-xs text-slate-500">
                    {t.account_name}
                    {t.institution_name && <div className="text-[10px] text-slate-400">{t.institution_name}</div>}
                  </td>
                  <td className="px-2 py-2 text-xs text-slate-600" title={KIND_HINT[t.kind]}>
                    {t.kind === "spending" && t.category
                      ? t.category
                      : t.kind === "refund" && t.category
                      ? `Refund · ${t.category}`
                      : KIND_LABEL[t.kind]}
                    {t.amount < 0 && t.kind !== "ignored_account" && !t.pending && (
                      <select
                        value=""
                        disabled={saving === t.transaction_id}
                        onChange={(e) => e.target.value && changeRefund(t, e.target.value)}
                        aria-label="Change refund status"
                        title="A refund counts as negative spending in the category you pick."
                        className="mt-1 block w-full max-w-[11rem] rounded border border-slate-200 bg-white px-1 py-0.5 text-[11px] text-slate-500"
                      >
                        <option value="">{t.kind === "refund" ? "Change…" : "Mark as refund…"}</option>
                        <optgroup label={t.kind === "refund" ? "Refund in category" : "Refund of"}>
                          {categories.map((c) => (
                            <option key={c.key} value={`refund:${c.key}`}>
                              {c.label}
                            </option>
                          ))}
                        </optgroup>
                        {t.kind === "refund" && <option value="not_refund">Not a refund</option>}
                        {t.refund_tag != null && <option value="auto">Decide automatically</option>}
                      </select>
                    )}
                  </td>
                  <td
                    className={`whitespace-nowrap px-4 py-2 text-right tabular-nums ${
                      t.amount < 0 ? "text-emerald-700" : "text-slate-900"
                    }`}
                  >
                    {t.amount < 0 ? "+" : "−"}
                    {formatCurrencyCents(Math.abs(t.amount))}
                    {(t.kind === "spending" || t.kind === "refund" || t.kind === "income") &&
                      (
                        <label className={`mt-0.5 flex items-center justify-end gap-1 text-[10px] font-normal ${t.dashboard_excluded ? "font-semibold text-amber-700" : "text-slate-500"}`}>
                          <input
                            type="checkbox"
                            checked={!!t.dashboard_excluded}
                            disabled={saving === t.transaction_id}
                            onChange={(e) => changeExcluded(t, e.target.checked)}
                          />
                          {t.dashboard_excluded === "category"
                            ? "Excluded with its category"
                            : t.dashboard_excluded
                            ? "Excluded from dashboard"
                            : "Exclude from dashboard"}
                        </label>
                      )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rows.length > shown && (
          <div className="border-t border-slate-100 px-4 py-3 text-center">
            <button onClick={() => setShown((n) => n + PAGE)} className="text-sm font-medium text-indigo-600 hover:underline">
              Show {Math.min(PAGE, rows.length - shown)} more ({(rows.length - shown).toLocaleString()} not shown)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{value}</div>
    </div>
  );
}
