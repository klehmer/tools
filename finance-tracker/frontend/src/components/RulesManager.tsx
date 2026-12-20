import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { api, formatCurrencyCents } from "../services/api";
import type {
  AutoRule,
  AutoRulePreview,
  RuleMatchType,
  SpendingCategoryDef,
} from "../types";

interface Draft {
  pattern: string;
  match_type: RuleMatchType;
  category: string;
}

/**
 * Create, test, reorder and delete auto-categorization rules.
 * A rule assigns a category to every transaction whose bank description
 * matches its pattern; the first matching rule in the list wins.
 */
export function RulesManager({
  categories,
  onChange,
}: {
  categories: SpendingCategoryDef[];
  onChange: () => void;
}) {
  const defaultCategory = categories.find((c) => c.key !== "other")?.key ?? categories[0]?.key ?? "";
  const emptyDraft: Draft = { pattern: "", match_type: "contains", category: defaultCategory };

  const [rules, setRules] = useState<AutoRule[] | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<AutoRulePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.listAutoRules().then(setRules).catch((e) => setError(e.message));
  }, []);

  // Live preview of what the draft pattern matches, debounced while typing.
  useEffect(() => {
    const pattern = draft.pattern.trim();
    if (!pattern) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const timer = setTimeout(() => {
      api
        .previewAutoRule(pattern, draft.match_type)
        .then((p) => {
          setPreview(p);
          setPreviewError(null);
        })
        .catch((e) => {
          setPreview(null);
          setPreviewError(String(e.message).replace(/^\d+ [^:]*: /, ""));
        });
    }, 300);
    return () => clearTimeout(timer);
  }, [draft.pattern, draft.match_type]);

  const commit = (next: Promise<AutoRule[]>) =>
    next
      .then((r) => {
        setRules(r);
        setError(null);
        onChange();
      })
      .catch((e) => setError(e.message));

  const save = () => {
    const body = { ...draft, pattern: draft.pattern.trim(), enabled: true };
    if (!body.pattern || !body.category) return;
    if (editingId) {
      const existing = rules?.find((r) => r.id === editingId);
      commit(api.updateAutoRule(editingId, { ...body, enabled: existing?.enabled ?? true }));
    } else {
      commit(api.createAutoRule(body));
    }
    setDraft(emptyDraft);
    setEditingId(null);
  };

  const startEdit = (r: AutoRule) => {
    setEditingId(r.id);
    setDraft({ pattern: r.pattern, match_type: r.match_type, category: r.category });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft(emptyDraft);
  };

  const toggle = (r: AutoRule) =>
    commit(
      api.updateAutoRule(r.id, {
        pattern: r.pattern,
        match_type: r.match_type,
        category: r.category,
        enabled: !r.enabled,
      })
    );

  const move = (index: number, delta: number) => {
    if (!rules) return;
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const ids = rules.map((r) => r.id);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    commit(api.reorderAutoRules(ids));
  };

  const labelFor = (key: string) => categories.find((c) => c.key === key)?.label;

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
      <div>
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          Auto-rules
        </div>
        <p className="mt-1 text-xs text-slate-500">
          Every transaction whose bank description matches a rule gets that rule's category.
          The first matching rule wins. A category you pick by hand on a transaction still
          overrides rules.
        </p>
      </div>

      {error && <div className="text-xs text-rose-600">{error}</div>}

      {rules === null ? (
        <div className="text-xs text-slate-400">Loading…</div>
      ) : rules.length === 0 ? (
        <div className="rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-500">
          No rules yet. Add one below, or ask the Analyst tab to suggest some.
        </div>
      ) : (
        <div className="divide-y divide-slate-100">
          {rules.map((r, i) => {
            const label = labelFor(r.category);
            return (
              <div
                key={r.id}
                className={`flex items-center gap-2 py-1.5 text-sm ${r.enabled ? "" : "opacity-50"}`}
              >
                <input
                  type="checkbox"
                  checked={r.enabled}
                  onChange={() => toggle(r)}
                  title={r.enabled ? "Disable rule" : "Enable rule"}
                />
                <code className="min-w-0 flex-1 truncate rounded bg-slate-50 px-1.5 py-0.5 text-xs text-slate-800">
                  {r.pattern}
                </code>
                <span className="text-[10px] uppercase tracking-wide text-slate-400">
                  {r.match_type}
                </span>
                <span className="text-slate-400">→</span>
                <span className={`w-36 truncate text-xs ${label ? "text-slate-700" : "text-rose-600"}`}>
                  {label ?? `${r.category} (deleted)`}
                </span>
                <span
                  className="w-16 text-right text-[10px] tabular-nums text-slate-400"
                  title="Transactions in the last 90 days this rule decides"
                >
                  {r.match_count ?? 0} txn{r.match_count === 1 ? "" : "s"}
                </span>
                <button
                  onClick={() => move(i, -1)}
                  disabled={i === 0}
                  title="Higher priority"
                  className="text-slate-400 hover:text-slate-600 disabled:opacity-30"
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  onClick={() => move(i, 1)}
                  disabled={i === rules.length - 1}
                  title="Lower priority"
                  className="text-slate-400 hover:text-slate-600 disabled:opacity-30"
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
                <button onClick={() => startEdit(r)} title="Edit" className="text-slate-400 hover:text-slate-600">
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  onClick={() => commit(api.deleteAutoRule(r.id))}
                  title="Delete"
                  className="text-slate-400 hover:text-rose-600"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div className="space-y-2 border-t border-slate-100 pt-3">
        <div className="flex items-center gap-2">
          <input
            value={draft.pattern}
            onChange={(e) => setDraft({ ...draft, pattern: e.target.value })}
            onKeyDown={(e) => e.key === "Enter" && save()}
            placeholder={draft.match_type === "regex" ? "e.g. door\\s*dash|uber eats" : "e.g. doordash"}
            className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 font-mono text-xs"
          />
          <select
            value={draft.match_type}
            onChange={(e) => setDraft({ ...draft, match_type: e.target.value as RuleMatchType })}
            className="rounded border border-slate-300 bg-white px-1.5 py-1 text-xs"
          >
            <option value="contains">Contains</option>
            <option value="regex">Regex</option>
          </select>
          <span className="text-slate-400">→</span>
          <select
            value={draft.category}
            onChange={(e) => setDraft({ ...draft, category: e.target.value })}
            className="rounded border border-slate-300 bg-white px-1.5 py-1 text-xs"
          >
            {categories.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
          <button
            onClick={save}
            disabled={!draft.pattern.trim() || !!previewError}
            className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-xs text-white hover:bg-slate-700 disabled:opacity-40"
          >
            {editingId ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
            {editingId ? "Save" : "Add rule"}
          </button>
          {editingId && (
            <button onClick={cancelEdit} title="Cancel" className="text-slate-400 hover:text-slate-600">
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {previewError && <div className="text-xs text-rose-600">{previewError}</div>}
        {preview && (
          <div className="rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">
            {preview.match_count === 0 ? (
              <>Matches nothing in the last {preview.window_days} days.</>
            ) : (
              <>
                <div>
                  Matches <strong>{preview.match_count}</strong> transaction
                  {preview.match_count === 1 ? "" : "s"} totalling{" "}
                  <strong>{formatCurrencyCents(preview.total)}</strong> in the last{" "}
                  {preview.window_days} days:
                </div>
                <ul className="mt-1 space-y-0.5 text-slate-500">
                  {preview.sample.map((t, i) => (
                    <li key={i} className="flex gap-2">
                      <span className="tabular-nums">{t.date}</span>
                      <span className="min-w-0 flex-1 truncate">{t.name}</span>
                      <span className="tabular-nums">{formatCurrencyCents(t.amount)}</span>
                    </li>
                  ))}
                  {preview.match_count > preview.sample.length && (
                    <li className="text-slate-400">
                      …and {preview.match_count - preview.sample.length} more
                    </li>
                  )}
                </ul>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
