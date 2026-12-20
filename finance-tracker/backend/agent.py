"""Spending analyst agent.

Answers questions about the user's spending and prepares changes to how it is
categorized: new categories, new/changed/removed auto-rules, and hand-set
categories for a merchant or a single transaction. Each change is an "action".
Nothing is written here: the reply carries the validated actions plus
``apply_now`` (true when the user told the agent to make the change), and the
app applies them through ``POST /agent/apply`` — at once when ``apply_now`` is
set, otherwise when the user clicks Apply.

Two providers, picked by ``AGENT_PROVIDER`` (default ``auto``):

- ``anthropic``   — Claude API with a tool-use loop. The model queries the
                    data through the tools below. Needs ``ANTHROPIC_API_KEY``
                    (or another credential the Anthropic SDK can resolve).
- ``claude_code`` — the local ``claude`` CLI in headless mode, using whatever
                    login Claude Code already has. It runs with every tool
                    disabled, so it gets a snapshot of the data in the prompt
                    instead of querying it.

``auto`` uses ``anthropic`` when an API key is set, otherwise ``claude_code``
when the CLI is installed. To add another provider, write a function with the
signature of ``_run_anthropic`` and register it in ``_PROVIDERS``.

Either way, the transactions being analysed are sent to Anthropic.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from collections import defaultdict
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional

from dotenv import load_dotenv

from income import compile_rule_pattern

load_dotenv()

DEFAULT_MODEL = "claude-opus-5-5"
MAX_TOOL_ROUNDS = 16
MAX_WINDOW_DAYS = 365
CLI_TIMEOUT_SECONDS = 300
CLI_SNAPSHOT_DAYS = 365

_KEY_RE = re.compile(r"^[a-z0-9_]{1,40}$")


class AgentError(Exception):
    """A failure the user should see as-is (bad config, provider error)."""


# --- Data access -------------------------------------------------------------


class AgentData:
    """What the agent can see. ``breakdown(window_days)`` returns the same
    structure as ``GET /spending`` so the agent's numbers match the UI."""

    def __init__(
        self,
        breakdown: Callable[[int], Dict[str, Any]],
        overview: Callable[[], Dict[str, Any]],
        categories: List[Dict[str, Any]],
        rules: List[Dict[str, Any]],
        manual_merchants: Optional[Dict[str, str]] = None,
    ):
        self._breakdown = breakdown
        self._cache: Dict[int, List[Dict[str, Any]]] = {}
        self.overview = overview
        self.categories = categories
        self.rules = rules
        self.manual_merchants = manual_merchants or {}
        self._refs: Optional[Dict[str, Dict[str, Any]]] = None

    def category_keys(self) -> set:
        return {c["key"] for c in self.categories}

    def category_label(self, key: str) -> str:
        return next((c["label"] for c in self.categories if c["key"] == key), key)

    def transactions(self, window_days: int) -> List[Dict[str, Any]]:
        window = max(1, min(int(window_days), MAX_WINDOW_DAYS))
        if window not in self._cache:
            rows = [
                t
                for bucket in self._breakdown(window)["categories"]
                for t in bucket["transactions"]
            ]
            rows.sort(key=lambda t: t["date"], reverse=True)
            self._cache[window] = rows
        return self._cache[window]

    def refs(self) -> Dict[str, Dict[str, Any]]:
        """Short handles ("t12") for single transactions, so the model never
        has to copy long ids. Stable within one turn."""
        if self._refs is None:
            self._refs = {}
            for i, t in enumerate(self.transactions(MAX_WINDOW_DAYS)):
                if t.get("transaction_id"):
                    self._refs[f"t{i}"] = t
        return self._refs

    def ref_of(self, t: Dict[str, Any]) -> Optional[str]:
        by_id = getattr(self, "_ref_by_id", None)
        if by_id is None:
            by_id = self._ref_by_id = {t["transaction_id"]: r for r, t in self.refs().items()}
        return by_id.get(t.get("transaction_id"))


class Proposals:
    """Changes the agent prepared during one turn."""

    def __init__(self) -> None:
        self.actions: List[Dict[str, Any]] = []
        self.apply_now = False
        self.rejected: List[str] = []

    def category_keys(self) -> set:
        return {a["key"] for a in self.actions if a["type"] == "create_category"}

    def category_label(self, key: str) -> Optional[str]:
        return next((a["label"] for a in self.actions if a["type"] == "create_category" and a["key"] == key), None)


