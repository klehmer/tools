"""Income and spending analytics derived from synced transactions.

Only transactions from depository-type accounts (checking, savings, cash
management) are considered. Investment/brokerage buys, 401k contributions,
and loan payments look like spending but aren't — they distort the numbers.

SimpleFIN sometimes surfaces the same underlying bank transaction across
multiple sub-accounts (e.g. "Spend" and "Reserve" buckets at the same
bank). We deduplicate by (date, amount, normalized name) before counting.
"""
from __future__ import annotations

import re
from collections import defaultdict
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Set, Tuple

from models import IncomeDeposit, IncomeSource, IncomeSummary


# Plaid categories that strongly indicate paycheck / income deposits.
_INCOME_CATEGORIES = {"Payroll", "Transfer", "Deposit", "Interest Earned"}
_PAYROLL_KEYWORDS = (
    "payroll", "direct dep", "direct deposit", "salary", "wages", "paycheck",
    "employer", "compensation", "ach deposit",
)

# Keywords that signal internal transfers between the user's own accounts,
# which should NOT be counted as income or spending. These catch transfers
# that lack Plaid categories (SimpleFIN / CSV imports).
_TRANSFER_KEYWORDS = (
    "transfer", "xfer", "ach transfer", "wire transfer", "zelle",
    "venmo", "cashapp", "paypal transfer", "payment thank you",
    "autopay", "online payment", "bill pay", "payment from",
    "payment to", "credit card payment", "loan payment",
)

# Tokens banks use for "payment" in ACH descriptions. Real examples:
#   "*7313 EPAY CHASE CREDIT CRD ACH WEB"
#   "MOBILE PMTCAPITAL ONE ACH WEB CAPITAL PMT"
#   "*2369 CCPYMT WELLS FARGO CARD ACH WEB"
#   "ONLINE PMTDISCOVER CARD ACH WEB DISCOVER PMT"
# Matched as substrings because banks run them into adjacent words.
_PAYMENT_TOKENS = ("epay", "pmt", "pymt", "payment", "autopay")

# Card issuers as they appear in bank descriptions. A payment naming one of
# these is only treated as a card payment if the user actually tracks a card
# from that issuer — otherwise the payment is the only record of the spending.
_CARD_ISSUERS = (
    "chase", "capital one", "discover", "wells fargo", "american express",
    "amex", "citi", "barclay", "synchrony", "bank of america", "us bank",
    "apple card", "goldman sachs", "td bank", "usaa", "navy federal",
)

# How far apart a payment can post on the paying account vs. the card.
_TRANSFER_MATCH_DAYS = 1
_CARD_PAYMENT_MATCH_DAYS = 5

# Account types whose transactions are relevant for income detection.
_INCOME_ACCOUNT_TYPES = {"depository"}
# Account types whose transactions are relevant for spending.
# Includes credit cards so purchases show up, but credit card *payments*
# from checking are filtered out as transfers to avoid double-counting.
_SPENDING_ACCOUNT_TYPES = {"depository", "credit"}

# Used to strip trailing reference codes when deduplicating.
_TRAILING_REF_RE = re.compile(r"\s+[A-Z0-9]{6,}$")


def _parse_date(s: str) -> datetime:
    return datetime.fromisoformat(s[:10])


# An explicit period to analyse: (first day, last day), both inclusive.
DateRange = Tuple[datetime, datetime]


def parse_date_range(start_date: Optional[str], end_date: Optional[str]) -> Optional[DateRange]:
    """Build a DateRange from YYYY-MM-DD strings. Returns None when neither is
    given (callers then fall back to "last N days"). A missing end means
    today. Raises ValueError on bad input."""
    if not start_date and not end_date:
        return None
    if not start_date:
        raise ValueError("start_date is required when end_date is given")
    try:
        start = _parse_date(start_date)
        end = _parse_date(end_date) if end_date else datetime.utcnow()
    except ValueError:
        raise ValueError("dates must be YYYY-MM-DD")
    end = end.replace(hour=0, minute=0, second=0, microsecond=0)
    if end < start:
        raise ValueError("end_date is before start_date")
    return start, end


def _resolve_period(window_days: int, date_range: Optional[DateRange]) -> Tuple[datetime, datetime, int]:
    """Return (start, end, number of days) for a custom range or last-N-days."""
    if date_range:
        start, end = date_range
        return start, end, (end - start).days + 1
    now = datetime.utcnow()
    return now - timedelta(days=window_days), now, window_days


