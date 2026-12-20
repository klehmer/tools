# Finance Tracker - Development Guide

## Architecture

FastAPI backend + React/Vite/Tailwind/TypeScript frontend. JSON-file storage (no database). All data lives in `backend/data/` (gitignored).

### Backend (`backend/`)

- **main.py** — FastAPI app with all HTTP endpoints
- **storage.py** — JSON file CRUD for sources, accounts, transactions, goals, category/frequency rules, spending categories
- **income.py** — Income detection (payroll keywords + Plaid categories), spending breakdown with dynamic categories, counterpart-based transfer detection
- **subscriptions.py** — Recurring charge detection, subscription vs bill classification
- **networth.py** — Asset/liability bucketing from account balances
- **planning.py** — Goal projections and feasibility ratings
- **models.py** — Pydantic request/response models
- **plaid_client.py** — Plaid SDK wrapper
- **simplefin_client.py** — SimpleFIN Bridge client (90-day history cap)
- **manual.py** — Manual account creation + CSV import
- **agent.py** — Spending analyst agent: provider selection (Claude API tool loop or headless `claude` CLI), data tools, category/rule proposals

### Frontend (`frontend/src/`)

- **App.tsx** — Tab navigation (Dashboard, Accounts, Spending, Income, Goals)
- **components/DashboardPanel.tsx** — Net worth, income, spending, cash flow projections with per-category breakdowns
- **components/AccountsPanel.tsx** — Source/account management with ignore toggle
- **components/SpendingPanel.tsx** — Dynamic category buckets, category manager, frequency selectors, per-merchant categorization
- **components/RulesManager.tsx** — Auto-rule CRUD with live match preview and priority ordering (opened from the Spending tab)
- **components/AgentPanel.tsx** — Analyst tab: chat with the agent, Apply buttons for its suggested categories and rules
- **components/TransactionsPanel.tsx** — Transactions tab: every transaction across all accounts (in and out) from `GET /transactions/ledger`, with search, account, direction and type filters
- **components/IncomePanel.tsx** — Income sources with individual deposit history
- **services/api.ts** — Typed API client
- **types/index.ts** — All shared TypeScript interfaces

## Key Concepts

### Multi-source aggregation
Three source kinds: `plaid`, `simplefin`, `manual`. Each source has accounts and transactions. SimpleFIN uses inflow-positive sign convention (normalized to Plaid's outflow-positive on import). SimpleFIN caps each request at 90 days; older history comes from the backfill.

### Account ignore
Accounts can be marked `ignored` to exclude from all analytics while remaining visible and synced. Transfer detection uses counterpart matching: transfers to ignored accounts count as spending (no matching inflow in active accounts), while transfers between active accounts are correctly filtered.

### Dynamic spending categories
Categories are user-defined and stored in `spending_categories.json`. Default categories: subscription, bill, work_expense, food, vacation, other. Users can create/rename/delete categories. Each category can optionally enable frequency tracking (weekly through annual) for cost projections.

### Auto-categorization rules
Ordered pattern rules in `auto_rules.json`: `{id, pattern, match_type: contains|regex, category, enabled}`, matched case-insensitively against the raw bank description. A transaction's category comes from, in order: a hand-picked merchant category (`category_rules.json`), the first matching enabled auto-rule, the recurring-charge detector, then `other`. Each spending entry carries `category_source` (`manual`/`rule`/`detected`/`default`).

### Frequency detection
`income.detect_frequencies` infers each merchant's charge cadence (weekly → annual) from the median gap between its charges across the full history, tolerating missing months. A frequency the user sets (`frequency_rules.json`) overrides it; clearing that (DELETE `/spending/frequencies/{merchant}`) returns to auto. Entries carry `frequency`, `frequency_source` (`manual`/`auto`) and `detected_frequency`; projections use the effective frequency.

### Spending analyst agent
`POST /agent/chat` runs one turn and returns `{reply, actions, apply_now, trace}`. An action is one change: `create_category`, `create_rule`, `update_rule`, `delete_rule`, `set_merchant_category` or `set_transaction_category`, validated by `agent.validate_action` and given a plain `description` and `effect`. The agent itself never writes. `POST /agent/apply` carries actions out; the UI calls it immediately when `apply_now` is true (the user told the agent to make the change) and otherwise on Apply. Each assistant turn sent back as history carries an `[app note]` saying which actions were applied, pending or rejected. Provider is chosen by `AGENT_PROVIDER` in `backend/.env` (`auto` = Claude API if `ANTHROPIC_API_KEY` is set, else the local `claude` CLI). The API provider queries data through tools; the CLI provider runs with all tools disabled, gets a 365-day snapshot in the prompt and returns actions in a fenced `actions` block.

### Transfer detection
Uses counterpart matching instead of keyword-only filtering. An outflow is only filtered as an internal transfer if a matching inflow (same amount, ±1 day; ±5 days for payment-like descriptions) exists in a different active account. Payments naming a card issuer the user tracks are always filtered, since that card's purchases are already counted. Transfers to ignored accounts still count as spending.

### History backfill
Regular SimpleFIN sync fetches the latest 90 days (the bridge's per-request cap). `POST /sync/{source_id}/backfill` pages backwards in 45-day windows until two windows in a row are empty and merges by transaction id, so it is safe to re-run. Also available as "Backfill history" on the Accounts tab.

### Date ranges
`/spending` and `/income` take either `window_days` (last N days, up to 730) or `start_date`/`end_date` (YYYY-MM-DD, inclusive). The UI's `DateRangePicker` offers presets through 1 year plus a custom range.

### Transaction deduplication
SimpleFIN can report the same ACH on multiple sub-accounts. Dedup key: `(date, amount, normalized_name)`.

## Running

```bash
./start.sh  # Backend on :8000, frontend on :5175
```

## Common tasks

- **Add a new spending category**: POST `/spending/categories` or use the "Manage categories" UI
- **Categorize a merchant**: PUT `/spending/categorize` with merchant_name + category key
- **Add an auto-rule**: POST `/spending/auto-rules` with pattern + match_type + category, or use "Auto-rules" on the Spending tab
- **Set frequency**: PUT `/spending/frequency` with merchant_name + frequency
- **Ignore an account**: PATCH `/accounts/{id}/ignore` with `{"ignored": true}`

## Testing

```bash
cd frontend && npx tsc --noEmit  # TypeScript check
cd backend && python3 -c "import ast; ast.parse(open('main.py').read())"  # Syntax check
```

No test suite currently — verify manually via the UI and `http://localhost:8000/docs`.
