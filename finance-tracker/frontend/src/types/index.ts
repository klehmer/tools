export type SourceKind = "plaid" | "simplefin" | "manual";

export interface Source {
  source_id: string;
  kind: SourceKind;
  display_name: string;
  linked_at: string;
  last_synced_at?: string | null;
  account_count: number;
  error?: string | null;
}

export interface Account {
  account_id: string;
  source_id: string;
  source_kind: SourceKind;
  institution_name?: string | null;
  name: string;
  official_name?: string | null;
  mask?: string | null;
  type: string;
  subtype?: string | null;
  current_balance: number;
  available_balance?: number | null;
  iso_currency_code?: string | null;
  manual: boolean;
  ignored: boolean;
}

export interface ManualAccountInput {
  name: string;
  type: "depository" | "investment" | "credit" | "loan" | "brokerage" | "other";
  subtype?: string | null;
  current_balance: number;
  iso_currency_code?: string;
  institution_name?: string | null;
  mask?: string | null;
}

export interface AssetBucket {
  label: string;
  amount: number;
  account_ids: string[];
}

export interface LiabilityBucket {
  label: string;
  amount: number;
  account_ids: string[];
}

export interface NetWorthSnapshot {
  as_of: string;
  total_assets: number;
  total_liabilities: number;
  net_worth: number;
  assets: AssetBucket[];
  liabilities: LiabilityBucket[];
}

export interface Transaction {
  transaction_id: string;
  account_id: string;
  source_id: string;
  date: string;
  name: string;
  merchant_name?: string | null;
  amount: number;
  iso_currency_code?: string | null;
  category: string[];
  pending: boolean;
  payment_channel?: string | null;
}

export interface Subscription {
  id: string;
  merchant: string;
  average_amount: number;
  frequency: "weekly" | "biweekly" | "monthly" | "quarterly" | "annual" | "irregular";
  last_charge_date: string;
  next_expected_date?: string | null;
  annualized_cost: number;
  sample_transaction_ids: string[];
  status: "active" | "inactive";
  kind: "subscription" | "bill";
}

export interface IncomeDeposit {
  date: string;
  amount: number;
  description: string;
}

export interface IncomeSource {
  name: string;
  average_monthly: number;
  last_payment_date?: string | null;
  last_payment_amount?: number | null;
  transaction_count: number;
  deposits: IncomeDeposit[];
}

export interface IncomeSummary {
  total_monthly: number;
  sources: IncomeSource[];
  window_days: number;
  start_date?: string;
  end_date?: string;
}

export interface Goal {
  id?: string;
  name: string;
  target_amount: number;
  target_date: string;
  current_amount: number;
  monthly_contribution?: number | null;
  notes?: string | null;
  kind: "savings" | "debt_payoff" | "retirement" | "purchase" | "other";
  created_at?: string | null;
}

export interface GoalProjection {
  goal: Goal;
  months_remaining: number;
  required_monthly: number;
  projected_end_amount: number;
  on_track: boolean;
  shortfall: number;
  advice: string[];
}

export interface PlanResponse {
  projections: GoalProjection[];
  total_required_monthly: number;
  available_monthly_surplus: number;
  feasibility: "comfortable" | "tight" | "infeasible";
  summary: string;
}

export interface StatusResponse {
  configured: boolean;
  env: string;
  products: string[];
  country_codes: string[];
  client_name: string;
  linked_source_count: number;
  source_counts_by_kind: Record<string, number>;
  account_count: number;
  last_synced_at?: string | null;
}

export type SpendingFrequency = "one_time" | "weekly" | "biweekly" | "monthly" | "quarterly" | "semiannual" | "annual";

/** A period to analyse: the last N days, or explicit inclusive YYYY-MM-DD dates. */
export type DateRangeValue =
  | { kind: "preset"; days: number }
  | { kind: "custom"; start: string; end: string };

export interface SpendingCategoryDef {
  key: string;
  label: string;
  show_frequency: boolean;
  collapsed: boolean;
  position: number;
}