# --- Tool implementations (shared by both providers) -------------------------

_GROUPERS: Dict[str, Callable[[Dict[str, Any]], str]] = {
    "category": lambda t: t["category"],
    "merchant": lambda t: t["merchant_key"] or t["name"],
    "account": lambda t: t["account_name"] or "unknown",
    "month": lambda t: t["date"][:7],
    "week": lambda t: datetime.fromisoformat(t["date"][:10]).strftime("%G-W%V"),
    "weekday": lambda t: datetime.fromisoformat(t["date"][:10]).strftime("%A"),
}


def _row(t: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "date": t["date"],
        "description": t["name"],
        "amount": t["amount"],
        "category": t["category"],
        "categorized_by": t.get("category_source", "default"),
        "account": t["account_name"],
        "merchant_key": t.get("merchant_key"),
        "is_refund": bool(t.get("is_refund")),
        # Charge cadence for recurring merchants: detected from history, or set by the user.
        "frequency": t.get("frequency"),
    }


def _match_text(t: Dict[str, Any]) -> str:
    return t.get("match_text") or t["name"]


def query_transactions(
    data: AgentData,
    window_days: int = 90,
    category: Optional[str] = None,
    description_regex: Optional[str] = None,
    min_amount: Optional[float] = None,
    max_amount: Optional[float] = None,
    account_contains: Optional[str] = None,
    group_by: Optional[str] = None,
    limit: int = 50,
) -> Dict[str, Any]:
    rows = data.transactions(window_days)
    if category:
        rows = [t for t in rows if t["category"] == category]
    if description_regex:
        rx = compile_rule_pattern(description_regex, "regex")
        rows = [t for t in rows if rx.search(_match_text(t))]
    if min_amount is not None:
        rows = [t for t in rows if t["amount"] >= float(min_amount)]
    if max_amount is not None:
        rows = [t for t in rows if t["amount"] <= float(max_amount)]
    if account_contains:
        needle = account_contains.lower()
        rows = [t for t in rows if needle in (t["account_name"] or "").lower()]

    limit = max(1, min(int(limit), 300))
    out: Dict[str, Any] = {
        "window_days": max(1, min(int(window_days), MAX_WINDOW_DAYS)),
        "match_count": len(rows),
        "total": round(sum(t["amount"] for t in rows), 2),
    }
    if group_by:
        if group_by not in _GROUPERS:
            raise ValueError(f"group_by must be one of {sorted(_GROUPERS)}")
        groups: Dict[str, List[float]] = defaultdict(list)
        for t in rows:
            groups[_GROUPERS[group_by](t)].append(t["amount"])
        ordered = sorted(groups.items(), key=lambda kv: sum(kv[1]), reverse=True)
        if group_by in ("month", "week"):
            ordered = sorted(groups.items())
        out["group_count"] = len(ordered)
        out["groups"] = [
            {
                group_by: key,
                "total": round(sum(v), 2),
                "count": len(v),
                "average": round(sum(v) / len(v), 2),
            }
            for key, v in ordered[:limit]
        ]
        out["groups_truncated"] = len(ordered) > limit
    else:
        out["transactions"] = [{"ref": data.ref_of(t), **_row(t)} for t in rows[:limit]]
        out["transactions_truncated"] = len(rows) > limit
    return out


def preview_rule(
    data: AgentData, pattern: str, match_type: str = "contains", window_days: int = MAX_WINDOW_DAYS
) -> Dict[str, Any]:
    rx = compile_rule_pattern(pattern, match_type)
    rows = [t for t in data.transactions(window_days) if rx.search(_match_text(t))]
    by_cat: Dict[str, int] = defaultdict(int)
    for t in rows:
        by_cat[t["category"]] += 1
    return {
        "window_days": max(1, min(int(window_days), MAX_WINDOW_DAYS)),
        "match_count": len(rows),
        "total": round(sum(t["amount"] for t in rows), 2),
        "current_categories": dict(by_cat),
        # Hand-set categories beat every rule, so these would not move.
        "set_by_hand": sum(1 for t in rows if t.get("category_source") == "manual"),
        "sample": [_row(t) for t in rows[:8]],
    }


ACTION_TYPES = (
    "create_category", "create_rule", "update_rule", "delete_rule",
    "set_merchant_category", "set_transaction_category",
)


