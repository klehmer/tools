"""FastAPI entry point for finance-tracker.

Sources
-------
A **source** is the unit of linked financial data. Three kinds are supported:

- ``plaid``    — account linked through Plaid Link
- ``simplefin``— SimpleFIN bridge connection (single access URL)
- ``manual``   — hand-entered accounts + CSV-imported transactions

The same user can combine all three: linked Plaid checking, SimpleFIN
brokerage, and a manual cash envelope, all rolled up into the same net
worth / subscriptions / goals panels.
"""
from __future__ import annotations

import logging
import uuid
from datetime import datetime
from typing import List, Optional

import re
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware

import agent
import manual
import simplefin_client
import storage
from income import compile_rule_pattern, parse_date_range, monthly_spending, spending_breakdown, summarize_income
from models import (
    ExclusionRequest,
    AgentApplyRequest,
    RefundTagRequest,
    Account,
    AutoRule,
    AutoRuleInput,
    AutoRulePreviewRequest,
    AutoRuleReorderRequest,
    AgentChatRequest,
    CategoryReorderRequest,
    CategoryRuleRequest,
    CategorySummary,
    FrequencyRuleRequest,
    PeriodProjection,
    SpendingCategoryDef,
    CsvImportResult,
    DashboardSummary,
    ExchangeTokenRequest,
    ExchangeTokenResponse,
    Goal,
    LinkTokenResponse,
    ManualAccountInput,
    ManualBalanceUpdate,
    ManualTransactionInput,
    NetWorthSnapshot,
    PlaidConfigRequest,
    PlaidConfigResponse,
    PlanRequest,
    PlanResponse,
    SimpleFinClaimRequest,
    SimpleFinClaimResponse,
    Source,
    Subscription,
    Transaction,
)
from networth import compute_net_worth
from plaid_client import get_client, reset_client
from planning import build_plan
from subscriptions import detect_subscriptions

log = logging.getLogger("finance-tracker")
logging.basicConfig(level=logging.INFO)

