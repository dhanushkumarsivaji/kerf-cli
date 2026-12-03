export interface KerfConfig {
  defaultModel: "sonnet" | "opus" | "haiku";
  budgetWarningThreshold: number; // percentage (0-100)
  budgetBlockThreshold: number;   // percentage (0-100)
  pollingInterval: number;        // milliseconds
  dataDir: string;                // default: ~/.kerf
  enableHooks: boolean;
}

export interface BudgetStatus {
  budget: number;
  spent: number;
  remaining: number;
  percentUsed: number;
  isOverBudget: boolean;
  period: "daily" | "weekly" | "monthly";
  periodStart: string;
  periodEnd: string;
}