def _rule_text(r: Dict[str, Any]) -> str:
    kind = " (regex)" if r.get("match_type") == "regex" else ""
    return f'"{r["pattern"]}"{kind}'


def validate_action(data: AgentData, proposals: Proposals, raw: Dict[str, Any]) -> Dict[str, Any]:
    """Check one action the model asked for and return it in the exact shape
    ``POST /agent/apply`` executes, with a plain-language ``description`` and
    the ``effect`` it would have. Raises ValueError with a reason otherwise."""
    if not isinstance(raw, dict):
        raise ValueError("each action must be an object")
    kind = raw.get("type")
    if kind not in ACTION_TYPES:
        raise ValueError(f"type must be one of {list(ACTION_TYPES)}")
    reason = str(raw.get("reason") or "").strip()
    known = data.category_keys() | proposals.category_keys()

    def label(key: str) -> str:
        return proposals.category_label(key) or data.category_label(key)

    def need_category(key: Any) -> str:
        if key not in known:
            raise ValueError(
                f"unknown category {key!r}. Existing: {sorted(data.category_keys())}. "
                "Add a create_category action before this one to make a new one."
            )
        return key

    def rule_effect(pattern: str, match_type: str) -> Dict[str, Any]:
        p = preview_rule(data, pattern, match_type)
        return {"match_count": p["match_count"], "total": p["total"],
                "set_by_hand": p["set_by_hand"], "window_days": p["window_days"]}

    if kind == "create_category":
        key = str(raw.get("key") or "").strip().lower()
        name = str(raw.get("label") or "").strip()
        if not _KEY_RE.match(key):
            raise ValueError("key must be lowercase letters, digits and underscores")
        if not name:
            raise ValueError("label is empty")
        if key in known:
            raise ValueError(f"category {key!r} already exists — use it directly")
        return {"type": kind, "key": key, "label": name,
                "show_frequency": bool(raw.get("show_frequency", False)), "reason": reason,
                "description": f'Create category "{name}"'}

    if kind == "create_rule":
        pattern = str(raw.get("pattern") or "").strip()
        match_type = raw.get("match_type") or "contains"
        if match_type not in ("contains", "regex"):
            raise ValueError("match_type must be 'contains' or 'regex'")
        category = need_category(raw.get("category"))
        position = raw.get("position") or "bottom"
        if position not in ("top", "bottom"):
            raise ValueError("position must be 'top' or 'bottom'")
        effect = rule_effect(pattern, match_type)  # also validates the pattern
        existing = next((r for r in data.rules if r["pattern"].lower() == pattern.lower()
                         and r.get("match_type", "contains") == match_type), None)
        if existing:
            # Same pattern already has a rule: change that rule instead of
            # adding a second one that the first would shadow.
            return validate_action(data, proposals, {
                "type": "update_rule", "rule_id": existing["id"], "category": category,
                "enabled": True, "reason": reason,
            })
        if effect["match_count"] == 0:
            raise ValueError(f"pattern matches no spending in the last {effect['window_days']} days")
        return {"type": kind, "pattern": pattern, "match_type": match_type, "category": category,
                "position": position, "reason": reason, "effect": effect,
                "description": f"New rule: {_rule_text({'pattern': pattern, 'match_type': match_type})} → {label(category)}"
                               + (" (checked first)" if position == "top" else "")}

    if kind in ("update_rule", "delete_rule"):
        rule = next((r for r in data.rules if r["id"] == raw.get("rule_id")), None)
        if not rule:
            raise ValueError(f"no rule with rule_id {raw.get('rule_id')!r}; ids are listed under auto_rules")
        if kind == "delete_rule":
            return {"type": kind, "rule_id": rule["id"], "reason": reason,
                    "effect": rule_effect(rule["pattern"], rule.get("match_type", "contains")),
                    "description": f"Delete rule {_rule_text(rule)} → {label(rule['category'])}"}
        out: Dict[str, Any] = {"type": kind, "rule_id": rule["id"], "reason": reason}
        changes = []
        if raw.get("category") is not None and raw["category"] != rule["category"]:
            out["category"] = need_category(raw["category"])
            changes.append(f"send to {label(out['category'])} instead of {label(rule['category'])}")
        new_pattern = raw.get("pattern")
        new_type = raw.get("match_type")
        if (new_pattern is not None and str(new_pattern).strip() != rule["pattern"]) or (
            new_type is not None and new_type != rule.get("match_type", "contains")
        ):
            out["pattern"] = str(new_pattern if new_pattern is not None else rule["pattern"]).strip()
            out["match_type"] = new_type or rule.get("match_type", "contains")
            if out["match_type"] not in ("contains", "regex"):
                raise ValueError("match_type must be 'contains' or 'regex'")
            changes.append(f"match {_rule_text(out)}")
        if raw.get("enabled") is not None and bool(raw["enabled"]) != bool(rule.get("enabled", True)):
            out["enabled"] = bool(raw["enabled"])
            changes.append("turn on" if out["enabled"] else "turn off")
        if raw.get("position") == "top":
            out["position"] = "top"
            changes.append("check first")
        if not changes:
            raise ValueError("this rule already does exactly that — nothing to change")
        out["effect"] = rule_effect(out.get("pattern", rule["pattern"]),
                                    out.get("match_type", rule.get("match_type", "contains")))
        out["description"] = f"Change rule {_rule_text(rule)}: " + ", ".join(changes)
        return out

    if kind == "set_merchant_category":
        merchant = str(raw.get("merchant_key") or "").strip()
        category = need_category(raw.get("category"))
        rows = [t for t in data.transactions(MAX_WINDOW_DAYS)
                if t.get("merchant_key") == merchant and t.get("category_scope") != "transaction"]
        if not rows:
            raise ValueError(f"no merchant_key {merchant!r} in the data; copy it exactly from the transactions")
        if all(t["category"] == category and t.get("category_source") == "manual" for t in rows):
            raise ValueError("that merchant is already set by hand to this category")
        return {"type": kind, "merchant_key": merchant, "category": category, "reason": reason,
                "effect": {"match_count": len(rows), "total": round(sum(t["amount"] for t in rows), 2),
                           "window_days": MAX_WINDOW_DAYS},
                "description": f'Set every "{rows[0]["name"][:40]}" transaction to {label(category)} by hand'}

    # set_transaction_category
    t = data.refs().get(str(raw.get("ref") or ""))
    if not t:
        raise ValueError(f"no transaction with ref {raw.get('ref')!r}")
    category = need_category(raw.get("category"))
    if t["category"] == category:
        raise ValueError("that transaction is already in this category")
    return {"type": kind, "transaction_id": t["transaction_id"], "category": category, "reason": reason,
            "effect": {"match_count": 1, "total": t["amount"], "window_days": MAX_WINDOW_DAYS},
            "description": f'Set "{t["name"][:40]}" ({t["date"]}, ${t["amount"]:,.2f}) to {label(category)}'}