app = FastAPI(title="finance-tracker", version="0.2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5175", "http://localhost:5173", "http://localhost:5174"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- helpers ----------------------------------------------------------------

def _active_accounts() -> list:
    """Return accounts that aren't ignored — used for all analytics."""
    return [a for a in storage.list_accounts() if not a.get("ignored")]


def _active_account_ids() -> set:
    return {a["account_id"] for a in _active_accounts()}


def _active_transactions() -> list:
    """Return transactions belonging to non-ignored accounts."""
    ids = _active_account_ids()
    return [t for t in storage.list_transactions() if t.get("account_id") in ids]


def _source_by_id(source_id: str) -> dict:
    source = storage.get_source(source_id)
    if not source:
        raise HTTPException(status_code=404, detail=f"Source {source_id} not found")
    return source


def _config_response() -> PlaidConfigResponse:
    client = get_client()
    masked: Optional[str] = None
    if client.client_id:
        cid = client.client_id
        masked = f"{cid[:4]}…{cid[-4:]}" if len(cid) > 8 else "••••"
    return PlaidConfigResponse(
        configured=client.configured,
        env=client.env_name,
        client_id_masked=masked,
        has_secret=bool(client.secret),
        client_name=client.client_name,
        products=[p.value for p in client.products],
        country_codes=[c.value for c in client.country_codes],
    )


def _sync_plaid(source: dict) -> dict:
    client = get_client()
    if not client.configured:
        raise HTTPException(status_code=400, detail="Plaid is not configured")
    cfg = source.get("config") or {}
    access_token = cfg.get("access_token")
    if not access_token:
        raise HTTPException(status_code=400, detail="Plaid source has no access_token")
    source_id = source["source_id"]
    errors: List[str] = []

    try:
        accounts = client.get_accounts(access_token)
        for a in accounts:
            a["source_id"] = source_id
            a["source_kind"] = "plaid"
            a["institution_name"] = source.get("display_name")
            a["manual"] = False
        storage.replace_accounts_for_source(source_id, accounts)
    except Exception as e:
        log.exception("accounts sync failed for %s", source_id)
        errors.append(f"accounts: {e}")

    try:
        result = client.sync_transactions(access_token, cfg.get("transactions_cursor"))
        storage.upsert_transactions(
            source_id,
            added=result["added"],
            modified=result["modified"],
            removed_ids=result["removed"],
        )
        storage.update_source(source_id, config={"transactions_cursor": result["cursor"]})
    except Exception as e:
        log.exception("transactions sync failed for %s", source_id)
        errors.append(f"transactions: {e}")

    try:
        inv = client.get_investments(access_token)
        storage.save_investments(source_id, inv)
    except Exception as e:
        log.warning("investments sync failed for %s: %s", source_id, e)

    try:
        liab = client.get_liabilities(access_token)
        storage.save_liabilities(source_id, liab)
    except Exception as e:
        log.warning("liabilities sync failed for %s: %s", source_id, e)

    now = datetime.utcnow().isoformat()
    storage.update_source(
        source_id,
        last_synced_at=now,
        error="; ".join(errors) if errors else None,
    )
    return {"source_id": source_id, "kind": "plaid", "last_synced_at": now, "errors": errors}


def _sync_simplefin(source: dict) -> dict:
    cfg = source.get("config") or {}
    access_url = cfg.get("access_url")
    if not access_url:
        raise HTTPException(status_code=400, detail="SimpleFIN source has no access_url")
    source_id = source["source_id"]
    errors: List[str] = []
    try:
        payload = simplefin_client.fetch_accounts(access_url)
        normalized = simplefin_client.normalize_payload(
            source_id=source_id,
            display_name=source.get("display_name") or "SimpleFIN",
            payload=payload,
        )
        storage.replace_accounts_for_source(source_id, normalized["accounts"])
        storage.upsert_transactions(source_id, added=normalized["transactions"])
        errors.extend(normalized.get("errors") or [])
    except Exception as e:
        log.exception("simplefin sync failed for %s", source_id)
        errors.append(str(e))

    now = datetime.utcnow().isoformat()
    storage.update_source(
        source_id,
        last_synced_at=now,
        error="; ".join(errors) if errors else None,
    )
    return {"source_id": source_id, "kind": "simplefin", "last_synced_at": now, "errors": errors}


def _sync_one(source: dict) -> dict:
    kind = source.get("kind")
    if kind == "plaid":
        return _sync_plaid(source)
    if kind == "simplefin":
        return _sync_simplefin(source)
    if kind == "manual":
        now = datetime.utcnow().isoformat()
        storage.update_source(source["source_id"], last_synced_at=now, error=None)
        return {"source_id": source["source_id"], "kind": "manual", "last_synced_at": now, "errors": []}
    raise HTTPException(status_code=400, detail=f"unknown source kind: {kind}")


# --- status -----------------------------------------------------------------

@app.get("/status")
def status():
    client = get_client()
    sources = storage.list_sources()
    accounts = storage.list_accounts()
    kind_counts: dict = {}
    for s in sources:
        kind_counts[s.get("kind", "unknown")] = kind_counts.get(s.get("kind", "unknown"), 0) + 1
    return {
        **client.status(),
        "linked_source_count": len(sources),
        "source_counts_by_kind": kind_counts,
        "account_count": len(accounts),
        "last_synced_at": max((s.get("last_synced_at") or "" for s in sources), default=None) or None,
    }


# --- Plaid credential config -----------------------------------------------

@app.get("/config", response_model=PlaidConfigResponse)
def get_config():
    return _config_response()


@app.post("/config", response_model=PlaidConfigResponse)
def save_config(req: PlaidConfigRequest):
    if not req.client_id.strip() or not req.secret.strip():
        raise HTTPException(status_code=400, detail="client_id and secret are required")
    storage.save_plaid_config(
        client_id=req.client_id,
        secret=req.secret,
        env=req.env,
        client_name=req.client_name or None,
    )
    reset_client()
    try:
        get_client().create_link_token()
    except Exception as e:
        storage.clear_plaid_config()
        reset_client()
        raise HTTPException(status_code=400, detail=f"Plaid rejected those credentials: {e}")
    return _config_response()


@app.delete("/config")
def clear_config():
    storage.clear_plaid_config()
    reset_client()
    return {"ok": True}


# --- Plaid link flow --------------------------------------------------------

@app.post("/link/token", response_model=LinkTokenResponse)
def create_link_token():
    client = get_client()
    if not client.configured:
        raise HTTPException(
            status_code=400,
            detail="Plaid client not configured. Set Plaid credentials in Settings first.",
        )
    try:
        return LinkTokenResponse(**client.create_link_token())
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Plaid error: {e}")


@app.post("/link/exchange", response_model=ExchangeTokenResponse)
def exchange_link_token(req: ExchangeTokenRequest):
    client = get_client()
    try:
        tokens = client.exchange_public_token(req.public_token)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Plaid exchange failed: {e}")

    institution_name = req.institution_name
    if req.institution_id and not institution_name:
        inst = client.get_institution(req.institution_id)
        if inst:
            institution_name = inst["name"]

    record = storage.save_source(
        source_id=tokens["item_id"],
        kind="plaid",
        display_name=institution_name or "Plaid",
        config={
            "access_token": tokens["access_token"],
            "institution_id": req.institution_id,
        },
    )
    try:
        _sync_plaid(record)
    except Exception as e:
        log.exception("initial plaid sync failed")
        storage.update_source(record["source_id"], error=str(e))

    return ExchangeTokenResponse(source_id=tokens["item_id"], institution_name=institution_name)


# --- SimpleFIN --------------------------------------------------------------

@app.post("/sources/simplefin/claim", response_model=SimpleFinClaimResponse)
def simplefin_claim(req: SimpleFinClaimRequest):
    try:
        access_url = simplefin_client.claim_setup_token(req.setup_token)
    except simplefin_client.SimpleFinError as e:
        raise HTTPException(status_code=400, detail=str(e))

    existing = storage.get_source_by_config("access_url", access_url)
    source_id = existing["source_id"] if existing else f"sf_{int(datetime.utcnow().timestamp() * 1000)}"
    display_name = req.display_name or simplefin_client._bridge_host(access_url)
    record = storage.save_source(
        source_id=source_id,
        kind="simplefin",
        display_name=display_name,
        config={"access_url": access_url},
    )
    try:
        _sync_simplefin(record)
    except Exception as e:
        log.exception("initial simplefin sync failed")
        storage.update_source(record["source_id"], error=str(e))

    return SimpleFinClaimResponse(source_id=source_id, display_name=display_name)


# --- Manual accounts --------------------------------------------------------

@app.post("/accounts/manual", response_model=Account)
def create_manual_account(inp: ManualAccountInput):
    acc = manual.create_manual_account(inp.model_dump())
    return Account(**acc)


@app.patch("/accounts/{account_id}/balance", response_model=Account)
def update_manual_balance(account_id: str, body: ManualBalanceUpdate):
    try:
        acc = manual.set_manual_balance(account_id, body.current_balance)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return Account(**acc)


@app.patch("/accounts/{account_id}/ignore", response_model=Account)
def set_account_ignored(account_id: str, body: dict):
    ignored = body.get("ignored", True)
    acc = storage.set_account_ignored(account_id, ignored)
    if not acc:
        raise HTTPException(status_code=404, detail="account not found")
    return Account(**acc)


@app.post("/accounts/{account_id}/transactions", response_model=Transaction)
def add_manual_transaction(account_id: str, body: ManualTransactionInput):
    try:
        tx = manual.add_manual_transaction(account_id, body.model_dump())
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return Transaction(**tx)


@app.delete("/accounts/{account_id}")
def delete_manual_account(account_id: str):
    acc = storage.get_account(account_id)
    if not acc:
        raise HTTPException(status_code=404, detail="account not found")
    if acc.get("source_kind") != "manual":
        raise HTTPException(
            status_code=400,
            detail="only manual accounts can be deleted directly — unlink the source to remove a Plaid/SimpleFIN account",
        )
    storage.delete_account(account_id)
    return {"ok": True}


@app.post("/accounts/{account_id}/csv", response_model=CsvImportResult)
async def import_account_csv(
    account_id: str,
    file: UploadFile = File(...),
    sign_convention: str = Form("auto"),
):
    content = await file.read()
    try:
        result = manual.import_csv(account_id, content, sign_convention=sign_convention)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return CsvImportResult(
        detected_columns=result["detected_columns"],
        row_count=result["row_count"],
        imported=result["imported"],
        skipped=result["skipped"],
        errors=result["errors"],
    )


# --- Sources (list / delete / sync) ----------------------------------------

@app.get("/sources", response_model=List[Source])
def list_sources():
    sources = storage.list_sources()
    accounts = storage.list_accounts()
    counts: dict = {}
    for a in accounts:
        counts[a.get("source_id")] = counts.get(a.get("source_id"), 0) + 1
    return [
        Source(
            source_id=s["source_id"],
            kind=s.get("kind", "plaid"),
            display_name=s.get("display_name") or "",
            linked_at=s.get("linked_at") or "",
            last_synced_at=s.get("last_synced_at"),
            account_count=counts.get(s["source_id"], 0),
            error=s.get("error"),
        )
        for s in sources
    ]


@app.delete("/sources/{source_id}")
def delete_source(source_id: str):
    source = _source_by_id(source_id)
    if source.get("kind") == "plaid":
        client = get_client()
        token = (source.get("config") or {}).get("access_token")
        if token:
            client.remove_item(token)
    storage.delete_source(source_id)
    return {"ok": True}


@app.post("/sync")
def sync_all():
    results = []
    for s in storage.list_sources():
        try:
            results.append(_sync_one(s))
        except HTTPException as e:
            results.append({"source_id": s["source_id"], "error": e.detail})
        except Exception as e:
            results.append({"source_id": s["source_id"], "error": str(e)})
    return {"synced": len(results), "results": results}


@app.post("/sync/{source_id}")
def sync_one(source_id: str):
    return _sync_one(_source_by_id(source_id))


@app.post("/sync/{source_id}/backfill")
def backfill_source(source_id: str, max_days: int = Query(730, ge=90, le=1825)):
    """Pull older history from a SimpleFIN source, one 45-day window at a
    time, and merge it into stored transactions. Regular sync only fetches
    the latest 90 days, so this fills gaps left between syncs. Existing
    transactions are matched by id, so running it again is harmless."""
    source = _source_by_id(source_id)
    if source.get("kind") != "simplefin":
        raise HTTPException(status_code=400, detail="Backfill is only available for SimpleFIN sources")
    access_url = (source.get("config") or {}).get("access_url")
    if not access_url:
        raise HTTPException(status_code=400, detail="SimpleFIN source has no access_url")

    before = {t["transaction_id"] for t in storage.list_transactions()}
    windows = []
    errors: List[str] = []
    try:
        for start, end, payload in simplefin_client.backfill_windows(access_url, max_days=max_days):
            normalized = simplefin_client.normalize_payload(
                source_id=source_id,
                display_name=source.get("display_name") or "SimpleFIN",
                payload=payload,
            )
            # Transactions only: account balances in the payload are current
            # balances, which the regular sync already keeps up to date.
            txns = [t for t in normalized["transactions"] if t.get("date")]
            added = storage.upsert_transactions(source_id, added=txns)
            windows.append({
                "start": start.date().isoformat(),
                "end": end.date().isoformat(),
                "transactions": len(txns),
                "new": added,
            })
            errors.extend(e for e in (normalized.get("errors") or []) if e not in errors)
    except simplefin_client.SimpleFinError as e:
        # Keep whatever was fetched before the failure.
        errors.append(str(e))

    mine = [t for t in storage.list_transactions() if t.get("source_id") == source_id and t.get("date")]
    return {
        "source_id": source_id,
        "windows": windows,
        "new_transactions": len({t["transaction_id"] for t in storage.list_transactions()} - before),
        "earliest_date": min((t["date"] for t in mine), default=None),
        "latest_date": max((t["date"] for t in mine), default=None),
        "total_transactions": len(mine),
        "errors": errors,
    }


# --- Data -------------------------------------------------------------------

@app.get("/accounts", response_model=List[Account])
def list_accounts():
    return [Account(**a) for a in storage.list_accounts()]


@app.get("/transactions", response_model=List[Transaction])
def list_transactions(
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    account_id: Optional[str] = None,
):
    txns = storage.list_transactions()
    if account_id:
        txns = [t for t in txns if t.get("account_id") == account_id]
    txns.sort(key=lambda t: t.get("date", ""), reverse=True)
    return [Transaction(**t) for t in txns[offset : offset + limit]]


@app.get("/transactions/ledger")
def transactions_ledger(
    window_days: int = Query(90, ge=1, le=3650),
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
):
    """Every transaction in the period, money in and out, across all accounts
    (ignored ones included, flagged). Each row says how the app treats it:
    counted as spending (with its category), income, other money in, or an
    outflow that is not counted (transfer, card payment, duplicate)."""
    import income as income_mod

    date_range = _date_range(start_date, end_date)
    start, end, _days = income_mod._resolve_period(window_days, date_range)
    lo, hi = start.date().isoformat(), end.date().isoformat()
    accounts = storage.list_accounts()
    acct = {a["account_id"]: a for a in accounts}
    active = _active_accounts()
    depository = {a["account_id"] for a in active if (a.get("type") or "").lower() == "depository"}

    breakdown = _build_spending_breakdown(
        _active_transactions(), active, window_days=window_days, date_range=date_range
    )
    excluded_ids = set(storage.get_dashboard_exclusions()["transactions"])
    spending_exclusion = {
        t["transaction_id"]: t["dashboard_excluded"]
        for bucket in breakdown["categories"]
        for t in bucket["transactions"]
        if t.get("transaction_id") and t.get("dashboard_excluded")
    }
    counted = {
        t["transaction_id"]: (bucket["key"], bucket["label"], bool(t.get("is_refund")))
        for bucket in breakdown["categories"]
        for t in bucket["transactions"]
        if t.get("transaction_id")
    }
    refund_tags = storage.get_refund_tags()
    active_by_id = {a["account_id"]: a for a in active}
    own_last4 = set()
    for a in active:
        m = re.search(r"\((\d{4})\)\s*$", a.get("name") or "")
        if m:
            own_last4.add(m.group(1))
        if a.get("mask"):
            own_last4.add(str(a["mask"])[-4:])
    # Outflows by amount, to recognise the receiving side of an internal move.
    outflows: dict = {}
    for t in storage.list_transactions():
        if t.get("account_id") in active_by_id and float(t.get("amount") or 0) > 0 and t.get("date"):
            outflows.setdefault(round(float(t["amount"]), 2), []).append(
                (income_mod._parse_date(t["date"]), t.get("account_id"))
            )

    def _inflow_kind(t: dict, a: dict) -> str:
        """income, other_in (gifts, deposits from outside) or transfer (own money moving)."""
        if (a.get("type") or "").lower() not in ("depository", "credit") or income_mod._is_card_like(a):
            return "transfer"  # card payments received; investment and loan activity
        if income_mod._is_income(t):
            return "income"
        m = re.search(r"transfer\s+from\s+[x*#\s]*(\d{4})\b", t.get("name") or "", re.IGNORECASE)
        if m and m.group(1) in own_last4:
            return "transfer"
        day = income_mod._parse_date(t["date"])
        for out_day, out_account in outflows.get(round(abs(float(t["amount"])), 2), []):
            if out_account != t.get("account_id") and abs((out_day - day).days) <= 5:
                return "transfer"
        return "other_in"

    rows = []
    for t in storage.list_transactions():
        day = (t.get("date") or "")[:10]
        if not day or day < lo or day > hi:
            continue
        a = acct.get(t.get("account_id"), {})
        amount = float(t.get("amount") or 0)
        tid = t.get("transaction_id")
        category_key = category = None
        if tid in counted:
            category_key, category, is_refund = counted[tid]
            kind = "refund" if is_refund else "spending"
        elif a.get("ignored"):
            kind = "ignored_account"
        elif amount < 0:
            kind = _inflow_kind(t, a)
        else:
            kind = "transfer"  # own-account move, card payment, duplicate, investment/loan activity
        rows.append({
            "transaction_id": tid,
            "date": day,
            "name": t.get("name") or "",
            "merchant_name": t.get("merchant_name"),
            "amount": round(amount, 2),
            "account_id": t.get("account_id"),
            "account_name": a.get("name") or "Unknown account",
            "institution_name": a.get("institution_name"),
            "pending": bool(t.get("pending")),
            "kind": kind,
            "category_key": category_key,
            "category": category,
            # True/False when the user tagged it; None when decided automatically.
            "refund_tag": refund_tags.get(tid),
            # "transaction" or "category" when left out of the Dashboard, else None.
            "dashboard_excluded": spending_exclusion.get(tid)
            or ("transaction" if tid in excluded_ids else None),
        })
    rows.sort(key=lambda r: (r["date"], r["name"]), reverse=True)
    return {"start_date": lo, "end_date": hi, "transactions": rows}


@app.get("/dashboard/exclusions")
def get_dashboard_exclusions():
    return storage.get_dashboard_exclusions()


@app.put("/dashboard/exclusions/transactions/{transaction_id}")
def exclude_transaction(transaction_id: str, req: ExclusionRequest):
    """Leave one transaction out of the Dashboard figures, or keep it in.
    The choice holds even when its category is excluded or included as a whole."""
    if not any(t.get("transaction_id") == transaction_id for t in storage.list_transactions()):
        raise HTTPException(status_code=404, detail="Transaction not found")
    storage.set_dashboard_exclusion("transactions", transaction_id, req.excluded)
    return storage.set_dashboard_exclusion("included", transaction_id, not req.excluded)


@app.put("/dashboard/exclusions/categories/{key}")
def exclude_category(key: str, req: ExclusionRequest):
    """Leave a whole spending category, present and future, out of the
    Dashboard, or put all of it back. Either way it resets the choices made
    for individual transactions in that category."""
    if key not in {c["key"] for c in storage.get_spending_categories()}:
        raise HTTPException(status_code=404, detail="Category not found")
    everything = _build_spending_breakdown(_active_transactions(), _active_accounts(), window_days=3650)
    bucket = next((b for b in everything["categories"] if b["key"] == key), None)
    storage.clear_transaction_dashboard_choices(
        t["transaction_id"] for t in (bucket or {}).get("transactions", []) if t.get("transaction_id")
    )
    return storage.set_dashboard_exclusion("categories", key, req.excluded)


@app.put("/transactions/{transaction_id}/refund")
def tag_refund(transaction_id: str, req: RefundTagRequest):
    """Mark money in as a refund (negative spending), as not a refund, or
    clear the mark. ``category`` sets which category this one refund reduces."""
    txn = next((t for t in storage.list_transactions() if t.get("transaction_id") == transaction_id), None)
    if not txn:
        raise HTTPException(status_code=404, detail="Transaction not found")
    if req.refund and float(txn.get("amount") or 0) >= 0:
        raise HTTPException(status_code=400, detail="Only money coming in can be a refund")
    if req.category is not None:
        if req.category not in {c["key"] for c in storage.get_spending_categories()}:
            raise HTTPException(status_code=400, detail=f"Unknown category: {req.category}")
        storage.save_transaction_category(transaction_id, req.category)
    storage.set_refund_tag(transaction_id, req.refund)
    return {"ok": True, "transaction_id": transaction_id, "refund": req.refund}


@app.get("/networth", response_model=NetWorthSnapshot)
def networth():
    return compute_net_worth(_active_accounts())


@app.get("/subscriptions", response_model=List[Subscription])
def subscriptions():
    return detect_subscriptions(_active_transactions(), accounts=_active_accounts())


def _date_range(start_date: Optional[str], end_date: Optional[str]):
    try:
        return parse_date_range(start_date, end_date)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/income")
def income(
    window_days: int = Query(90, ge=30, le=730),
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
):
    """Income over the last ``window_days``, or over ``start_date``..``end_date``
    (YYYY-MM-DD, inclusive) when given."""
    return summarize_income(
        _active_transactions(), window_days=window_days, accounts=_active_accounts(),
        date_range=_date_range(start_date, end_date),
    )


def _build_spending_breakdown(txns, accs, window_days: int = 30, date_range=None):
    """Shared helper: builds a full spending breakdown with all user rules."""
    from subscriptions import _normalize_merchant
    subs = detect_subscriptions(txns, accounts=accs)
    detected: dict = {}
    for s in subs:
        key = _normalize_merchant(s.merchant)
        detected[key] = "subscription" if s.kind == "subscription" else "bill"
    freq_rules = storage.get_frequency_rules()
    cat_defs = storage.get_spending_categories()
    breakdown = spending_breakdown(
        txns, storage.get_category_rules(), cat_defs,
        window_days=window_days, accounts=accs, frequency_rules=freq_rules,
        auto_rules=storage.list_auto_rules(), detected_categories=detected,
        date_range=date_range,
        transaction_categories=storage.get_transaction_categories(),
        refund_tags=storage.get_refund_tags(),
    )
    # Mark what the user left out of the Dashboard. Totals here are unchanged:
    # the Spending page still shows everything; only the Dashboard skips them.
    exclusions = storage.get_dashboard_exclusions()
    excluded_ids = set(exclusions["transactions"])
    excluded_cats = set(exclusions["categories"])
    kept_ids = set(exclusions["included"])
    for bucket in breakdown["categories"]:
        whole = bucket["key"] in excluded_cats
        bucket["dashboard_excluded"] = whole
        left_out, count = 0.0, 0
        for t in bucket["transactions"]:
            tid = t.get("transaction_id")
            if tid in excluded_ids:
                t["dashboard_excluded"] = "transaction"
            elif whole and tid not in kept_ids:
                t["dashboard_excluded"] = "category"
            else:
                continue
            left_out += t["amount"]
            count += 1
        bucket["dashboard_excluded_total"] = round(left_out, 2)
        bucket["dashboard_excluded_count"] = count
    return breakdown


@app.get("/spending")
def spending(
    window_days: int = Query(30, ge=7, le=730),
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
):
    """Spending over the last ``window_days``, or over ``start_date``..``end_date``
    (YYYY-MM-DD, inclusive) when given."""
    return _build_spending_breakdown(
        _active_transactions(), _active_accounts(), window_days,
        date_range=_date_range(start_date, end_date),
    )


@app.put("/spending/categorize")
def categorize_merchant(req: CategoryRuleRequest):
    from income import _normalize_for_match
    if req.transaction_id:
        storage.save_transaction_category(req.transaction_id, req.category)
        return {"ok": True, "transaction_id": req.transaction_id, "category": req.category}
    key = _normalize_for_match(req.merchant_name)
    if not key:
        raise HTTPException(status_code=400, detail="merchant name is empty")
    storage.save_category_rule(key, req.category)
    return {"ok": True, "merchant": key, "category": req.category}


@app.get("/spending/rules")
def get_category_rules():
    return storage.get_category_rules()


@app.delete("/spending/rules/{merchant}")
def delete_category_rule(merchant: str):
    storage.delete_category_rule(merchant)
    return {"ok": True}


# --- Auto-categorization rules (pattern → category) -------------------------

_RULE_STATS_WINDOW_DAYS = 90


def _validate_auto_rule(rule: AutoRuleInput) -> None:
    try:
        compile_rule_pattern(rule.pattern, rule.match_type)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    valid = {c["key"] for c in storage.get_spending_categories()}
    if rule.category not in valid:
        raise HTTPException(status_code=400, detail=f"unknown category {rule.category!r}")


def _auto_rules_with_counts() -> List[AutoRule]:
    breakdown = _build_spending_breakdown(
        _active_transactions(), _active_accounts(), _RULE_STATS_WINDOW_DAYS
    )
    counts: dict = {}
    for bucket in breakdown["categories"]:
        for t in bucket["transactions"]:
            rid = t.get("rule_id")
            if rid:
                counts[rid] = counts.get(rid, 0) + 1
    return [
        AutoRule(**r, match_count=counts.get(r["id"], 0))
        for r in storage.list_auto_rules()
    ]


@app.get("/spending/auto-rules", response_model=List[AutoRule])
def list_auto_rules():
    return _auto_rules_with_counts()


@app.post("/spending/auto-rules", response_model=List[AutoRule])
def create_auto_rule(rule: AutoRuleInput):
    _validate_auto_rule(rule)
    storage.save_auto_rule(
        {"id": uuid.uuid4().hex[:12], **rule.model_dump(), "pattern": rule.pattern.strip()}
    )
    return _auto_rules_with_counts()


@app.post("/spending/auto-rules/preview")
def preview_auto_rule(req: AutoRulePreviewRequest):
    """Show which spending transactions a pattern would match, before saving."""
    try:
        rx = compile_rule_pattern(req.pattern, req.match_type)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    window = max(7, min(req.window_days, 365))
    breakdown = _build_spending_breakdown(_active_transactions(), _active_accounts(), window)
    matches = [
        t
        for bucket in breakdown["categories"]
        for t in bucket["transactions"]
        if rx.search(t.get("match_text") or t["name"])
    ]
    matches.sort(key=lambda t: t["date"], reverse=True)
    return {
        "window_days": window,
        "match_count": len(matches),
        "total": round(sum(t["amount"] for t in matches), 2),
        "sample": matches[:8],
    }


@app.put("/spending/auto-rules/order", response_model=List[AutoRule])
def reorder_auto_rules(req: AutoRuleReorderRequest):
    storage.reorder_auto_rules(req.ids)
    return _auto_rules_with_counts()


@app.put("/spending/auto-rules/{rule_id}", response_model=List[AutoRule])
def update_auto_rule(rule_id: str, rule: AutoRuleInput):
    if not any(r["id"] == rule_id for r in storage.list_auto_rules()):
        raise HTTPException(status_code=404, detail="rule not found")
    _validate_auto_rule(rule)
    storage.save_auto_rule({"id": rule_id, **rule.model_dump(), "pattern": rule.pattern.strip()})
    return _auto_rules_with_counts()


@app.delete("/spending/auto-rules/{rule_id}", response_model=List[AutoRule])
def delete_auto_rule(rule_id: str):
    storage.delete_auto_rule(rule_id)
    return _auto_rules_with_counts()


@app.put("/spending/frequency")
def set_merchant_frequency(req: FrequencyRuleRequest):
    from income import _normalize_for_match
    key = _normalize_for_match(req.merchant_name)
    if not key:
        raise HTTPException(status_code=400, detail="merchant name is empty")
    storage.save_frequency_rule(key, req.frequency)
    return {"ok": True, "merchant": key, "frequency": req.frequency}


@app.get("/spending/frequencies")
def get_frequency_rules():
    return storage.get_frequency_rules()


@app.delete("/spending/frequencies/{merchant}")
def delete_frequency_rule(merchant: str):
    storage.delete_frequency_rule(merchant)
    return {"ok": True}


@app.get("/spending/categories", response_model=List[SpendingCategoryDef])
def list_spending_categories():
    return [SpendingCategoryDef(**c) for c in storage.get_spending_categories()]


@app.post("/spending/categories", response_model=List[SpendingCategoryDef])
def create_spending_category(cat: SpendingCategoryDef):
    try:
        cats = storage.add_spending_category(cat.model_dump())
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return [SpendingCategoryDef(**c) for c in cats]


# Declared before the /{key} route so "order" isn't read as a category key.
@app.put("/spending/categories/order", response_model=List[SpendingCategoryDef])
def reorder_spending_categories(req: CategoryReorderRequest):
    cats = storage.reorder_spending_categories(req.keys)
    return [SpendingCategoryDef(**c) for c in cats]


@app.put("/spending/categories/{key}", response_model=List[SpendingCategoryDef])
def update_spending_category(key: str, cat: SpendingCategoryDef):
    try:
        cats = storage.update_spending_category(key, cat.model_dump(exclude={"key"}))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return [SpendingCategoryDef(**c) for c in cats]


@app.delete("/spending/categories/{key}", response_model=List[SpendingCategoryDef])
def delete_spending_category(key: str):
    cats = storage.delete_spending_category(key)
    return [SpendingCategoryDef(**c) for c in cats]



@app.get("/dashboard", response_model=DashboardSummary)
def dashboard(
    window_days: int = Query(90, ge=7, le=730),
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
):
    """Net worth plus income, spending and cash flow averaged over the last
    ``window_days`` or over ``start_date``..``end_date`` (YYYY-MM-DD, inclusive)."""
    date_range = _date_range(start_date, end_date)
    accounts = _active_accounts()
    txns = _active_transactions()
    sources = storage.list_sources()
    nw = compute_net_worth(accounts)
    from income import _compute_projected_costs

    exclusions = storage.get_dashboard_exclusions()
    excluded_ids = set(exclusions["transactions"])
    inc_all = summarize_income(txns, window_days=window_days, accounts=accounts, date_range=date_range)
    inc = inc_all
    if excluded_ids:
        kept = [t for t in txns if t.get("transaction_id") not in excluded_ids]
        inc = summarize_income(kept, window_days=window_days, accounts=accounts, date_range=date_range)
    income_before = sum(d.amount for s in inc_all.sources for d in s.deposits)
    income_after = sum(d.amount for s in inc.sources for d in s.deposits)
    count_before = sum(s.transaction_count for s in inc_all.sources)
    count_after = sum(s.transaction_count for s in inc.sources)
    breakdown = _build_spending_breakdown(txns, accounts, window_days=window_days, date_range=date_range)

    # Average month over the period: included spending scaled to 30 days.
    months = max(breakdown["window_days"] / 30.0, 1e-9)
    excluded_spending = [
        t for b in breakdown["categories"] for t in b["transactions"] if t.get("dashboard_excluded")
    ]
    included_total = breakdown["total"] - sum(t["amount"] for t in excluded_spending)
    spending_mo = included_total / months
    income_mo = inc.total_monthly
    cash_flow_mo = income_mo - spending_mo

    def _proj(monthly: float) -> PeriodProjection:
        return PeriodProjection(
            monthly=round(monthly, 2),
            quarterly=round(monthly * 3, 2),
            annual=round(monthly * 12, 2),
        )

    # Build per-category summaries
    cat_summaries: list = []
    for cat_bucket in breakdown["categories"]:
        included = [t for t in cat_bucket["transactions"] if not t.get("dashboard_excluded")]
        if cat_bucket.get("dashboard_excluded") and not included:
            continue  # the whole category is left out
        total = round(sum(t["amount"] for t in included), 2)
        monthly_eq = cat_bucket.get("monthly_equivalent", 0.0)
        if len(included) != len(cat_bucket["transactions"]) and cat_bucket.get("show_frequency"):
            monthly_eq = _compute_projected_costs(included)["monthly_equivalent"]
        # For categories without frequency, estimate monthly from window total
        if not cat_bucket.get("show_frequency") or monthly_eq == 0:
            monthly_eq = total / months
        cat_summaries.append(CategorySummary(
            key=cat_bucket["key"],
            label=cat_bucket["label"],
            total_in_window=total,
            projection=_proj(monthly_eq),
            transaction_count=len(included),
        ))

    last = max((s.get("last_synced_at") or "" for s in sources), default=None) or None
    kind_counts: dict = {}
    for s in sources:
        kind_counts[s.get("kind", "unknown")] = kind_counts.get(s.get("kind", "unknown"), 0) + 1
    return DashboardSummary(
        net_worth=nw,
        income=_proj(income_mo),
        spending=_proj(spending_mo),
        cash_flow=_proj(cash_flow_mo),
        category_summaries=cat_summaries,
        linked_source_count=len(sources),
        source_counts_by_kind=kind_counts,
        account_count=len(accounts),
        last_synced_at=last,
        window_days=breakdown["window_days"],
        start_date=breakdown["start_date"],
        end_date=breakdown["end_date"],
        excluded_spending_total=round(sum(t["amount"] for t in excluded_spending), 2),
        excluded_spending_count=len(excluded_spending),
        excluded_income_total=round(income_before - income_after, 2),
        excluded_income_count=count_before - count_after,
        excluded_categories=[
            b["label"] for b in breakdown["categories"] if b.get("dashboard_excluded")
        ],
    )


# --- Spending analyst agent --------------------------------------------------

def _agent_overview() -> dict:
    accounts = _active_accounts()
    txns = _active_transactions()
    nw = compute_net_worth(accounts)
    inc = summarize_income(txns, window_days=90, accounts=accounts)
    dates = sorted(t["date"] for t in txns if t.get("date"))

    def _by_category(window_days: int) -> dict:
        b = _build_spending_breakdown(txns, accounts, window_days)
        return {
            "total": b["total"],
            "by_category": {
                c["key"]: {"total": c["total"], "transactions": len(c["transactions"])}
                for c in b["categories"]
            },
        }

    return {
        "today": datetime.utcnow().date().isoformat(),
        "data_range": {"first": dates[0], "last": dates[-1]} if dates else None,
        "data_note": (
            "SimpleFIN-linked accounts only provide about 90 days of history per sync, "
            "so there can be gaps in older data."
        ),
        "net_worth": nw.model_dump() if hasattr(nw, "model_dump") else nw,
        "estimated_monthly_income": inc.total_monthly,
        "income_sources": [
            {"name": s.name, "average_monthly": s.average_monthly} for s in inc.sources[:8]
        ],
        "spending_last_30_days": _by_category(30),
        "spending_last_90_days": _by_category(90),
        "categories": [
            {"key": c["key"], "label": c["label"], "show_frequency": c.get("show_frequency", False)}
            for c in storage.get_spending_categories()
        ],
        # In the order they are checked; the first match wins.
        "auto_rules": [
            {"rule_id": r["id"], **{k: r.get(k) for k in ("pattern", "match_type", "category", "enabled")}}
            for r in storage.list_auto_rules()
        ],
        # merchant_key -> category picked by hand; these beat every rule.
        "merchants_set_by_hand": storage.get_category_rules(),
        "accounts": [
            {"name": f"{a.get('institution_name') or ''} — {a.get('name') or ''}", "type": a.get("type")}
            for a in accounts
        ],
    }


@app.get("/agent/status")
def agent_status():
    return agent.status()


@app.post("/agent/chat")
def agent_chat(req: AgentChatRequest):
    """Run one turn of the spending analyst. Suggested categories and rules
    come back as proposals; nothing is changed until the user applies them."""
    if not req.messages or not req.messages[-1].content.strip():
        raise HTTPException(status_code=400, detail="message is empty")
    accounts = _active_accounts()
    txns = _active_transactions()
    data = agent.AgentData(
        breakdown=lambda window_days: _build_spending_breakdown(txns, accounts, window_days),
        overview=_agent_overview,
        categories=storage.get_spending_categories(),
        rules=storage.list_auto_rules(),
        manual_merchants=storage.get_category_rules(),
    )
    try:
        return agent.run([m.model_dump() for m in req.messages], data)
    except agent.AgentError as e:
        raise HTTPException(status_code=502, detail=str(e))


def _apply_agent_action(a: dict) -> None:
    """Carry out one validated agent action. Raises ValueError if it can no
    longer be applied (the rule or category changed since it was prepared)."""
    kind = a.get("type")
    categories = {c["key"] for c in storage.get_spending_categories()}

    def need_category(key) -> str:
        if key not in categories:
            raise ValueError(f"category {key!r} doesn't exist")
        return key

    if kind == "create_category":
        if a["key"] not in categories:
            storage.add_spending_category({
                "key": a["key"], "label": a["label"], "show_frequency": bool(a.get("show_frequency")),
                "collapsed": False, "position": len(categories),
            })
    elif kind == "create_rule":
        compile_rule_pattern(a["pattern"], a.get("match_type", "contains"))
        rule_id = uuid.uuid4().hex[:12]
        storage.save_auto_rule({
            "id": rule_id, "pattern": a["pattern"].strip(), "match_type": a.get("match_type", "contains"),
            "category": need_category(a["category"]), "enabled": True,
        })
        if a.get("position") == "top":
            ids = [r["id"] for r in storage.list_auto_rules() if r["id"] != rule_id]
            storage.reorder_auto_rules([rule_id] + ids)
    elif kind == "update_rule":
        rule = next((r for r in storage.list_auto_rules() if r["id"] == a.get("rule_id")), None)
        if not rule:
            raise ValueError("that rule no longer exists")
        updated = dict(rule)
        if "category" in a:
            updated["category"] = need_category(a["category"])
        if "pattern" in a:
            compile_rule_pattern(a["pattern"], a.get("match_type", "contains"))
            updated["pattern"], updated["match_type"] = a["pattern"].strip(), a.get("match_type", "contains")
        if "enabled" in a:
            updated["enabled"] = bool(a["enabled"])
        storage.save_auto_rule(updated)
        if a.get("position") == "top":
            ids = [r["id"] for r in storage.list_auto_rules() if r["id"] != rule["id"]]
            storage.reorder_auto_rules([rule["id"]] + ids)
    elif kind == "delete_rule":
        if not any(r["id"] == a.get("rule_id") for r in storage.list_auto_rules()):
            raise ValueError("that rule no longer exists")
        storage.delete_auto_rule(a["rule_id"])
    elif kind == "set_merchant_category":
        storage.save_category_rule(a["merchant_key"], need_category(a["category"]))
    elif kind == "set_transaction_category":
        storage.save_transaction_category(a["transaction_id"], need_category(a["category"]))
    else:
        raise ValueError(f"unknown action type {kind!r}")


@app.post("/agent/apply")
def agent_apply(req: AgentApplyRequest):
    """Apply actions the analyst prepared, in order. Each gets its own result,
    and one failing does not stop the rest."""
    results = []
    for a in req.actions:
        try:
            _apply_agent_action(a)
            results.append({"ok": True})
        except (ValueError, KeyError, TypeError) as e:
            results.append({"ok": False, "error": str(e)})
    return {"results": results}


# --- Goals ------------------------------------------------------------------

@app.get("/goals", response_model=List[Goal])
def list_goals():
    return [Goal(**g) for g in storage.list_goals()]


@app.post("/goals", response_model=Goal)
def save_goal(goal: Goal):
    saved = storage.save_goal(goal.model_dump(exclude_none=True))
    return Goal(**saved)


@app.delete("/goals/{goal_id}")
def delete_goal(goal_id: str):
    storage.delete_goal(goal_id)
    return {"ok": True}


@app.post("/plan", response_model=PlanResponse)
def plan(req: PlanRequest):
    txns = _active_transactions()
    accs = _active_accounts()
    inc = summarize_income(txns, window_days=90, accounts=accs)
    breakdown = _build_spending_breakdown(txns, accs, window_days=90)

    # Sum monthly equivalents from frequency-enabled categories (subscriptions, bills)
    subs_monthly = sum(
        c.get("monthly_equivalent", 0.0)
        for c in breakdown["categories"]
        if c.get("show_frequency")
    )

    spending_total = monthly_spending(txns, accounts=accs)
    return build_plan(
        goals=req.goals,
        annual_rate=req.assumed_return_annual,
        monthly_income=inc.total_monthly,
        monthly_spending=spending_total,
        monthly_subscriptions=round(subs_monthly, 2),
    )
