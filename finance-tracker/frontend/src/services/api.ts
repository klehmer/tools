import type {
  Account,
  AgentAction,
  AgentMessage,
  AgentReply,
  AgentStatus,
  AutoRule,
  AutoRuleInput,
  AutoRulePreview,
  RuleMatchType,
  CsvImportResult,
  DateRangeValue,
  DashboardSummary,
  Ledger,
  Goal,
  IncomeSummary,
  ManualAccountInput,
  NetWorthSnapshot,
  PlanResponse,
  Source,
  SpendingBreakdown,
  SpendingCategoryDef,
  SpendingFrequency,
  StatusResponse,
  Subscription,
  Transaction,
} from "../types";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers:
      init?.body instanceof FormData
        ? undefined
        : { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    let detail: string;
    try {
      const j = await res.json();
      detail = j.detail || JSON.stringify(j);
    } catch {
      detail = await res.text();
    }
    throw new Error(`${res.status} ${res.statusText}: ${detail}`);
  }
  return res.json();
}

export interface PlaidConfigResponse {
  configured: boolean;
  env: string;
  client_id_masked: string | null;
  has_secret: boolean;
  client_name: string;
  products: string[];
  country_codes: string[];
}

export interface PlaidConfigInput {
  client_id: string;
  secret: string;
  env: "sandbox" | "production";
  client_name?: string;
}

export interface BackfillResult {
  new_transactions: number;
  earliest_date: string | null;
  latest_date: string | null;
  total_transactions: number;
  errors: string[];
}

function rangeQuery(range: DateRangeValue): string {
  return range.kind === "custom"
    ? `start_date=${range.start}&end_date=${range.end}`
    : `window_days=${range.days}`;
}