def propose_actions(
    data: AgentData, proposals: Proposals, actions: List[Dict[str, Any]], apply_now: bool = False
) -> Dict[str, Any]:
    """Validate and record actions. Returns a per-action verdict so the model
    can fix the ones that were rejected."""
    results = []
    for raw in actions or []:
        try:
            action = validate_action(data, proposals, raw)
            if any(action == a for a in proposals.actions):
                raise ValueError("already recorded this turn")
            proposals.actions.append(action)
            results.append({"ok": True, "recorded": action["description"], "effect": action.get("effect")})
        except (ValueError, TypeError, KeyError, AttributeError) as e:
            what = raw.get("type") if isinstance(raw, dict) else "action"
            proposals.rejected.append(f"{what}: {e}")
            results.append({"ok": False, "error": str(e)})
    proposals.apply_now = proposals.apply_now or bool(apply_now)
    return {
        "results": results,
        "note": ("The app applies the recorded actions as soon as you finish replying."
                 if proposals.apply_now else
                 "Recorded. The person sees each with an Apply button."),
    }


_ACTION_DOC = """Each action is an object with a "type" and a one-sentence "reason":
- {"type":"create_category","key":"snake_case","label":"Name","show_frequency":false}
- {"type":"create_rule","pattern":"...","match_type":"contains"|"regex","category":"key","position":"bottom"|"top"}
- {"type":"update_rule","rule_id":"...", any of "category","pattern","match_type","enabled","position":"top"}
- {"type":"delete_rule","rule_id":"..."}
- {"type":"set_merchant_category","merchant_key":"...","category":"key"}  (a hand-set category for the whole merchant; beats every rule)
- {"type":"set_transaction_category","ref":"t12","category":"key"}  (one transaction only)"""