def _account_ids_for_types(accounts: List[Dict], types: Set[str]) -> Set[str]:
    return {
        a["account_id"]
        for a in accounts
        if (a.get("type") or "").lower() in types
    }


def _dedup_key(t: Dict) -> str:
    """Build a key that matches the same real-world transaction across accounts.

    SimpleFIN can report the same ACH credit/debit on multiple sub-accounts
    at the same bank. We collapse them by (date, amount, name-without-ref).
    """
    name = (t.get("name") or "").strip()
    # Strip trailing alphanumeric reference codes that vary per sub-account
    name = _TRAILING_REF_RE.sub("", name).lower()
    return f"{t.get('date', '')}|{float(t.get('amount', 0)):.2f}|{name}"


def _deduplicate(transactions: List[Dict]) -> List[Dict]:
    """Remove duplicate transactions that appear across sub-accounts."""
    seen: Dict[str, Dict] = {}
    for t in transactions:
        key = _dedup_key(t)
        if key not in seen:
            seen[key] = t
    return list(seen.values())


def _looks_like_transfer(t: Dict) -> bool:
    """Heuristic: does this transaction look like an internal transfer?"""
    # Plaid categories tell us directly.
    categories = {c for c in (t.get("category") or [])}
    if "Transfer" in categories or "Payment" in categories:
        return True
    # Fall back to name matching (SimpleFIN / CSV have no categories).
    name = ((t.get("name") or "") + " " + (t.get("merchant_name") or "")).lower()
    return any(k in name for k in _TRANSFER_KEYWORDS)


def _txn_text(t: Dict) -> str:
    return ((t.get("name") or "") + " " + (t.get("merchant_name") or "")).lower()


def _looks_like_payment(t: Dict) -> bool:
    """Does the description use one of the bank shorthand tokens for a payment?"""
    text = _txn_text(t)
    return any(k in text for k in _PAYMENT_TOKENS)


def _is_card_like(a: Dict) -> bool:
    """Credit cards, including ones SimpleFIN mislabels as depository.

    SimpleFIN has no account-type field, so cards whose names don't say
    "credit"/"visa" (e.g. "VentureOne", "Discover it") land in depository.
    They still report an owed balance as negative, which checking doesn't.
    """
    a_type = (a.get("type") or "").lower()
    if a_type == "credit":
        return True
    return a_type == "depository" and float(a.get("current_balance") or 0) < 0


def _pays_tracked_card(t: Dict, accounts: List[Dict]) -> bool:
    """Is this a payment to a credit card that is itself a tracked account?

    The card's purchases are already counted as spending, so counting the
    payment too would double-count. Some sources never report the payment
    arriving on the card, so we can't rely on finding a matching inflow.
    """
    if not _looks_like_payment(t):
        return False
    text = _txn_text(t)
    issuers = [i for i in _CARD_ISSUERS if i in text]
    if not issuers:
        return False
    t_aid = t.get("account_id", "")
    for a in accounts:
        if a.get("account_id") == t_aid or not _is_card_like(a):
            continue
        label = f"{a.get('institution_name') or ''} {a.get('name') or ''}".lower()
        if any(i in label for i in issuers):
            return True
    return False


# "ONLINE TRANSFER TO XXXXX8718" — the destination account's last four digits.
_TRANSFER_TO_RE = re.compile(r"transfer\s+to\s+[x*#\s]*(\d{4})\b", re.IGNORECASE)
_ACCOUNT_LAST4_RE = re.compile(r"\((\d{4})\)\s*$")


def _transfers_to_tracked_account(t: Dict, accounts: List[Dict]) -> bool:
    """Is this a transfer that names another tracked cash or investment
    account as its destination?

    Banks don't always report the receiving side of a transfer, so there may
    be no matching inflow to find. Loans and cards are excluded on purpose:
    a mortgage payment is real spending, and card payments have their own check.
    """
    m = _TRANSFER_TO_RE.search(t.get("name") or "")
    if not m:
        return False
    last4 = m.group(1)
    t_aid = t.get("account_id", "")
    for a in accounts:
        if a.get("account_id") == t_aid:
            continue
        if (a.get("type") or "").lower() not in ("depository", "investment"):
            continue
        name_match = _ACCOUNT_LAST4_RE.search(a.get("name") or "")
        if a.get("mask") == last4 or (name_match and name_match.group(1) == last4):
            return True
    return False