export const api = {
  status: () => request<StatusResponse>("/status"),

  getConfig: () => request<PlaidConfigResponse>("/config"),
  saveConfig: (cfg: PlaidConfigInput) =>
    request<PlaidConfigResponse>("/config", {
      method: "POST",
      body: JSON.stringify(cfg),
    }),
  clearConfig: () => request<{ ok: boolean }>("/config", { method: "DELETE" }),

  // --- Plaid link flow
  createLinkToken: () =>
    request<{ link_token: string; expiration?: string }>("/link/token", {
      method: "POST",
    }),
  exchangePublicToken: (
    public_token: string,
    institution_name?: string,
    institution_id?: string
  ) =>
    request<{ source_id: string; institution_name?: string }>("/link/exchange", {
      method: "POST",
      body: JSON.stringify({ public_token, institution_name, institution_id }),
    }),

  // --- SimpleFIN
  claimSimpleFin: (setup_token: string, display_name?: string) =>
    request<{ source_id: string; display_name: string }>("/sources/simplefin/claim", {
      method: "POST",
      body: JSON.stringify({ setup_token, display_name }),
    }),

  // --- Manual accounts
  createManualAccount: (input: ManualAccountInput) =>
    request<Account>("/accounts/manual", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateBalance: (account_id: string, current_balance: number) =>
    request<Account>(`/accounts/${account_id}/balance`, {
      method: "PATCH",
      body: JSON.stringify({ current_balance }),
    }),
  setAccountIgnored: (account_id: string, ignored: boolean) =>
    request<Account>(`/accounts/${account_id}/ignore`, {
      method: "PATCH",
      body: JSON.stringify({ ignored }),
    }),
  deleteAccount: (account_id: string) =>
    request<{ ok: boolean }>(`/accounts/${account_id}`, { method: "DELETE" }),
  importCsv: (account_id: string, file: File, sign_convention = "auto") => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("sign_convention", sign_convention);
    return request<CsvImportResult>(`/accounts/${account_id}/csv`, {
      method: "POST",
      body: fd,
    });
  },

  // --- Sources (list + sync + unlink)
  listSources: () => request<Source[]>("/sources"),
  deleteSource: (source_id: string) =>
    request<{ ok: boolean }>(`/sources/${source_id}`, { method: "DELETE" }),
  syncAll: () => request<{ synced: number }>("/sync", { method: "POST" }),
  syncSource: (source_id: string) =>
    request<unknown>(`/sync/${source_id}`, { method: "POST" }),

  // --- Analytics
  dashboard: (range: DateRangeValue = { kind: "preset", days: 90 }) =>
    request<DashboardSummary>(`/dashboard?${rangeQuery(range)}`),
  networth: () => request<NetWorthSnapshot>("/networth"),
  accounts: () => request<Account[]>("/accounts"),
  transactions: (limit = 200, offset = 0, accountId?: string) => {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (accountId) params.set("account_id", accountId);
    return request<Transaction[]>(`/transactions?${params.toString()}`);
  },
  ledger: (range: DateRangeValue) =>
    request<Ledger>(`/transactions/ledger?${rangeQuery(range)}`),
  /** Leave one transaction out of the Dashboard figures, or put it back. */
  excludeTransaction: (transaction_id: string, excluded: boolean) =>
    request<unknown>(`/dashboard/exclusions/transactions/${encodeURIComponent(transaction_id)}`, {
      method: "PUT",
      body: JSON.stringify({ excluded }),
    }),
  /** Leave a whole category out of the Dashboard figures, or put it back. */
  excludeCategory: (key: string, excluded: boolean) =>
    request<unknown>(`/dashboard/exclusions/categories/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify({ excluded }),
    }),
  /** refund: true = count as a refund, false = never, null = decide automatically. */
  tagRefund: (transaction_id: string, refund: boolean | null, category?: string) =>
    request<{ ok: boolean }>(`/transactions/${encodeURIComponent(transaction_id)}/refund`, {
      method: "PUT",
      body: JSON.stringify({ refund, category }),
    }),
  subscriptions: () => request<Subscription[]>("/subscriptions"),
  income: (range: DateRangeValue) =>
    request<IncomeSummary>(`/income?${rangeQuery(range)}`),
  spending: (range: DateRangeValue) =>
    request<SpendingBreakdown>(`/spending?${rangeQuery(range)}`),
  backfillSource: (source_id: string) =>
    request<BackfillResult>(`/sync/${source_id}/backfill`, { method: "POST" }),
  /** Pass `transaction_id` to categorize that one transaction rather than the whole merchant. */
  categorize: (merchant_name: string, category: string, transaction_id?: string) =>
    request<{ ok: boolean }>("/spending/categorize", {
      method: "PUT",
      body: JSON.stringify({ merchant_name, category, transaction_id }),
    }),
  setFrequency: (merchant_name: string, frequency: SpendingFrequency) =>
    request<{ ok: boolean }>("/spending/frequency", {
      method: "PUT",
      body: JSON.stringify({ merchant_name, frequency }),
    }),

  clearFrequency: (merchant_key: string) =>
    request<{ ok: boolean }>(`/spending/frequencies/${encodeURIComponent(merchant_key)}`, {
      method: "DELETE",
    }),

  // --- Spending categories
  listSpendingCategories: () =>
    request<SpendingCategoryDef[]>("/spending/categories"),
  createSpendingCategory: (cat: SpendingCategoryDef) =>
    request<SpendingCategoryDef[]>("/spending/categories", {
      method: "POST",
      body: JSON.stringify(cat),
    }),
  updateSpendingCategory: (key: string, cat: SpendingCategoryDef) =>
    request<SpendingCategoryDef[]>(`/spending/categories/${key}`, {
      method: "PUT",
      body: JSON.stringify(cat),
    }),
  reorderSpendingCategories: (keys: string[]) =>
    request<SpendingCategoryDef[]>("/spending/categories/order", {
      method: "PUT",
      body: JSON.stringify({ keys }),
    }),
  deleteSpendingCategory: (key: string) =>
    request<SpendingCategoryDef[]>(`/spending/categories/${key}`, {
      method: "DELETE",
    }),

  // --- Auto-categorization rules
  listAutoRules: () => request<AutoRule[]>("/spending/auto-rules"),
  createAutoRule: (rule: AutoRuleInput) =>
    request<AutoRule[]>("/spending/auto-rules", {
      method: "POST",
      body: JSON.stringify(rule),
    }),
  updateAutoRule: (id: string, rule: AutoRuleInput) =>
    request<AutoRule[]>(`/spending/auto-rules/${id}`, {
      method: "PUT",
      body: JSON.stringify(rule),
    }),
  deleteAutoRule: (id: string) =>
    request<AutoRule[]>(`/spending/auto-rules/${id}`, { method: "DELETE" }),
  reorderAutoRules: (ids: string[]) =>
    request<AutoRule[]>("/spending/auto-rules/order", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    }),
  previewAutoRule: (pattern: string, match_type: RuleMatchType) =>
    request<AutoRulePreview>("/spending/auto-rules/preview", {
      method: "POST",
      body: JSON.stringify({ pattern, match_type }),
    }),

  // --- Spending analyst agent
  agentStatus: () => request<AgentStatus>("/agent/status"),
  agentApply: (actions: AgentAction[]) =>
    request<{ results: { ok: boolean; error?: string }[] }>("/agent/apply", {
      method: "POST",
      body: JSON.stringify({ actions }),
    }),
  agentChat: (messages: AgentMessage[]) =>
    request<AgentReply>("/agent/chat", {
      method: "POST",
      body: JSON.stringify({ messages }),
    }),

  // --- Goals
  listGoals: () => request<Goal[]>("/goals"),
  saveGoal: (goal: Goal) =>
    request<Goal>("/goals", { method: "POST", body: JSON.stringify(goal) }),
  deleteGoal: (id: string) =>
    request<{ ok: boolean }>(`/goals/${id}`, { method: "DELETE" }),
  runPlan: (goals: Goal[], assumed_return_annual = 0.06) =>
    request<PlanResponse>("/plan", {
      method: "POST",
      body: JSON.stringify({ goals, assumed_return_annual }),
    }),
};

export function formatCurrency(amount: number, currency = "USD"): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(amount);
}

export function formatCurrencyCents(amount: number, currency = "USD"): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).format(amount);
}