TOOLS: List[Dict[str, Any]] = [
    {
        "name": "get_overview",
        "description": (
            "Snapshot of the user's finances: net worth, estimated monthly income and "
            "spending, spending by category for the last 30 and 90 days, the spending "
            "categories, the existing auto-categorization rules, and the date range of "
            "available data. Call this first."
        ),
        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "query_transactions",
        "description": (
            "Filter and optionally aggregate spending transactions. Transfers between the "
            "user's own accounts and credit card payments are already excluded, so totals "
            "match what the app shows. With group_by you get totals per group; without it "
            "you get individual transactions, newest first. Amounts are positive dollars spent."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "window_days": {"type": "integer", "description": "Look back this many days from today (1-365). Default 90."},
                "category": {"type": "string", "description": "Only this category key."},
                "description_regex": {"type": "string", "description": "Case-insensitive regex searched in the bank description."},
                "min_amount": {"type": "number"},
                "max_amount": {"type": "number"},
                "account_contains": {"type": "string", "description": "Case-insensitive substring of the account name."},
                "group_by": {"type": "string", "enum": sorted(_GROUPERS)},
                "limit": {"type": "integer", "description": "Max rows or groups returned (default 50, max 300)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "preview_rule",
        "description": (
            "Test an auto-categorization pattern against the last year of spending "
            "before proposing it. Returns how many transactions match, their total, the "
            "categories they are in now, how many are set by hand (those won't move), and "
            "a sample — check the sample for false positives."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "match_type": {"type": "string", "enum": ["contains", "regex"], "description": "contains = case-insensitive substring (default); regex = case-insensitive Python regex."},
            },
            "required": ["pattern"],
            "additionalProperties": False,
        },
    },
    {
        "name": "propose_actions",
        "description": (
            "Record changes to categories, auto-rules and hand-set categories. Nothing is "
            "written by this call: with apply_now false the person gets an Apply button per "
            "action; with apply_now true the app applies them as soon as your reply ends. "
            "Set apply_now true only when the person told you to make the change. The result "
            "says, per action, whether it was recorded or why it was rejected — fix and "
            "resend the rejected ones.\n" + _ACTION_DOC
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "actions": {"type": "array", "items": {"type": "object"}},
                "apply_now": {"type": "boolean"},
            },
            "required": ["actions"],
            "additionalProperties": False,
        },
    },
]


def _execute_tool(name: str, args: Dict[str, Any], data: AgentData, proposals: Proposals) -> Any:
    if name == "get_overview":
        return data.overview()
    if name == "query_transactions":
        return query_transactions(data, **args)
    if name == "preview_rule":
        return preview_rule(data, **args)
    if name == "propose_actions":
        return propose_actions(data, proposals, args.get("actions") or [], bool(args.get("apply_now")))
    raise ValueError(f"unknown tool {name!r}")


# --- Prompts -----------------------------------------------------------------

