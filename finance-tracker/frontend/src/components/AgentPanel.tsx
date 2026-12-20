import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Loader2, Send, Sparkles, X } from "lucide-react";
import { api, formatCurrencyCents } from "../services/api";
import type { AgentAction, AgentMessage, AgentStatus, AgentTraceEntry } from "../types";

type ProposalState = "pending" | "applying" | "applied" | "dismissed" | "failed";

interface ActionItem {
  action: AgentAction;
  state: ProposalState;
  error?: string;
}

interface Turn {
  role: "user" | "assistant";
  content: string;
  actions?: ActionItem[];
  trace?: AgentTraceEntry[];
  model?: string | null;
}

const STATE_NOTE: Record<ProposalState, string> = {
  pending: "waiting for the person to click Apply",
  applying: "being applied",
  applied: "applied",
  dismissed: "dismissed by the person",
  failed: "failed to apply",
};

/** What the model is told about an earlier reply: its text plus what became of its actions. */
function historyContent(t: Turn): string {
  if (t.role === "user") return t.content;
  const rejected = (t.trace ?? []).filter((e) => e.tool === "action_rejected");
  if (!t.actions?.length && rejected.length === 0) return t.content;
  const lines = [
    ...(t.actions ?? []).map(
      (a) => `- ${a.action.description}: ${STATE_NOTE[a.state]}${a.error ? ` (${a.error})` : ""}`
    ),
    ...rejected.map((e) => `- rejected, never shown to the person: ${e.error}`),
  ];
  return `${t.content}\n\n[app note: actions attached to this message]\n${lines.join("\n")}`;
}

const STARTERS = [
  "Where did my money go in the last 30 days?",
  "What's sitting in Other that should have its own category? Suggest rules.",
  "Which subscriptions and recurring charges am I paying for?",
  "How has my food spending changed month to month?",
];

const PROVIDER_LABEL: Record<string, string> = {
  anthropic: "Claude API",
  claude_code: "Claude Code",
};