def _is_income(t: Dict) -> bool:
    # In Plaid's convention, money IN is a negative amount.
    if (t.get("amount") or 0) >= 0:
        return False
    if t.get("pending"):
        return False
    categories = {c for c in (t.get("category") or [])}
    if categories & _INCOME_CATEGORIES:
        if "Transfer" in categories:
            # Transfers include a LOT of noise — require keyword confirmation.
            name = ((t.get("name") or "") + " " + (t.get("merchant_name") or "")).lower()
            return any(k in name for k in _PAYROLL_KEYWORDS)
        return True
    name = ((t.get("name") or "") + " " + (t.get("merchant_name") or "")).lower()
    return any(k in name for k in _PAYROLL_KEYWORDS)


_MIN_DAYS_FOR_AVERAGE = 60


def _estimate_monthly(txns: List[Dict], avg_amount: float, window_days: int) -> float:
    """Estimate monthly income from a group of same-source transactions.

    With 2+ transactions we detect the cadence from the gaps between them
    (e.g. ~14 days → biweekly → ~2.14 per month). With only 1 transaction
    we fall back to dividing by the window in months.
    """
    if len(txns) < 2:
        months = max(window_days / 30.0, 1.0)
        return avg_amount / months

    dates = sorted(_parse_date(t["date"]) for t in txns)
    gaps = [(dates[i] - dates[i - 1]).days for i in range(1, len(dates))]
    avg_gap = sum(gaps) / len(gaps)

    if avg_gap <= 0:
        avg_gap = 30.0

    payments_per_month = 30.0 / avg_gap
    return avg_amount * payments_per_month


def summarize_income(
    transactions: List[Dict],
    window_days: int = 90,
    accounts: Optional[List[Dict]] = None,
    date_range: Optional[DateRange] = None,
) -> IncomeSummary:
    cutoff, period_end, window_days = _resolve_period(window_days, date_range)

    if accounts:
        valid_ids = _account_ids_for_types(accounts, _INCOME_ACCOUNT_TYPES)
        scoped = [t for t in transactions if t.get("account_id") in valid_ids]
    else:
        scoped = transactions

    scoped = _deduplicate(scoped)
    income = [
        t for t in scoped
        if _is_income(t) and cutoff <= _parse_date(t["date"]) <= period_end
    ]

    # How many months of the period we actually have data for. A period can
    # reach back further than the bank history does; dividing by the full
    # period would then understate the average.
    income_account_ids = {t.get("account_id") for t in income}
    history_start = min(
        (_parse_date(t["date"]) for t in scoped
         if t.get("account_id") in income_account_ids and t.get("date")),
        default=cutoff,
    )
    covered_start = max(cutoff, history_start)
    covered_days = max((period_end - covered_start).days + 1, 1)
    covered_months = covered_days / 30.0
    # Short periods catch an arbitrary number of paychecks (one, two or
    # three), so project from pay cadence instead of averaging.
    use_average = window_days >= _MIN_DAYS_FOR_AVERAGE

    def _source_name(t: Dict) -> str:
        return (t.get("merchant_name") or t.get("name") or "Unknown").strip() or "Unknown"

    # Each source's usual gap between paychecks, from its whole history. A
    # short period may hold only two deposits, and one early or late paycheck
    # would otherwise skew the projection badly.
    history_dates: Dict[str, List[datetime]] = defaultdict(list)
    if not use_average:
        for t in scoped:
            if _is_income(t):
                history_dates[_source_name(t)].append(_parse_date(t["date"]))

    def _usual_gap(name: str) -> Optional[float]:
        days = sorted(set(history_dates.get(name, [])))
        gaps = sorted(g for g in ((b - a).days for a, b in zip(days, days[1:])) if g >= 5)
        if len(gaps) < 2:
            return None
        mid = len(gaps) // 2
        return gaps[mid] if len(gaps) % 2 else (gaps[mid - 1] + gaps[mid]) / 2

    groups: Dict[str, List[Dict]] = defaultdict(list)
    for t in income:
        key = (t.get("merchant_name") or t.get("name") or "Unknown").strip() or "Unknown"
        groups[key].append(t)

    sources: List[IncomeSource] = []
    total_monthly = 0.0

    for name, txns in groups.items():
        avg_amount = -sum(float(t["amount"]) for t in txns) / len(txns)
        if use_average:
            # What this source actually paid, spread over the months covered.
            # Summing a per-source pay *rate* instead would count a former
            # and a current employer as if both paid for the whole period.
            monthly = -sum(float(t["amount"]) for t in txns) / covered_months
        else:
            gap = _usual_gap(name)
            monthly = (
                avg_amount * 30.0 / gap if gap
                else _estimate_monthly(txns, avg_amount, window_days)
            )
        last = max(txns, key=lambda t: t["date"])
        deposits = sorted(
            [
                IncomeDeposit(
                    date=t["date"],
                    amount=round(-float(t["amount"]), 2),
                    description=(t.get("name") or "").strip(),
                )
                for t in txns
            ],
            key=lambda d: d.date,
            reverse=True,
        )
        sources.append(
            IncomeSource(
                name=name,
                average_monthly=round(monthly, 2),
                last_payment_date=str(last.get("date")),
                last_payment_amount=round(-float(last["amount"]), 2),
                transaction_count=len(txns),
                deposits=deposits,
            )
        )
        total_monthly += monthly

    sources.sort(key=lambda s: s.average_monthly, reverse=True)
    return IncomeSummary(
        total_monthly=round(total_monthly, 2),
        sources=sources,
        window_days=window_days,
        start_date=cutoff.date().isoformat(),
        end_date=period_end.date().isoformat(),
        covered_start_date=covered_start.date().isoformat(),
        basis="average" if use_average else "pay_cadence",
    )