_SHARED_PROMPT = """\
You are the spending analyst built into a personal finance tracker. The person \
you are talking to is the owner of this data, looking at their own accounts in \
a local app. They want to understand where their money goes and keep their \
spending well organised.

How the app categorises spending, so you can reason about it:
- Every spending transaction lands in exactly one category. In order, the \
category comes from: a category the user picked by hand for that merchant \
("manual"), then the first matching auto-categorization rule ("rule"), then \
the recurring-charge detector ("detected"), and otherwise the catch-all \
"other" ("default").
- Bank descriptions are noisy: the same merchant shows up with different store \
names, dates and reference numbers appended. That is why rules match on a \
substring or regex of the description rather than on an exact merchant name.
- Internal transfers and credit card payments are already removed, so the \
figures you see are real spending.

When you analyse, ground every figure in the data you were given and say which \
period it covers. Lead with what the person asked; mention something they did \
not ask about only when it is large enough to matter. If the data cannot \
answer a question (for example, history does not go back far enough), say so \
plainly rather than estimating.

You can change how spending is categorised, through actions: create a \
category; create, change, turn off, reorder or delete an auto-rule; set a \
merchant's category by hand; set one transaction's category. The overview \
lists every rule in the order it is checked, with its rule_id, and the \
merchants whose category was set by hand.

Work out which action actually produces the result the person wants, using \
the precedence above:
- Transactions whose categorized_by is "manual" ignore rules. To move them, \
use set_merchant_category (or set_transaction_category for a check or a \
single item), not a rule.
- The first matching rule wins. If an existing rule already catches the \
merchant, change that rule (update_rule) rather than adding a second one \
behind it. A narrower exception to a broad rule goes in with position "top".
- Prefer the simplest pattern that catches the merchant and nothing else: a \
plain "contains" pattern when one distinctive word does it, a regex only when \
needed. Check what a pattern matches before using it.
- Reuse existing categories where they fit; create one only when a meaningful \
amount of spending has no natural home.

Acting versus suggesting. When the person tells you to make a change \
("move X to Y", "do it", "apply them", "yes"), prepare the complete set of \
actions and mark them to be applied now: the app carries them out the moment \
your reply ends, so describe them as done ("I've moved…") and say what \
changed. When you are offering an idea they did not ask for, leave them as \
suggestions: the person gets an Apply button for each. Never tell the person \
to go and edit rules or pick categories themselves when an action can do it, \
and never refer to Apply buttons unless you attached suggestions in this same \
reply. Earlier assistant messages carry an [app note] saying which of their \
actions were applied, are still waiting, or were rejected; trust those notes \
over your own earlier wording, and do not repeat an action that was applied.

Write for a chat panel: short paragraphs, plain markdown, tables only for \
genuinely tabular comparisons. Dollar amounts to the nearest dollar unless \
cents matter.
"""

_API_PROMPT = _SHARED_PROMPT + """
You have tools to query the data and to record actions (propose_actions). \
Start with get_overview unless the conversation already contains it.
"""

_CLI_PROMPT = _SHARED_PROMPT + """
You have no tools in this session. Everything you can know about the person's \
finances is in the data snapshot in the message; work only from that.

Each spending row has a ref (like t12) and a merchant_key; use them in \
actions exactly as given.

To make or suggest changes, end your reply with one fenced block exactly like \
this (omit the block entirely when there is nothing to change):

```actions
{"apply_now": true,
 "actions": [{"type": "update_rule", "rule_id": "ab12cd34ef56", "category": "groceries", "reason": "..."}]}
```

"apply_now" is true when the person told you to make the change, false when \
you are only suggesting. Actions run in the order listed.
""" + _ACTION_DOC + """

The app removes this block from what the person sees. It checks every action \
and tells the person about any it could not use, so do not guess at ids, refs \
or merchant keys.
"""


# --- Provider: Anthropic API -------------------------------------------------


def _run_anthropic(
    messages: List[Dict[str, str]], data: AgentData, proposals: Proposals
) -> Dict[str, Any]:
    import anthropic

    model = os.getenv("AGENT_MODEL") or DEFAULT_MODEL
    effort = os.getenv("AGENT_EFFORT") or "medium"
    client = anthropic.Anthropic()

    convo: List[Dict[str, Any]] = [{"role": m["role"], "content": m["content"]} for m in messages]
    trace: List[Dict[str, Any]] = []

    try:
        for _ in range(MAX_TOOL_ROUNDS):
            response = client.beta.messages.create(
                model=model,
                max_tokens=16000,
                system=_API_PROMPT,
                tools=TOOLS,
                messages=convo,
                output_config={"effort": effort},
                # If a safety classifier declines the request, the API retries
                # it on a fallback model instead of returning nothing.
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
            )
            if response.stop_reason == "refusal":
                raise AgentError("The model declined to answer this request.")
            if response.stop_reason == "max_tokens":
                raise AgentError("The answer was cut off because it hit the output limit. Try a narrower question.")

            # Keep the full content (thinking and tool_use blocks included) so
            # the next request continues the same turn.
            convo.append({"role": "assistant", "content": response.content})

            if response.stop_reason == "pause_turn":
                continue
            tool_uses = [b for b in response.content if b.type == "tool_use"]
            if not tool_uses:
                text = "".join(b.text for b in response.content if b.type == "text").strip()
                return {"reply": text, "trace": trace, "model": response.model}

            results = []
            for block in tool_uses:
                args = block.input if isinstance(block.input, dict) else {}
                entry: Dict[str, Any] = {"tool": block.name, "input": args}
                try:
                    result = _execute_tool(block.name, args, data, proposals)
                    results.append(
                        {
                            "type": "tool_result",
                            "tool_use_id": block.id,
                            "content": json.dumps(result, default=str),
                        }
                    )
                except (ValueError, TypeError, KeyError) as e:
                    entry["error"] = str(e)
                    results.append(
                        {
                            "type": "tool_result",
                            "tool_use_id": block.id,
                            "content": f"Error: {e}",
                            "is_error": True,
                        }
                    )
                trace.append(entry)
            convo.append({"role": "user", "content": results})
    except anthropic.AuthenticationError:
        raise AgentError("Anthropic rejected the API key. Check ANTHROPIC_API_KEY in backend/.env.")
    except anthropic.PermissionDeniedError as e:
        raise AgentError(f"The API key isn't allowed to do this: {e.message}")
    except anthropic.NotFoundError:
        raise AgentError(f"Model {model!r} was not found. Check AGENT_MODEL in backend/.env.")
    except anthropic.RateLimitError:
        raise AgentError("Rate limited by Anthropic. Try again in a minute.")
    except anthropic.APIStatusError as e:
        raise AgentError(f"Anthropic API error ({e.status_code}): {e.message}")
    except anthropic.APIConnectionError:
        raise AgentError("Couldn't reach the Anthropic API. Check your internet connection.")

    raise AgentError(f"The analysis didn't finish within {MAX_TOOL_ROUNDS} tool rounds. Try a narrower question.")


