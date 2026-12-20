import { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { EyeOff, Eye, Search, ArrowDown, ArrowUp, ChevronsDownUp, ChevronsUpDown, GripVertical, ChevronDown, ChevronRight, Plus, Pencil, Trash2, X, Check } from "lucide-react";
import { api, formatCurrencyCents } from "../services/api";
import type {
  SpendingBreakdown,
  SpendingBucket,
  DateRangeValue,
  SpendingCategoryDef,
  SpendingFrequency,
  SpendingTransaction,
} from "../types";
import { RulesManager } from "./RulesManager";
import { SpendingPie } from "./SpendingPie";
import { SpendingTrend } from "./SpendingTrend";
import { DateRangePicker, defaultRange, describeRange } from "./DateRangePicker";

const FREQUENCIES: { value: SpendingFrequency; label: string }[] = [
  { value: "one_time", label: "One time" },
  { value: "weekly", label: "Weekly" },
  { value: "biweekly", label: "Biweekly" },
  { value: "monthly", label: "Monthly" },
  { value: "quarterly", label: "Quarterly" },
  { value: "semiannual", label: "Every 6 months" },
  { value: "annual", label: "Annual" },
];

const PALETTE = [
  { border: "border-indigo-100", headerBg: "hover:bg-indigo-50" },
  { border: "border-amber-100", headerBg: "hover:bg-amber-50" },
  { border: "border-emerald-100", headerBg: "hover:bg-emerald-50" },
  { border: "border-orange-100", headerBg: "hover:bg-orange-50" },
  { border: "border-cyan-100", headerBg: "hover:bg-cyan-50" },
  { border: "border-slate-200", headerBg: "hover:bg-slate-50" },
  { border: "border-rose-100", headerBg: "hover:bg-rose-50" },
  { border: "border-purple-100", headerBg: "hover:bg-purple-50" },
  { border: "border-teal-100", headerBg: "hover:bg-teal-50" },
  { border: "border-pink-100", headerBg: "hover:bg-pink-50" },
  { border: "border-lime-100", headerBg: "hover:bg-lime-50" },
  { border: "border-sky-100", headerBg: "hover:bg-sky-50" },
];

type CategorySort = "default" | "total_desc" | "total_asc" | "name" | "count";

const SORTS: { value: CategorySort; label: string }[] = [
  { value: "default", label: "My order" },
  { value: "total_desc", label: "Highest total" },
  { value: "total_asc", label: "Lowest total" },
  { value: "count", label: "Most transactions" },
  { value: "name", label: "Name A–Z" },
];

const SORT_STORAGE_KEY = "finance-tracker.spending.categorySort";

/** How much of a category is left out of the Dashboard. */
function excludedState(b: SpendingBucket): "all" | "some" | "none" {
  const n = b.transactions.filter((t) => t.dashboard_excluded).length;
  if (n === 0) return b.dashboard_excluded && b.transactions.length === 0 ? "all" : "none";
  return n === b.transactions.length ? "all" : "some";
}

function sortBuckets(buckets: SpendingBucket[], sort: CategorySort): SpendingBucket[] {
  const out = [...buckets];
  switch (sort) {
    case "total_desc":
      return out.sort((a, b) => b.total - a.total);
    case "total_asc":
      return out.sort((a, b) => a.total - b.total);
    case "count":
      return out.sort((a, b) => b.transactions.length - a.transactions.length);
    case "name":
      return out.sort((a, b) => a.label.localeCompare(b.label));
    default:
      return out; // server order = the order set in "Manage categories"
  }
}

export function SpendingPanel() {
  const [range, setRange] = useState<DateRangeValue>(defaultRange);
  const [data, setData] = useState<SpendingBreakdown | null>(null);
  const [categories, setCategories] = useState<SpendingCategoryDef[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showCatManager, setShowCatManager] = useState(false);
  const [showRules, setShowRules] = useState(false);
  // Category keys to show; empty means all.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  // Account name to show; empty means all accounts.
  const [account, setAccount] = useState("");
  const [sort, setSort] = useState<CategorySort>(() => {
    const saved = localStorage.getItem(SORT_STORAGE_KEY) as CategorySort | null;
    return saved && SORTS.some((s) => s.value === saved) ? saved : "default";
  });

  // Sections the user has opened or closed; others use the category's default.
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  // While searching, open every section so matches are visible.
  const isExpanded = (b: SpendingBucket) =>
    query.trim() ? expandedOverrides[b.key] ?? true : expandedOverrides[b.key] ?? !b.collapsed;
  const setAllExpanded = (buckets: SpendingBucket[], expanded: boolean) =>
    setExpandedOverrides((prev) => ({
      ...prev,
      ...Object.fromEntries(buckets.map((b) => [b.key, expanded])),
    }));

  const changeSort = (value: CategorySort) => {
    setSort(value);
    localStorage.setItem(SORT_STORAGE_KEY, value);
  };

  // Drop selections for categories that no longer exist, so a stale key can
  // never keep the page filtered with nothing visibly selected.
  useEffect(() => {
    if (!data) return;
    const keys = new Set(data.categories.map((b) => b.key));
    setSelected((prev) => ([...prev].every((k) => keys.has(k)) ? prev : new Set([...prev].filter((k) => keys.has(k)))));
  }, [data]);

  // Filtering to a few categories makes the page much shorter. Without this the
  // browser scrolls up to compensate and the card just clicked slides out from
  // under the cursor, so a second click to remove the filter lands elsewhere.
  // Remember the unfiltered height and hold it while a filter is on.
  const rootRef = useRef<HTMLDivElement>(null);
  const fullHeight = useRef(0);
  useLayoutEffect(() => {
    if (selected.size === 0 && rootRef.current) fullHeight.current = rootRef.current.offsetHeight;
  });

  const toggleSelected = (key: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const load = useCallback(() => {
    Promise.all([api.spending(range), api.listSpendingCategories()])
      .then(([spending, cats]) => {
        setData(spending);
        setCategories(cats);
      })
      .catch((e) => setError(e.message));
  }, [range]);

  useEffect(() => {
    setData(null);
    load();
  }, [load]);

  const handleCategorize = async (t: SpendingTransaction, category: string) => {
    // Checks are categorized one at a time; everything else by merchant.
    const single = t.category_scope === "transaction" ? t.transaction_id : undefined;
    await api.categorize(t.merchant_key, category, single);
    load();
  };

  const handleExcludeCategory = async (key: string, excluded: boolean) => {
    await api.excludeCategory(key, excluded);
    load();
  };

  const handleExcludeTransaction = async (t: SpendingTransaction, excluded: boolean) => {
    if (!t.transaction_id) return;
    await api.excludeTransaction(t.transaction_id, excluded);
    load();
  };

  /** `null` clears the manual choice, falling back to the detected frequency. */
  const handleFrequency = async (merchantKey: string, frequency: SpendingFrequency | null) => {
    if (frequency) await api.setFrequency(merchantKey, frequency);
    else await api.clearFrequency(merchantKey);
    load();
  };

  if (error) return <div className="text-rose-600">Error: {error}</div>;
  if (!data) return <div className="text-slate-500">Loading…</div>;

  // Colours follow the category's place in "My order" so they don't shift when sorting.
  const colorIndex = new Map(data.categories.map((b, i) => [b.key, i]));

  const accountNames = Array.from(
    new Set(data.categories.flatMap((b) => b.transactions.map((t) => t.account_name)))
  )
    .filter(Boolean)
    .sort();
  const activeAccount = accountNames.includes(account) ? account : "";
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const narrowed = words.length > 0 || activeAccount !== "";
  const matches = (t: SpendingTransaction) => {
    if (activeAccount && t.account_name !== activeAccount) return false;
    if (words.length === 0) return true;
    const text = `${t.name} ${t.merchant_key} ${t.account_name} ${t.date} ${t.amount.toFixed(2)} ${
      t.check_number ? `check ${t.check_number}` : ""
    }`.toLowerCase();
    return words.every((w) => text.includes(w));
  };
  // Search and account narrow the transactions; totals are recomputed from
  // what is left. Projected monthly/annual costs describe the whole
  // category, so they are dropped while narrowed.
  const cats: SpendingBucket[] = narrowed
    ? data.categories.map((b) => {
        const transactions = b.transactions.filter(matches);
        return {
          ...b,
          transactions,
          total: transactions.reduce((sum, t) => sum + t.amount, 0),
          monthly_equivalent: undefined,
          annual_equivalent: undefined,
        };
      })
    : data.categories;
  const overallTotal = narrowed ? cats.reduce((sum, b) => sum + b.total, 0) : data.total;
  const matchCount = cats.reduce((sum, b) => sum + b.transactions.length, 0);
  const sorted = sortBuckets(cats, sort);
  // Ignore selections for categories that no longer exist.
  const activeKeys = sorted.filter((b) => selected.has(b.key)).map((b) => b.key);
  const filtering = activeKeys.length > 0;
  const visible = filtering ? sorted.filter((b) => selected.has(b.key)) : sorted;
  const visibleTotal = visible.reduce((sum, b) => sum + b.total, 0);
  const visibleWithTxns = visible.filter((b) => b.transactions.length > 0);

  return (
    <div
      ref={rootRef}
      className="space-y-5"
      style={{ minHeight: selected.size > 0 && fullHeight.current ? fullHeight.current : undefined }}
    >
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex items-baseline justify-between">
          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-slate-500">
              Total spending
            </div>
            <div className="mt-1 text-3xl font-semibold text-slate-900">
              {formatCurrencyCents(filtering ? visibleTotal : overallTotal)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {describeRange(range)}
              {filtering &&
                ` · ${activeKeys.length} of ${data.categories.length} categories · ${formatCurrencyCents(overallTotal)} overall`}
              {narrowed &&
                ` · ${matchCount} matching transaction${matchCount === 1 ? "" : "s"} of ${formatCurrencyCents(data.total)} total`}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowCatManager((v) => !v)}
              className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
            >
              {showCatManager ? "Done" : "Manage categories"}
            </button>
            <button
              onClick={() => setShowRules((v) => !v)}
              className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
            >
              {showRules ? "Done" : "Auto-rules"}
            </button>
            <DateRangePicker value={range} onChange={setRange} />
          </div>
        </div>
      </div>

      {showCatManager && (
        <CategoryManager categories={categories} onUpdate={(cats) => { setCategories(cats); load(); }} />
      )}

      {showRules && <RulesManager categories={categories} onChange={load} />}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search transactions by name, amount, date or check number"
            aria-label="Search transactions"
            className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-2 text-sm text-slate-800 placeholder:text-slate-400"
          />
        </div>
        <select
          value={activeAccount}
          onChange={(e) => setAccount(e.target.value)}
          aria-label="Filter by account"
          className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-700"
        >
          <option value="">All accounts</option>
          {accountNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        {narrowed && (
          <button
            onClick={() => {
              setQuery("");
              setAccount("");
            }}
            className="text-xs font-medium text-indigo-600 hover:underline"
          >
            Clear
          </button>
        )}
      </div>

      {narrowed && matchCount === 0 && (
        <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 text-sm text-slate-500">
          No spending matches in {describeRange(range)}. Try a longer period, or the Transactions
          tab, which also shows money in and transfers.
        </div>
      )}

      <SpendingPie
        buckets={cats}
        selected={selected}
        onToggle={(keys) =>
          setSelected((prev) => {
            // A second click always removes: if any of them is selected, clear them all.
            const next = new Set(prev);
            const anyOn = keys.some((k) => next.has(k));
            keys.forEach((k) => (anyOn ? next.delete(k) : next.add(k)));
            return next;
          })
        }
        onClear={() => setSelected(new Set())}
      />

      <SpendingTrend
        transactions={visible.flatMap((b) => b.transactions)}
        start={data.start_date}
        end={data.end_date}
        filtered={filtering || narrowed}
      />

      <div className="flex items-center justify-between gap-3 text-xs text-slate-500">
        <div>
          {filtering ? (
            <>
              Showing {activeKeys.length} of {data.categories.length} categories.{" "}
              <button onClick={() => setSelected(new Set())} className="font-medium text-indigo-600 hover:underline">
                Show all
              </button>
            </>
          ) : (
            "Click a category to filter. Click more to compare several."
          )}
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => setAllExpanded(visibleWithTxns, true)}
            disabled={visibleWithTxns.every(isExpanded)}
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            <ChevronsUpDown className="h-3 w-3" />
            Expand all
          </button>
          <button
            onClick={() => setAllExpanded(visibleWithTxns, false)}
            disabled={!visibleWithTxns.some(isExpanded)}
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            <ChevronsDownUp className="h-3 w-3" />
            Collapse all
          </button>
        <label className="flex items-center gap-1.5">
          Sort categories
          <select
            value={sort}
            onChange={(e) => changeSort(e.target.value as CategorySort)}
            className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700"
          >
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        </div>
      </div>

      <div
        className="grid gap-3"
        style={{ gridTemplateColumns: `repeat(${Math.min(data.categories.length, 6)}, minmax(0, 1fr))` }}
      >
        {sorted.map((b) => (
          <MiniCard
            key={b.key}
            selected={selected.has(b.key)}
            dimmed={filtering && !selected.has(b.key)}
            onClick={() => toggleSelected(b.key)}
            label={b.label}
            total={b.total}
            count={b.transactions.length}
            monthlyEquiv={b.monthly_equivalent}
            annualEquiv={b.annual_equivalent}
            excluded={excludedState(b)}
          />
        ))}
      </div>

      {filtering && visibleWithTxns.length === 0 && (
        <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 text-sm text-slate-500">
          No transactions in the selected categories for {describeRange(range)}.
        </div>
      )}

      {visibleWithTxns.map((bucket) => {
        const colors = PALETTE[(colorIndex.get(bucket.key) ?? 0) % PALETTE.length];
        return (
          <BucketCard
            key={bucket.key}
            bucket={bucket}
            expanded={isExpanded(bucket)}
            onToggle={() =>
              setExpandedOverrides((prev) => ({ ...prev, [bucket.key]: !isExpanded(bucket) }))
            }
            borderColor={colors.border}
            headerBg={colors.headerBg}
            allCategories={categories}
            onCategorize={handleCategorize}
            onFrequency={handleFrequency}
            onExcludeCategory={handleExcludeCategory}
            onExcludeTransaction={handleExcludeTransaction}
          />
        );
      })}
    </div>
  );
}

/* ── Category Manager ────────────────────────────────────────────── */

function CategoryManager({
  categories,
  onUpdate,
}: {
  categories: SpendingCategoryDef[];
  onUpdate: (cats: SpendingCategoryDef[]) => void;
}) {
  const [newKey, setNewKey] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [newShowFreq, setNewShowFreq] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editShowFreq, setEditShowFreq] = useState(false);

  const handleAdd = async () => {
    const key = newKey.trim().toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_]/g, "");
    if (!key || !newLabel.trim()) return;
    const cats = await api.createSpendingCategory({
      key,
      label: newLabel.trim(),
      show_frequency: newShowFreq,
      collapsed: false,
      position: categories.length,
    });
    onUpdate(cats);
    setNewKey("");
    setNewLabel("");
    setNewShowFreq(false);
  };

  const handleSaveEdit = async (key: string) => {
    const existing = categories.find((c) => c.key === key);
    if (!existing) return;
    const cats = await api.updateSpendingCategory(key, {
      ...existing,
      label: editLabel.trim() || existing.label,
      show_frequency: editShowFreq,
    });
    onUpdate(cats);
    setEditingKey(null);
  };

  const handleMove = async (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= categories.length) return;
    const keys = categories.map((c) => c.key);
    [keys[index], keys[target]] = [keys[target], keys[index]];
    onUpdate(await api.reorderSpendingCategories(keys));
  };

  // Drag to reorder. `dropIndex` is the gap the dragged row would land in:
  // 0 = before the first row, categories.length = after the last.
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  const endDrag = () => {
    setDragKey(null);
    setDropIndex(null);
  };

  const handleDrop = async () => {
    const from = categories.findIndex((c) => c.key === dragKey);
    const to = dropIndex;
    endDrag();
    if (from < 0 || to === null || to === from || to === from + 1) return; // no move
    const keys = categories.map((c) => c.key);
    const [moved] = keys.splice(from, 1);
    keys.splice(to > from ? to - 1 : to, 0, moved);
    onUpdate(await api.reorderSpendingCategories(keys));
  };

  const handleDelete = async (key: string) => {
    const cats = await api.deleteSpendingCategory(key);
    onUpdate(cats);
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
        Spending categories
      </div>
      <p className="text-xs text-slate-500">
        Drag a category, or use the arrows, to set the order categories appear in here and on the dashboard.
      </p>
      <div className="space-y-1">
        {categories.map((c, i) => (
          <div
            key={c.key}
            draggable={editingKey === null}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", c.key);
              setDragKey(c.key);
            }}
            onDragOver={(e) => {
              if (!dragKey) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              // Top half of a row = drop before it, bottom half = after it.
              const rect = e.currentTarget.getBoundingClientRect();
              setDropIndex(e.clientY < rect.top + rect.height / 2 ? i : i + 1);
            }}
            onDrop={(e) => {
              e.preventDefault();
              handleDrop();
            }}
            onDragEnd={endDrag}
            className={`flex items-center gap-2 border-y-2 border-transparent py-0.5 text-sm ${
              dragKey === c.key ? "opacity-40" : ""
            } ${dragKey && dropIndex === i ? "!border-t-indigo-500" : ""} ${
              dragKey && dropIndex === i + 1 && i === categories.length - 1 ? "!border-b-indigo-500" : ""
            }`}
          >
            {editingKey === null && (
              <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-slate-300 active:cursor-grabbing" />
            )}
            {editingKey === c.key ? (
              <>
                <input
                  value={editLabel}
                  onChange={(e) => setEditLabel(e.target.value)}
                  className="flex-1 rounded border border-slate-300 px-2 py-1 text-sm"
                  onKeyDown={(e) => e.key === "Enter" && handleSaveEdit(c.key)}
                />
                <label className="flex items-center gap-1 text-xs text-slate-500">
                  <input
                    type="checkbox"
                    checked={editShowFreq}
                    onChange={(e) => setEditShowFreq(e.target.checked)}
                  />
                  Frequency
                </label>
                <button onClick={() => handleSaveEdit(c.key)} className="text-emerald-600 hover:text-emerald-800">
                  <Check className="h-3.5 w-3.5" />
                </button>
                <button onClick={() => setEditingKey(null)} className="text-slate-400 hover:text-slate-600">
                  <X className="h-3.5 w-3.5" />
                </button>
              </>
            ) : (
              <>
                <span className="flex-1 text-slate-700">
                  {c.label}
                  {c.show_frequency && (
                    <span className="ml-1 text-[10px] text-slate-400">(frequency)</span>
                  )}
                </span>
                <span className="text-[10px] text-slate-400 font-mono">{c.key}</span>
                <button
                  onClick={() => handleMove(i, -1)}
                  disabled={i === 0}
                  title="Move up"
                  className="text-slate-400 hover:text-slate-600 disabled:opacity-30"
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  onClick={() => handleMove(i, 1)}
                  disabled={i === categories.length - 1}
                  title="Move down"
                  className="text-slate-400 hover:text-slate-600 disabled:opacity-30"
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
                <button
                  onClick={() => { setEditingKey(c.key); setEditLabel(c.label); setEditShowFreq(c.show_frequency); }}
                  className="text-slate-400 hover:text-slate-600"
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button onClick={() => handleDelete(c.key)} className="text-slate-400 hover:text-rose-600">
                  <Trash2 className="h-3 w-3" />
                </button>
              </>
            )}
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 border-t border-slate-100 pt-2">
        <input
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
          placeholder="key"
          className="w-24 rounded border border-slate-300 px-2 py-1 text-xs font-mono"
        />
        <input
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          placeholder="Label"
          className="flex-1 rounded border border-slate-300 px-2 py-1 text-sm"
          onKeyDown={(e) => e.key === "Enter" && handleAdd()}
        />
        <label className="flex items-center gap-1 text-xs text-slate-500">
          <input
            type="checkbox"
            checked={newShowFreq}
            onChange={(e) => setNewShowFreq(e.target.checked)}
          />
          Freq
        </label>
        <button
          onClick={handleAdd}
          disabled={!newKey.trim() || !newLabel.trim()}
          className="rounded bg-slate-800 px-2 py-1 text-xs text-white hover:bg-slate-700 disabled:opacity-40"
        >
          <Plus className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

/* ── Mini Card ───────────────────────────────────────────────────── */

function MiniCard({
  selected,
  dimmed,
  onClick,
  label,
  total,
  count,
  monthlyEquiv,
  annualEquiv,
  excluded,
}: {
  excluded: "all" | "some" | "none";
  selected: boolean;
  dimmed: boolean;
  onClick: () => void;
  label: string;
  total: number;
  count: number;
  monthlyEquiv?: number;
  annualEquiv?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      title={selected ? "Remove from filter" : "Show only this category (click more to add them)"}
      className={`rounded-xl border p-3 text-left transition hover:border-indigo-300 ${
        selected ? "border-indigo-500 ring-1 ring-indigo-500" : excluded === "all" ? "border-dashed border-slate-300" : "border-slate-200"
      } ${excluded === "all" ? "bg-slate-50" : "bg-white"} ${dimmed ? "opacity-50" : ""}`}
    >
      <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-lg font-semibold tabular-nums ${excluded === "all" ? "text-slate-400 line-through" : "text-slate-900"}`}>
        {formatCurrencyCents(total)}
      </div>
      {excluded !== "none" && (
        <div className="mt-0.5 inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
          <EyeOff className="h-3 w-3" />
          {excluded === "all" ? "Excluded" : "Partly excluded"}
        </div>
      )}
      <div className="mt-0.5 text-[10px] text-slate-500">
        {count} txn{count === 1 ? "" : "s"}
      </div>
      {monthlyEquiv != null && monthlyEquiv > 0 && (
        <div className="mt-1 border-t border-slate-100 pt-1 text-[10px] text-slate-500">
          <div>{formatCurrencyCents(monthlyEquiv)}/mo</div>
          <div>{formatCurrencyCents(annualEquiv ?? 0)}/yr</div>
        </div>
      )}
    </button>
  );
}

/* ── Bucket Card ─────────────────────────────────────────────────── */

function BucketCard({
  bucket,
  expanded,
  onToggle,
  borderColor,
  headerBg,
  allCategories,
  onCategorize,
  onFrequency,
  onExcludeCategory,
  onExcludeTransaction,
}: {
  bucket: SpendingBucket;
  expanded: boolean;
  onToggle: () => void;
  borderColor: string;
  headerBg: string;
  allCategories: SpendingCategoryDef[];
  onCategorize: (t: SpendingTransaction, category: string) => void;
  onFrequency: (merchantKey: string, frequency: SpendingFrequency | null) => void;
  onExcludeCategory: (key: string, excluded: boolean) => void;
  onExcludeTransaction: (t: SpendingTransaction, excluded: boolean) => void;
}) {
  const excludedRows = bucket.transactions.filter((t) => t.dashboard_excluded);
  const excludedCount = excludedRows.length;
  const excludedTotal = excludedRows.reduce((sum, t) => sum + t.amount, 0);
  const state = excludedState(bucket);
  return (
    <div
      className={`overflow-hidden rounded-xl border shadow-sm ${
        state === "all" ? "border-dashed border-slate-300 bg-slate-50" : `${borderColor} bg-white`
      }`}
    >
      <div className="flex items-stretch">
      <button
        type="button"
        onClick={onToggle}
        className={`flex min-w-0 flex-1 items-center justify-between px-5 py-3 text-left ${headerBg}`}
      >
        <div className="flex items-center gap-2">
          {expanded ? (
            <ChevronDown className="h-4 w-4 text-slate-400" />
          ) : (
            <ChevronRight className="h-4 w-4 text-slate-400" />
          )}
          <span className="text-sm font-semibold text-slate-900">{bucket.label}</span>
          <span className="text-xs text-slate-500">
            {bucket.transactions.length} transaction
            {bucket.transactions.length === 1 ? "" : "s"}
          </span>
          {state !== "none" && (
            <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800">
              <EyeOff className="h-3 w-3" />
              {state === "all"
                ? "Excluded from dashboard"
                : `${excludedCount} of ${bucket.transactions.length} excluded from dashboard (${formatCurrencyCents(excludedTotal)})`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-4">
          {bucket.monthly_equivalent != null && bucket.monthly_equivalent > 0 && (
            <span className="text-xs text-slate-500 tabular-nums">
              {formatCurrencyCents(bucket.monthly_equivalent)}/mo &middot; {formatCurrencyCents(bucket.annual_equivalent ?? 0)}/yr
            </span>
          )}
          <span className={`text-sm font-semibold tabular-nums ${state === "all" ? "text-slate-400 line-through" : "text-slate-900"}`}>
            {formatCurrencyCents(bucket.total)}
          </span>
        </div>
      </button>
      <button
        type="button"
        onClick={() => onExcludeCategory(bucket.key, !bucket.dashboard_excluded)}
        title={
          bucket.dashboard_excluded
            ? "Count this whole category on the Dashboard again. Resets any items you set individually."
            : "Leave this whole category, including future transactions, out of the Dashboard's spending and cash flow. It stays on this page. Resets any items you set individually."
        }
        className="flex shrink-0 items-center gap-1.5 border-l border-slate-100 px-3 text-xs text-slate-600 hover:bg-slate-50"
      >
        {bucket.dashboard_excluded ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
        {bucket.dashboard_excluded ? "Include all in dashboard" : "Exclude all from dashboard"}
      </button>
      </div>

      {expanded && (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-t border-slate-100 text-xs uppercase tracking-wide text-slate-400">
              <th className="px-5 py-1.5 text-left font-medium">Date</th>
              <th className="px-3 py-1.5 text-left font-medium">Description</th>
              <th className="px-3 py-1.5 text-left font-medium">Account</th>
              <th className="px-3 py-1.5 text-right font-medium">Amount</th>
              <th className="px-3 py-1.5 text-center font-medium">Dashboard</th>
              {bucket.show_frequency && <th className="px-3 py-1.5 text-right font-medium">Frequency</th>}
              <th className="px-5 py-1.5 text-right font-medium">Category</th>
            </tr>
          </thead>
          <tbody>
            {bucket.transactions.map((t, i) => (
              <TransactionRow
                key={i}
                t={t}
                showFrequency={bucket.show_frequency}
                allCategories={allCategories}
                onCategorize={onCategorize}
                onFrequency={onFrequency}
                onExclude={onExcludeTransaction}
              />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/* ── Transaction Row ─────────────────────────────────────────────── */

function TransactionRow({
  t,
  showFrequency,
  allCategories,
  onCategorize,
  onFrequency,
  onExclude,
}: {
  t: SpendingTransaction;
  showFrequency?: boolean;
  allCategories: SpendingCategoryDef[];
  onCategorize: (t: SpendingTransaction, category: string) => void;
  onFrequency: (merchantKey: string, frequency: SpendingFrequency | null) => void;
  onExclude: (t: SpendingTransaction, excluded: boolean) => void;
}) {
  const isCheck = !!t.check_number;
  const excluded = !!t.dashboard_excluded;
  return (
    <tr className={`border-t border-slate-50 ${excluded ? "bg-slate-50 text-slate-400" : ""}`}>
      <td className="whitespace-nowrap px-5 py-2 tabular-nums text-slate-600">{t.date}</td>
      <td className="px-3 py-2 text-slate-700 max-w-[16rem]">
        <div className="truncate">{t.name}</div>
        {isCheck && (
          <div className="text-[10px] text-slate-400">
            Check #{t.check_number}
            {t.category_scope === "transaction" && " · categorized individually"}
          </div>
        )}
      </td>
      <td className="px-3 py-2 text-xs text-slate-500 max-w-[140px] truncate">
        {t.account_name}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums font-medium text-slate-900">
        <span className={excluded ? "text-slate-400 line-through" : ""}>{formatCurrencyCents(t.amount)}</span>
      </td>
      <td className="px-3 py-2 text-center">
        {t.transaction_id && (
          <button
            type="button"
            onClick={() => onExclude(t, !excluded)}
            aria-pressed={!excluded}
            title={
              excluded
                ? "Left out of the Dashboard. Click to count it."
                : "Counted on the Dashboard. Click to leave it out; it stays on this page."
            }
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              excluded
                ? "border-amber-300 bg-amber-100 text-amber-800 hover:bg-amber-200"
                : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
            }`}
          >
            {excluded ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            {excluded ? "Excluded" : "Included"}
          </button>
        )}
      </td>
      {showFrequency && (
        <td className="px-3 py-1.5 text-right">
          <select
            value={t.frequency_source === "manual" ? t.frequency : ""}
            onChange={(e) =>
              onFrequency(t.merchant_key, (e.target.value || null) as SpendingFrequency | null)
            }
            title={
              t.frequency_source === "manual"
                ? "Set by you. Choose Auto to go back to the detected frequency."
                : t.detected_frequency
                ? "Detected from this merchant's charge history."
                : "Not enough charge history to detect a frequency yet."
            }
            className={`rounded border border-slate-200 bg-slate-50 px-1.5 py-1 text-xs hover:border-slate-300 ${
              t.frequency_source === "manual" ? "text-slate-600" : "text-indigo-600"
            }`}
          >
            <option value="">
              Auto · {FREQUENCIES.find((f) => f.value === t.detected_frequency)?.label ?? "not detected"}
            </option>
            {FREQUENCIES.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </td>
      )}
      <td className="py-1.5 pl-3 pr-5 text-right">
        <select
          value={t.category}
          onChange={(e) => onCategorize(t, e.target.value)}
          title={
            t.category_scope === "transaction"
              ? "Applies to this transaction only."
              : "Applies to every transaction from this merchant."
          }
          className="max-w-[9.5rem] rounded border border-slate-200 bg-slate-50 px-1.5 py-1 text-xs text-slate-600 hover:border-slate-300"
        >
          {allCategories.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
        {t.is_refund && (
          <div className="mt-0.5 text-[10px] text-emerald-600" title="Money back. It reduces this category's total. To stop counting it as a refund, use the Transactions tab.">
            refund
          </div>
        )}
        {t.category_source === "rule" && (
          <div className="mt-0.5 text-[10px] text-indigo-500" title="Set by an auto-rule. Picking a category here overrides the rule for this merchant.">
            auto-rule
          </div>
        )}
      </td>
    </tr>
  );
}