def _get_spending_transactions(
    transactions: List[Dict],
    window_days: int = 30,
    accounts: Optional[List[Dict]] = None,
    date_range: Optional[DateRange] = None,
) -> List[Dict]:
    """Return deduplicated, non-transfer outflows from spending-eligible accounts.

    Covers ``date_range`` when given, otherwise the last ``window_days`` days.

    Transfer detection uses counterpart matching: an outflow is only
    filtered as an internal transfer if a matching inflow (same amount,
    within a few days) exists in a *different* active account. This means
    transfers to ignored accounts are kept as spending — the money left the
    user's tracked financial world.

    Payments to a tracked credit card are always filtered, since that card's
    purchases are already counted. Payments to an untracked or ignored card
    are kept — they are the only record of that spending.
    """
    cutoff, period_end, _ = _resolve_period(window_days, date_range)

    all_active_ids = {a["account_id"] for a in (accounts or [])}

    if accounts:
        valid_ids = _account_ids_for_types(accounts, _SPENDING_ACCOUNT_TYPES)
        scoped = [t for t in transactions if t.get("account_id") in valid_ids]
    else:
        scoped = transactions

    scoped = _deduplicate(scoped)

    # Index inflows across ALL active accounts (not just spending-eligible)
    # for counterpart matching.  Key = (amount,) → list of (date, account_id).
    # We match by amount and allow ±1 day for settlement differences.
    # Loan accounts are left out: a payment arriving on a mortgage or other
    # loan is real spending, not money moved between the user's own accounts.
    loan_ids = _account_ids_for_types(accounts or [], {"loan"})
    inflow_by_amount: Dict[float, List[tuple]] = defaultdict(list)
    for t in transactions:
        aid = t.get("account_id", "")
        if aid not in all_active_ids or aid in loan_ids:
            continue
        if (t.get("amount") or 0) < 0 and not t.get("pending"):
            amt = round(abs(float(t["amount"])), 2)
            inflow_by_amount[amt].append((_parse_date(t["date"]), aid))

    result = []
    for t in scoped:
        if (t.get("amount") or 0) <= 0 or t.get("pending"):
            continue
        if not (cutoff <= _parse_date(t["date"]) <= period_end):
            continue
        if _pays_tracked_card(t, accounts or []):
            continue  # Purchases on that card are already counted
        if _transfers_to_tracked_account(t, accounts or []):
            continue  # Money moved between the user's own accounts
        is_transfer = _looks_like_transfer(t)
        if is_transfer or _looks_like_payment(t):
            # Only filter if a matching inflow exists in a DIFFERENT active
            # account (settlement dates can differ — card payments routinely
            # post on the card days before they clear the paying account).
            max_days = _TRANSFER_MATCH_DAYS if is_transfer else _CARD_PAYMENT_MATCH_DAYS
            amt = round(float(t["amount"]), 2)
            t_date = _parse_date(t["date"])
            t_aid = t.get("account_id", "")
            matched = False
            for inf_date, inf_aid in inflow_by_amount.get(amt, []):
                if inf_aid != t_aid and abs((inf_date - t_date).days) <= max_days:
                    matched = True
                    break
            if matched:
                continue  # True internal transfer between active accounts
            # No matching inflow in other active accounts → spending
        result.append(t)

    for t in _unmatched_loan_payments(transactions, accounts or [], result):
        if cutoff <= _parse_date(t["date"]) <= period_end:
            result.append(t)
    return result