export interface SpendingTransaction {
  date: string;
  name: string;
  amount: number;
  merchant_key: string;
  category: string;
  account_name: string;
  check_number?: string;
  /** Effective frequency: the user's choice if set, otherwise the detected one. */
  frequency?: SpendingFrequency;
  frequency_source?: "manual" | "auto";
  /** Cadence detected from this merchant's charge history, if any. */
  detected_frequency?: SpendingFrequency;
  /** What decided the category: a hand-picked merchant, an auto-rule, the recurring-charge detector, or nothing. */
  category_source?: "manual" | "rule" | "detected" | "default";
  transaction_id?: string;
  /** Left out of the Dashboard: on its own, or because its whole category is. */
  dashboard_excluded?: "transaction" | "category";
  /** Money back: shown as a negative amount that reduces the category total. */
  is_refund?: boolean;
  /** Whether a category choice applies to this transaction alone or to the whole merchant. */
  category_scope?: "transaction" | "merchant";
  rule_id?: string;
}

export type RuleMatchType = "contains" | "regex";

export interface AutoRuleInput {
  pattern: string;
  match_type: RuleMatchType;
  category: string;
  enabled: boolean;
}

export interface AutoRule extends AutoRuleInput {
  id: string;
  /** Spending transactions in the last 90 days this rule decides. */
  match_count?: number | null;
}

export interface AutoRulePreview {
  window_days: number;
  match_count: number;
  total: number;
  sample: SpendingTransaction[];
}

export interface AgentStatus {
  available: boolean;
  provider: "anthropic" | "claude_code" | null;
  configured_provider: string;
  model: string | null;
  detail: string;
}

export interface AgentMessage {
  role: "user" | "assistant";
  content: string;
}

/** A change the analyst prepared. Sent back unchanged to POST /agent/apply. */
export interface AgentAction {
  type:
    | "create_category"
    | "create_rule"
    | "update_rule"
    | "delete_rule"
    | "set_merchant_category"
    | "set_transaction_category";
  /** Plain-language summary written by the server. */
  description: string;
  reason: string;
  effect?: { match_count: number; total: number; set_by_hand?: number; window_days: number };
  [field: string]: unknown;
}

export interface AgentTraceEntry {
  tool: string;
  input: Record<string, unknown>;
  error?: string;
}

export interface AgentReply {
  reply: string;
  actions: AgentAction[];
  /** True when the user told the analyst to make the change: apply without asking. */
  apply_now: boolean;
  trace: AgentTraceEntry[];
  provider: string;
  model: string | null;
}

export interface SpendingBucket {
  key: string;
  label: string;
  show_frequency: boolean;
  collapsed: boolean;
  total: number;
  transactions: SpendingTransaction[];
  monthly_equivalent?: number;
  annual_equivalent?: number;
  /** The whole category is left out of the Dashboard. */
  dashboard_excluded?: boolean;
  /** Amount in this category left out of the Dashboard. */
  dashboard_excluded_total?: number;
  dashboard_excluded_count?: number;
}

export interface SpendingBreakdown {
  window_days: number;
  start_date: string;
  end_date: string;
  total: number;
  categories: SpendingBucket[];
}

export interface PeriodProjection {
  monthly: number;
  quarterly: number;
  annual: number;
}

export interface CategorySummary {
  key: string;
  label: string;
  total_in_window: number;
  projection: PeriodProjection;
  transaction_count: number;
}

export interface DashboardSummary {
  net_worth: NetWorthSnapshot;
  income: PeriodProjection;
  spending: PeriodProjection;
  cash_flow: PeriodProjection;
  category_summaries: CategorySummary[];
  linked_source_count: number;
  source_counts_by_kind: Record<string, number>;
  account_count: number;
  last_synced_at?: string | null;
  excluded_spending_total: number;
  excluded_spending_count: number;
  excluded_income_total: number;
  excluded_income_count: number;
  excluded_categories: string[];
}

export interface CsvImportResult {
  detected_columns: Record<string, string>;
  row_count: number;
  imported: number;
  skipped: number;
  errors: string[];
}
export type LedgerKind = "spending" | "refund" | "income" | "other_in" | "transfer" | "ignored_account";

export interface LedgerTransaction {
  transaction_id: string;
  date: string;
  name: string;
  merchant_name?: string | null;
  /** Positive = money out, negative = money in. */
  amount: number;
  account_id: string;
  account_name: string;
  institution_name?: string | null;
  pending: boolean;
  kind: LedgerKind;
  category_key?: string | null;
  category?: string | null;
  dashboard_excluded?: "transaction" | "category" | null;
  /** true/false when the user tagged it as (not) a refund; null when automatic. */
  refund_tag?: boolean | null;
}

export interface Ledger {
  start_date: string;
  end_date: string;
  transactions: LedgerTransaction[];
}