# --- Provider: Claude Code CLI -----------------------------------------------

_ACTIONS_BLOCK_RE = re.compile(r"```(?:actions|proposals)\s*\n(.*?)```", re.DOTALL)


def _snapshot(data: AgentData) -> str:
    """Everything the CLI provider gets to see, as text."""
    rows = data.transactions(CLI_SNAPSHOT_DAYS)
    lines = ["ref\tdate\tamount\tcategory\tcategorized_by\taccount\tmerchant_key\tdescription"]
    for t in rows:
        lines.append(
            "\t".join(
                [
                    data.ref_of(t) or "-",
                    t["date"],
                    f"{t['amount']:.2f}",
                    t["category"],
                    t.get("category_source", "default"),
                    (t["account_name"] or "").replace("\t", " "),
                    (t.get("merchant_key") or "").replace("\t", " "),
                    t["name"].replace("\t", " ").replace("\n", " "),
                ]
            )
        )
    return (
        "<overview>\n"
        + json.dumps(data.overview(), indent=1, default=str)
        + "\n</overview>\n\n"
        + f"<spending_transactions window_days=\"{CLI_SNAPSHOT_DAYS}\" count=\"{len(rows)}\" format=\"tsv\">\n"
        + "\n".join(lines)
        + "\n</spending_transactions>"
    )


def _absorb_cli_actions(reply: str, data: AgentData, proposals: Proposals) -> str:
    """Pull the ```actions block out of the reply and validate each entry
    through the same function the API provider's tool uses."""
    match = _ACTIONS_BLOCK_RE.search(reply)
    if not match:
        return reply
    cleaned = _ACTIONS_BLOCK_RE.sub("", reply).strip()
    try:
        block = json.loads(match.group(1))
    except json.JSONDecodeError:
        proposals.rejected.append("the actions block wasn't valid JSON, so nothing was captured")
        return cleaned
    if not isinstance(block, dict):
        proposals.rejected.append("the actions block had an unexpected shape")
        return cleaned
    actions = list(block.get("actions") or [])
    # Older block shape: separate "categories" and "rules" lists.
    actions += [{"type": "create_category", **c} for c in block.get("categories") or [] if isinstance(c, dict)]
    actions += [{"type": "create_rule", **r} for r in block.get("rules") or [] if isinstance(r, dict)]
    propose_actions(data, proposals, actions, bool(block.get("apply_now")))
    return cleaned