# Money arriving on a card that is not a refund: payments and reward credits.
_CARD_NON_REFUND_RE = re.compile(
    r"payment|pymt|pmt|autopay|thank you|statement credit|cash\s*back|reward", re.IGNORECASE
)
# Deposits to a bank account that say they are a refund.
_BANK_REFUND_RE = re.compile(r"refund|\btax ref\b|reversal", re.IGNORECASE)


def looks_like_refund(t: Dict, account: Optional[Dict]) -> bool:
    """Money in that reverses earlier spending: a merchant credit on a card,
    or a bank deposit described as a refund."""
    if (t.get("amount") or 0) >= 0 or not account:
        return False
    if (account.get("type") or "").lower() not in _SPENDING_ACCOUNT_TYPES:
        return False
    text = _txn_text(t)
    if _is_card_like(account):
        return not _CARD_NON_REFUND_RE.search(text)
    return bool(_BANK_REFUND_RE.search(text)) and not _looks_like_transfer(t)


def _get_refund_transactions(
    transactions: List[Dict],
    window_days: int = 30,
    accounts: Optional[List[Dict]] = None,
    date_range: Optional[DateRange] = None,
    refund_tags: Optional[Dict[str, bool]] = None,
) -> List[Dict]:
    """Money in that counts as negative spending. A tag from the user wins
    either way; untagged inflows are included when they look like a refund."""
    cutoff, period_end, _ = _resolve_period(window_days, date_range)
    refund_tags = refund_tags or {}
    by_id = {a["account_id"]: a for a in (accounts or [])}
    result = []
    for t in _deduplicate([t for t in transactions if t.get("account_id") in by_id]):
        if (t.get("amount") or 0) >= 0 or t.get("pending") or not t.get("date"):
            continue
        if not (cutoff <= _parse_date(t["date"]) <= period_end):
            continue
        tag = refund_tags.get(t.get("transaction_id") or "")
        if tag is False:
            continue
        if tag is True or looks_like_refund(t, by_id.get(t.get("account_id"))):
            result.append(t)
    return result


_LOAN_PAYMENT_RE = re.compile(r"\bpayment\b", re.IGNORECASE)
_LOAN_PAYMENT_MATCH_DAYS = 5


def _unmatched_loan_payments(
    transactions: List[Dict], accounts: List[Dict], counted: List[Dict]
) -> List[Dict]:
    """Loan payments the lender recorded that no tracked account shows leaving.

    A mortgage payment is normally counted from the checking side. When that
    side is missing — the paying account's history doesn't reach back that
    far, or the payment came from an account that isn't linked — the only
    record is the lender's "payment received" line, so count that instead.

    Lenders don't agree on the sign of a received payment, so match on the
    description and use the absolute amount. Escrow disbursements and refunds
    don't say "payment" and are ignored.
    """
    loan_accounts = {
        a["account_id"]: a for a in accounts if (a.get("type") or "").lower() == "loan"
    }
    if not loan_accounts:
        return []
    # Every outflow from a non-loan account, counted or not, by amount.
    outflows: Dict[float, List[datetime]] = defaultdict(list)
    active_ids = {a["account_id"] for a in accounts}
    for t in transactions:
        aid = t.get("account_id", "")
        if aid in active_ids and aid not in loan_accounts and (t.get("amount") or 0) > 0:
            outflows[round(float(t["amount"]), 2)].append(_parse_date(t["date"]))

    orphans = []
    for t in transactions:
        account = loan_accounts.get(t.get("account_id", ""))
        if not account or t.get("pending") or not t.get("date"):
            continue
        if not _LOAN_PAYMENT_RE.search(t.get("name") or ""):
            continue
        amount = round(abs(float(t.get("amount") or 0)), 2)
        if amount <= 0:
            continue
        day = _parse_date(t["date"])
        if any(abs((d - day).days) <= _LOAN_PAYMENT_MATCH_DAYS for d in outflows.get(amount, [])):
            continue  # already counted from the paying account
        orphans.append({
            **t,
            "amount": amount,
            # Say where the record came from, and give auto-rules the account to match on.
            "name": f"{(t.get('name') or '').strip()} · {account.get('name') or 'loan'}",
            "merchant_name": None,
        })
    return orphans


def monthly_spending(
    transactions: List[Dict],
    window_days: int = 30,
    accounts: Optional[List[Dict]] = None,
) -> float:
    spending = _get_spending_transactions(transactions, window_days, accounts)
    return round(sum(float(t["amount"]) for t in spending), 2)