export function AgentPanel({ onApplied }: { onApplied: () => void }) {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.agentStatus().then(setStatus).catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [turns, busy]);

  const send = async (text: string) => {
    const question = text.trim();
    if (!question || busy) return;
    const next: Turn[] = [...turns, { role: "user", content: question }];
    setTurns(next);
    setInput("");
    setBusy(true);
    setError(null);
    try {
      const history: AgentMessage[] = next.map((t) => ({ role: t.role, content: historyContent(t) }));
      const res = await api.agentChat(history);
      const index = next.length;
      const items: ActionItem[] = res.actions.map((action) => ({
        action,
        state: res.apply_now ? "applying" : "pending",
      }));
      setTurns([
        ...next,
        { role: "assistant", content: res.reply, actions: items, trace: res.trace, model: res.model },
      ]);
      // The person told the analyst to make the change, so carry it out now.
      if (res.apply_now && items.length > 0) await runActions(index, items.map((_, j) => j), res.actions);
    } catch (e: any) {
      setError(String(e.message).replace(/^\d+ [^:]*: /, ""));
      setTurns(turns); // drop the unanswered question so it can be retried
      setInput(question);
    } finally {
      setBusy(false);
    }
  };

  const patchAction = (turn: number, index: number, patch: Partial<ActionItem>) =>
    setTurns((ts) =>
      ts.map((t, i) =>
        i === turn ? { ...t, actions: t.actions?.map((a, j) => (j === index ? { ...a, ...patch } : a)) } : t
      )
    );

  /** Applies the given actions of a turn, in order, and records each outcome. */
  const runActions = async (turn: number, indexes: number[], actions: AgentAction[]) => {
    indexes.forEach((j) => patchAction(turn, j, { state: "applying", error: undefined }));
    try {
      const { results } = await api.agentApply(indexes.map((j) => actions[j]));
      results.forEach((r, k) =>
        patchAction(turn, indexes[k], r.ok ? { state: "applied" } : { state: "failed", error: r.error })
      );
    } catch (e: any) {
      const message = String(e.message).replace(/^\d+ [^:]*: /, "");
      indexes.forEach((j) => patchAction(turn, j, { state: "failed", error: message }));
    }
    onApplied();
  };

  const applyOne = (turn: number, index: number) =>
    runActions(turn, [index], (turns[turn].actions ?? []).map((a) => a.action));

  const applyAll = (turn: number) => {
    const items = turns[turn].actions ?? [];
    const open = items.flatMap((a, j) => (a.state === "pending" || a.state === "failed" ? [j] : []));
    return runActions(turn, open, items.map((a) => a.action));
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Sparkles className="h-4 w-4 text-indigo-500" />
              Spending analyst
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Ask about your spending, or tell it to recategorise things: it can create
              categories, add, change or remove auto-rules, and set categories by hand. Changes
              you ask for are made straight away; ideas it offers wait for you to click Apply.
              Your transactions are sent to Anthropic to answer.
            </p>
          </div>
          {status && (
            <div className="shrink-0 text-right text-[11px] text-slate-500">
              {status.available ? (
                <>
                  <div className="font-medium text-slate-700">
                    {PROVIDER_LABEL[status.provider ?? ""] ?? status.provider}
                  </div>
                  <div>{status.model}</div>
                </>
              ) : (
                <div className="font-medium text-rose-600">Not configured</div>
              )}
            </div>
          )}
        </div>
        {status && !status.available && (
          <div className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {status.detail}
          </div>
        )}
      </div>

      {turns.length === 0 && status?.available && (
        <div className="grid grid-cols-2 gap-2">
          {STARTERS.map((s) => (
            <button
              key={s}
              onClick={() => send(s)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-sm text-slate-700 hover:border-indigo-300 hover:bg-indigo-50"
            >
              {s}
            </button>
          ))}
        </div>
      )}

      {turns.map((t, i) =>
        t.role === "user" ? (
          <div key={i} className="flex justify-end">
            <div className="max-w-[80%] whitespace-pre-wrap rounded-xl bg-indigo-600 px-4 py-2 text-sm text-white">
              {t.content}
            </div>
          </div>
        ) : (
          <div key={i} className="space-y-3 rounded-xl border border-slate-200 bg-white p-5">
            <Markdown text={t.content} />

            {(t.actions?.length ?? 0) > 0 && (
              <div className="space-y-2 border-t border-slate-100 pt-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    {t.actions!.every((a) => a.state === "applied") ? "Changes made" : "Changes"}
                  </div>
                  {t.actions!.filter((a) => a.state === "pending" || a.state === "failed").length > 1 && (
                    <button
                      onClick={() => applyAll(i)}
                      className="rounded bg-indigo-600 px-2 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                    >
                      Apply all
                    </button>
                  )}
                </div>
                {t.actions!.map((a, j) => (
                  <ProposalRow
                    key={j}
                    state={a.state}
                    error={a.error}
                    reason={a.action.reason}
                    onApply={() => applyOne(i, j)}
                    onDismiss={() => patchAction(i, j, { state: "dismissed" })}
                  >
                    <span className="font-medium text-slate-800">{a.action.description}</span>
                    {a.action.effect && a.action.effect.match_count > 0 && (
                      <span className="text-[11px] tabular-nums text-slate-400">
                        {a.action.effect.match_count} txn{a.action.effect.match_count === 1 ? "" : "s"} ·{" "}
                        {formatCurrencyCents(a.action.effect.total)} in the last{" "}
                        {a.action.effect.window_days === 365 ? "year" : `${a.action.effect.window_days} days`}
                        {a.action.effect.set_by_hand
                          ? ` · ${a.action.effect.set_by_hand} set by hand won't move`
                          : ""}
                      </span>
                    )}
                  </ProposalRow>
                ))}
              </div>
            )}

            {t.trace && t.trace.length > 0 && (
              <details className="text-[11px] text-slate-400">
                <summary className="cursor-pointer hover:text-slate-600">
                  How this was produced{t.model ? ` · ${t.model}` : ""}
                </summary>
                <ul className="mt-1 space-y-0.5 font-mono">
                  {t.trace.map((e, k) => (
                    <li key={k} className={e.error ? "text-rose-500" : ""}>
                      {e.tool}({JSON.stringify(e.input)}){e.error ? ` — ${e.error}` : ""}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )
      )}

      {busy && (
        <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-5 py-4 text-sm text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" />
          Analysing your spending… this can take a minute or two.
        </div>
      )}

      {error && (
        <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          {error}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
        className="flex items-end gap-2 rounded-xl border border-slate-200 bg-white p-3"
      >
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send(input);
            }
          }}
          rows={2}
          disabled={busy || !status?.available}
          placeholder="Ask about your spending…"
          className="min-w-0 flex-1 resize-none rounded-md border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:outline-none disabled:bg-slate-50"
        />
        <button
          type="submit"
          disabled={busy || !input.trim() || !status?.available}
          className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Send className="h-4 w-4" />
          Ask
        </button>
        {turns.length > 0 && !busy && (
          <button
            type="button"
            onClick={() => {
              setTurns([]);
              setError(null);
            }}
            className="rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50"
          >
            New chat
          </button>
        )}
      </form>
      <div ref={bottomRef} />
    </div>
  );
}

function ProposalRow({
  state,
  error,
  reason,
  onApply,
  onDismiss,
  children,
}: {
  state: ProposalState;
  error?: string;
  reason: string;
  onApply: () => void;
  onDismiss: () => void;
  children: React.ReactNode;
}) {
  if (state === "dismissed") return null;
  return (
    <div className="rounded-lg border border-slate-200 px-3 py-2">
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          {children}
        </div>
        {state === "applied" ? (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600">
            <Check className="h-3.5 w-3.5" /> Applied
          </span>
        ) : state === "applying" ? (
          <Loader2 className="h-4 w-4 animate-spin text-slate-400" />
        ) : (
          <>
            <button
              onClick={onApply}
              className="rounded border border-indigo-300 px-2 py-0.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
            >
              {state === "failed" ? "Retry" : "Apply"}
            </button>
            <button onClick={onDismiss} title="Dismiss" className="text-slate-400 hover:text-slate-600">
              <X className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
      {reason && <div className="mt-1 text-xs text-slate-500">{reason}</div>}
      {error && <div className="mt-1 text-xs text-rose-600">{error}</div>}
    </div>
  );
}

/** Wrap a tag for react-markdown, dropping its `node` prop so it never reaches the DOM. */
function md(Tag: keyof JSX.IntrinsicElements, className: string) {
  return ({ node: _node, ...props }: any) => <Tag className={className} {...props} />;
}

function Markdown({ text }: { text: string }) {
  return (
    <div className="space-y-3 text-sm leading-relaxed text-slate-700">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: md("h3", "text-base font-semibold text-slate-900"),
          h2: md("h3", "text-base font-semibold text-slate-900"),
          h3: md("h4", "text-sm font-semibold text-slate-900"),
          ul: md("ul", "list-disc space-y-1 pl-5"),
          ol: md("ol", "list-decimal space-y-1 pl-5"),
          strong: md("strong", "font-semibold text-slate-900"),
          code: md("code", "rounded bg-slate-100 px-1 py-0.5 text-xs"),
          table: ({ node: _node, ...props }: any) => (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-sm" {...props} />
            </div>
          ),
          th: md(
            "th",
            "border-b border-slate-200 px-2 py-1 text-left text-xs font-medium uppercase tracking-wide text-slate-500"
          ),
          td: md("td", "border-b border-slate-100 px-2 py-1 align-top"),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