def _run_claude_code(
    messages: List[Dict[str, str]], data: AgentData, proposals: Proposals
) -> Dict[str, Any]:
    exe = shutil.which("claude")
    if not exe:
        raise AgentError("The `claude` CLI isn't on PATH. Install Claude Code or set ANTHROPIC_API_KEY.")

    history = messages[:-1]
    parts = [_snapshot(data)]
    if history:
        rendered = "\n\n".join(
            f"<{m['role']}>\n{m['content']}\n</{m['role']}>" for m in history
        )
        parts.append(f"<conversation_so_far>\n{rendered}\n</conversation_so_far>")
    parts.append(f"<question>\n{messages[-1]['content']}\n</question>")
    prompt = "\n\n".join(parts)

    cmd = [
        exe, "-p",
        "--output-format", "json",
        "--tools", "",                 # no file, shell or web access
        "--strict-mcp-config",         # none of the user's connected MCP servers
        "--no-session-persistence",    # don't write financial data into session history
        "--system-prompt", _CLI_PROMPT,
    ]
    if os.getenv("AGENT_MODEL"):
        cmd += ["--model", os.environ["AGENT_MODEL"]]

    # Run from an empty directory so no project CLAUDE.md or settings apply.
    with tempfile.TemporaryDirectory() as cwd:
        try:
            proc = subprocess.run(
                cmd, input=prompt, capture_output=True, text=True,
                cwd=cwd, timeout=CLI_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired:
            raise AgentError(f"Claude Code didn't answer within {CLI_TIMEOUT_SECONDS} seconds.")

    try:
        out = json.loads(proc.stdout)
    except json.JSONDecodeError:
        detail = (proc.stderr or proc.stdout or "").strip()[:400]
        raise AgentError(f"Claude Code failed (exit {proc.returncode}): {detail or 'no output'}")
    if out.get("is_error") or proc.returncode != 0:
        raise AgentError(f"Claude Code reported an error: {str(out.get('result') or out)[:400]}")

    reply = _absorb_cli_actions(str(out.get("result") or "").strip(), data, proposals)
    model = next(iter(out.get("modelUsage") or {}), None)
    trace = [{"tool": "data_snapshot", "input": {"window_days": CLI_SNAPSHOT_DAYS, "transactions": len(data.transactions(CLI_SNAPSHOT_DAYS))}}]
    return {"reply": reply, "trace": trace, "model": model}


# --- Entry points ------------------------------------------------------------

_PROVIDERS: Dict[str, Callable[..., Dict[str, Any]]] = {
    "anthropic": _run_anthropic,
    "claude_code": _run_claude_code,
}


def _has_api_credentials() -> bool:
    return bool(os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN"))


def resolve_provider() -> Optional[str]:
    choice = (os.getenv("AGENT_PROVIDER") or "auto").strip().lower()
    if choice in _PROVIDERS:
        return choice
    if _has_api_credentials():
        return "anthropic"
    if shutil.which("claude"):
        return "claude_code"
    return None


def status() -> Dict[str, Any]:
    provider = resolve_provider()
    configured = (os.getenv("AGENT_PROVIDER") or "auto").strip().lower()
    if provider == "anthropic":
        model = os.getenv("AGENT_MODEL") or DEFAULT_MODEL
        detail = "Claude API with live data tools."
    elif provider == "claude_code":
        model = os.getenv("AGENT_MODEL") or "Claude Code default"
        detail = f"Local Claude Code login; analyses a snapshot of the last {CLI_SNAPSHOT_DAYS} days."
    else:
        model = None
        detail = (
            "No provider available. Set ANTHROPIC_API_KEY in backend/.env, "
            "or install Claude Code so the `claude` command is on PATH."
        )
    return {
        "available": provider is not None,
        "provider": provider,
        "configured_provider": configured,
        "model": model,
        "detail": detail,
    }


def run(messages: List[Dict[str, str]], data: AgentData) -> Dict[str, Any]:
    """Run one agent turn. ``messages`` is the text conversation, ending with
    the user's new message."""
    if not messages or messages[-1]["role"] != "user":
        raise AgentError("The conversation must end with a user message.")
    provider = resolve_provider()
    if provider is None:
        raise AgentError(status()["detail"])
    proposals = Proposals()
    result = _PROVIDERS[provider](messages, data, proposals)
    reply = result["reply"]
    trace = list(result["trace"])
    for r in proposals.rejected:
        trace.append({"tool": "action_rejected", "input": {}, "error": r})
    # With the CLI provider the model never hears that an action was rejected,
    # so the person must: otherwise the reply describes changes that don't exist.
    if proposals.rejected and provider == "claude_code":
        reply += "\n\n**Not everything above could be set up:**\n" + "\n".join(
            f"- {r}" for r in proposals.rejected
        )
    return {
        "reply": reply,
        "actions": proposals.actions,
        "apply_now": proposals.apply_now and bool(proposals.actions),
        "trace": trace,
        "provider": provider,
        "model": result.get("model"),
    }