_DEFAULT_CATEGORY = "other"


_CHECK_NUMBER_RE = re.compile(r"check\s*#?\s*(\d+)", re.IGNORECASE)
# A paper check: the description *starts* with "check <number>".
_IS_CHECK_RE = re.compile(r"^\s*check\s*#?\s*\d+", re.IGNORECASE)


def is_check(t: Dict) -> bool:
    """Paper checks all share one "merchant" (the word "check"), but each goes
    to a different payee, so they are categorized one at a time."""
    return bool(
        _IS_CHECK_RE.match(t.get("name") or "") or _IS_CHECK_RE.match(t.get("merchant_name") or "")
    )

# Frequency → monthly multiplier
_FREQ_TO_MONTHLY: Dict[str, float] = {
    "one_time": 0.0,
    "weekly": 52.0 / 12.0,
    "biweekly": 26.0 / 12.0,
    "monthly": 1.0,
    "quarterly": 1.0 / 3.0,
    "semiannual": 1.0 / 6.0,
    "annual": 1.0 / 12.0,
}


# (frequency, days between charges, tolerance in days), shortest first.
_CADENCES = [
    ("weekly", 7, 2),
    ("biweekly", 14, 3),
    ("monthly", 30, 6),
    ("quarterly", 91, 10),
    ("semiannual", 182, 15),
    ("annual", 365, 20),
]
# Short cadences need more evidence: two orders a week apart are usually a
# coincidence, while two charges a month or a year apart usually aren't.
_MIN_CHARGES = {"weekly": 4, "biweekly": 3, "monthly": 2, "quarterly": 2, "semiannual": 2, "annual": 2}


def _detect_frequency(dates: List[datetime]) -> Optional[str]:
    """Infer how often a merchant charges from the dates it charged.

    Uses the median gap so one long hole in the history (SimpleFIN only keeps
    ~90 days per sync, so months can be missing) doesn't hide a cadence. A
    gap that is a whole multiple of the cadence counts as consistent with it
    for the same reason. Returns None when there is no clear pattern.
    """
    days = sorted({d.date() for d in dates})
    if len(days) < 2:
        return None
    gaps = sorted((days[i] - days[i - 1]).days for i in range(1, len(days)))
    mid = len(gaps) // 2
    median = gaps[mid] if len(gaps) % 2 else (gaps[mid - 1] + gaps[mid]) / 2

    for name, target, tolerance in _CADENCES:
        if abs(median - target) > tolerance:
            continue
        if len(days) < _MIN_CHARGES[name]:
            return None

        def fits(gap: int) -> bool:
            periods = max(1, round(gap / target))
            return abs(gap - periods * target) <= tolerance * periods

        consistent = sum(1 for g in gaps if fits(g))
        return name if consistent / len(gaps) >= 0.75 else None
    return None


def detect_frequencies(spending: List[Dict]) -> Dict[str, str]:
    """Map normalized merchant name → detected charge frequency.

    ``spending`` should be the full available history, not just the window
    being displayed — more history means better detection.
    """
    by_merchant: Dict[str, List[datetime]] = defaultdict(list)
    for t in spending:
        key = _normalize_for_match(t.get("merchant_name") or t.get("name") or "")
        if key:
            by_merchant[key].append(_parse_date(t["date"]))
    detected: Dict[str, str] = {}
    for key, dates in by_merchant.items():
        freq = _detect_frequency(dates)
        if freq:
            detected[key] = freq
    return detected


_FULL_HISTORY_DAYS = 3650

MAX_RULE_PATTERN_LENGTH = 200


def compile_rule_pattern(pattern: str, match_type: str = "contains") -> "re.Pattern[str]":
    """Compile an auto-rule pattern. Raises ValueError with a readable message.

    ``contains`` is a case-insensitive substring match; ``regex`` is a
    case-insensitive regular expression searched anywhere in the description.
    """
    pattern = (pattern or "").strip()
    if not pattern:
        raise ValueError("pattern is empty")
    if len(pattern) > MAX_RULE_PATTERN_LENGTH:
        raise ValueError(f"pattern is longer than {MAX_RULE_PATTERN_LENGTH} characters")
    if match_type == "contains":
        return re.compile(re.escape(pattern), re.IGNORECASE)
    if match_type == "regex":
        try:
            return re.compile(pattern, re.IGNORECASE)
        except re.error as e:
            raise ValueError(f"invalid regex: {e}")
    raise ValueError(f"unknown match_type {match_type!r}")


def rule_match_text(t: Dict) -> str:
    """The text auto-rules are matched against: raw description + merchant."""
    name = (t.get("name") or "").strip()
    merchant = (t.get("merchant_name") or "").strip()
    return f"{name} {merchant}".strip() if merchant and merchant != name else name


def _compile_auto_rules(auto_rules: Optional[List[Dict[str, Any]]]) -> List[tuple]:
    """Compile enabled rules in priority order, skipping any that are broken."""
    compiled = []
    for r in auto_rules or []:
        if not r.get("enabled", True):
            continue
        try:
            rx = compile_rule_pattern(r.get("pattern", ""), r.get("match_type", "contains"))
        except ValueError:
            continue
        compiled.append((rx, r))
    return compiled


def spending_breakdown(
    transactions: List[Dict],
    merchant_categories: Dict[str, str],
    category_defs: List[Dict[str, Any]],
    window_days: int = 30,
    accounts: Optional[List[Dict]] = None,
    frequency_rules: Optional[Dict[str, str]] = None,
    auto_rules: Optional[List[Dict[str, Any]]] = None,
    detected_categories: Optional[Dict[str, str]] = None,
    date_range: Optional[DateRange] = None,
    transaction_categories: Optional[Dict[str, str]] = None,
    refund_tags: Optional[Dict[str, bool]] = None,
) -> Dict[str, Any]:
    """Categorize spending into user-defined categories.

    A transaction's category is decided by the first of these that applies:

    Refunds (see ``_get_refund_transactions``) are categorized the same way
    and appear as negative amounts, reducing their category's total.

    0. ``transaction_categories`` — the user picked a category for this one
       transaction (transaction id → category key). Used for checks.
    1. ``merchant_categories`` — the user picked a category for this exact
       merchant (normalized merchant name → category key). Skipped for
       checks, which share a merchant name but not a payee.
    2. ``auto_rules`` — ordered pattern rules; first enabled match wins.
    3. ``detected_categories`` — the recurring-charge detector's guess
       (normalized merchant name → "subscription"/"bill").
    4. "other".

    ``category_defs`` is the ordered list of category definitions (from storage).

    Each transaction's ``frequency`` is the user's choice for that merchant
    from ``frequency_rules`` if there is one, otherwise the cadence detected
    from the merchant's full charge history. ``frequency_source`` says which.
    """
    frequency_rules = frequency_rules or {}
    detected_categories = detected_categories or {}
    compiled_rules = _compile_auto_rules(auto_rules)
    period_start, period_end, window_days = _resolve_period(window_days, date_range)
    spending = _get_spending_transactions(transactions, window_days, accounts, date_range)
    detected_frequencies = detect_frequencies(
        _get_spending_transactions(transactions, _FULL_HISTORY_DAYS, accounts)
    )

    valid_keys = {c["key"] for c in category_defs}

    # Build account lookup
    account_map: Dict[str, str] = {}
    if accounts:
        for a in accounts:
            label = a.get("name") or ""
            inst = a.get("institution_name")
            if inst:
                label = f"{inst} — {label}"
            account_map[a["account_id"]] = label

    buckets: Dict[str, List[Dict[str, Any]]] = {c["key"]: [] for c in category_defs}
    totals: Dict[str, float] = {c["key"]: 0.0 for c in category_defs}

    refunds = _get_refund_transactions(transactions, window_days, accounts, date_range, refund_tags)
    accounts_by_id = {a["account_id"]: a for a in (accounts or [])}
    items = [(t, False) for t in spending] + [(t, True) for t in refunds]

    for t, is_refund in items:
        merchant_key = _normalize_for_match(t.get("merchant_name") or t.get("name") or "")
        amount = float(t["amount"])
        if is_refund:
            amount = -abs(amount)
        # A refund to a card follows the merchant's category. One paid into a
        # bank account (a tax refund, say) is categorized on its own.
        refund_alone = is_refund and not _is_card_like(accounts_by_id.get(t.get("account_id"), {}))
        cat_key: Optional[str] = None
        source = "default"
        rule_id: Optional[str] = None

        check = is_check(t)
        own = (transaction_categories or {}).get(t.get("transaction_id") or "")
        if own in valid_keys:
            cat_key, source = own, "manual"
        manual = None if (check or refund_alone) else merchant_categories.get(merchant_key)
        if cat_key is None and manual in valid_keys:
            cat_key, source = manual, "manual"
        if cat_key is None and compiled_rules:
            text = rule_match_text(t)
            for rx, rule in compiled_rules:
                # A rule pointing at a deleted category is skipped, not
                # treated as "other", so a later rule can still apply.
                if rule.get("category") in valid_keys and rx.search(text):
                    cat_key, source, rule_id = rule["category"], "rule", rule["id"]
                    break
        if cat_key is None:
            detected = detected_categories.get(merchant_key)
            if detected in valid_keys:
                cat_key, source = detected, "detected"
        if cat_key is None:
            cat_key = _DEFAULT_CATEGORY

        name = (t.get("name") or "").strip()
        entry: Dict[str, Any] = {
            "date": t["date"],
            "name": name,
            "amount": round(amount, 2),
            "merchant_key": merchant_key,
            "category": cat_key,
            "category_source": source,
            "account_name": account_map.get(t.get("account_id", ""), ""),
            "transaction_id": t.get("transaction_id"),
            # Whether picking a category applies to this transaction alone
            # or to everything from the merchant.
            "category_scope": "transaction" if (check or refund_alone) else "merchant",
        }
        if is_refund:
            entry["is_refund"] = True
        if rule_id:
            entry["rule_id"] = rule_id
        match_text = rule_match_text(t)
        if match_text != name:
            entry["match_text"] = match_text

        check_match = _CHECK_NUMBER_RE.search(name) or _CHECK_NUMBER_RE.search(
            t.get("merchant_name") or ""
        )
        if check_match:
            entry["check_number"] = check_match.group(1)

        no_freq = check or is_refund
        auto_freq = None if no_freq else detected_frequencies.get(merchant_key)
        manual_freq = None if no_freq else frequency_rules.get(merchant_key)
        if auto_freq:
            entry["detected_frequency"] = auto_freq
        if manual_freq:
            entry["frequency"] = manual_freq
            entry["frequency_source"] = "manual"
        elif auto_freq:
            entry["frequency"] = auto_freq
            entry["frequency_source"] = "auto"

        buckets[cat_key].append(entry)
        totals[cat_key] += amount

    for b in buckets.values():
        b.sort(key=lambda x: x["date"], reverse=True)

    # Build response — categories is an ordered list
    categories_out: List[Dict[str, Any]] = []
    for cdef in category_defs:
        k = cdef["key"]
        bucket_data: Dict[str, Any] = {
            "key": k,
            "label": cdef["label"],
            "show_frequency": cdef.get("show_frequency", False),
            "collapsed": cdef.get("collapsed", False),
            "total": round(totals.get(k, 0.0), 2),
            "transactions": buckets.get(k, []),
        }
        if cdef.get("show_frequency"):
            bucket_data.update(_compute_projected_costs(buckets.get(k, [])))
        categories_out.append(bucket_data)

    return {
        "window_days": window_days,
        "start_date": period_start.date().isoformat(),
        "end_date": period_end.date().isoformat(),
        "total": round(sum(totals.values()), 2),
        "categories": categories_out,
    }


def _compute_projected_costs(transactions: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Aggregate per-merchant costs and project monthly/annual equivalents,
    using each merchant's effective (manual or detected) frequency."""
    merchant_amounts: Dict[str, List[float]] = defaultdict(list)
    merchant_freq: Dict[str, str] = {}
    for t in transactions:
        if t.get("is_refund"):
            continue  # a refund is not a recurring cost
        merchant_amounts[t["merchant_key"]].append(t["amount"])
        if t.get("frequency"):
            merchant_freq[t["merchant_key"]] = t["frequency"]

    monthly_total = 0.0
    for merchant_key, amounts in merchant_amounts.items():
        avg = sum(amounts) / len(amounts)
        freq = merchant_freq.get(merchant_key)
        multiplier = _FREQ_TO_MONTHLY.get(freq or "", 0.0)
        if multiplier:
            monthly_total += avg * multiplier

    return {
        "monthly_equivalent": round(monthly_total, 2),
        "annual_equivalent": round(monthly_total * 12, 2),
    }


def _normalize_for_match(name: str) -> str:
    """Normalize a merchant name for matching against subscription merchants."""
    n = (name or "").lower()
    n = re.sub(r"[^a-z0-9 ]+", " ", n)
    n = re.sub(r"\s+\d+$", "", n)
    n = " ".join(n.split())
    for prefix in ("sq ", "tst ", "pp ", "paypal ", "venmo ", "cashout "):
        if n.startswith(prefix):
            n = n[len(prefix):]
    return n.strip()
