// Shared TypeScript types mirroring the backend responses.

export type CostLayer = {
  quantity: number;
  unit_cost: number;
  purchase_id?: string | null;
  batch_number?: string;
  expiry_date?: string | null;
  non_expiring?: boolean;
};

export type Product = {
  id: string;
  name: string;
  barcode: string;
  sku?: string | null;
  category?: string | null;
  quantity: number;
  purchase_price: number;
  sale_price: number;
  low_stock_threshold: number;
  created_at: string;
  updated_at: string;
  expiry_date?: string | null;
  cost_layers?: CostLayer[];
};

export type PartyType = "supplier" | "customer";
export type Party = {
  id: string;
  name: string;
  type: PartyType;
  phone: string;
  address: string;
  created_at: string;
  balance: number; // supplier: we owe; customer: they owe us
};

export type PaymentKind = "pay" | "receive" | "supplier_refund" | "customer_refund";
export type Payment = {
  id: string;
  party_id: string;
  party_name: string;
  party_type: PartyType;
  kind: PaymentKind;
  amount: number;
  adjustment: number;
  note: string;
  user_name: string;
  created_at: string;
  sale_id?: string | null;
  purchase_id?: string | null;
  bill_ref?: string;
  transaction_date?: string;
  client_id?: string | null;
};

export type CustomerBalanceTransfer = {
  id: string;
  from_party_id: string;
  to_party_id: string;
  from_party_name: string;
  to_party_name: string;
  amount: number;
  balance_amount: number;
  balance_type: "receivable" | "customer_credit";
  source_balance_before?: number;
  source_balance_after?: number;
  destination_balance_before?: number;
  destination_balance_after?: number;
  note: string;
  user_name: string;
  created_at: string;
};

export type OpeningBudgetTransaction = { id: string; amount: number; date: string; note: string; created_at: string; updated_at?: string; pending?: boolean; client_id?: string | null; deleted?: boolean };
export type Budget = { monthly_amount: number; opening_amount?: number; opening_transactions?: OpeningBudgetTransaction[]; spent_this_month: number; purchase_spent?: number; purchase_remaining?: number };

export type InventoryUsageRow = {
  product_id: string;
  name: string;
  quantity: number;
  rank: number;
  level: "High" | "Medium" | "Low";
};

export type SaleItem = {
  product_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  purchase_price: number;
  line_total: number;
};

export type Sale = {
  id: string;
  invoice_no: string;
  serial_no?: number;
  items: SaleItem[];
  customer_id?: string | null;
  customer_name: string;
  subtotal: number;
  discount: number;
  total: number;
  credit_applied?: number;
  amount_due?: number;
  previous_balance?: number;
  combined_due?: number;
  cogs: number;
  profit: number;
  note: string;
  cashier_id?: string;
  cashier_name: string;
  credit?: boolean; // sold on credit -> adds to customer's owed balance
  allow_negative_stock?: boolean;
  created_at: string;
  transaction_date?: string;
  pending?: boolean; // true while a locally-created sale is waiting to sync
};

export type PurchaseItem = {
  product_id: string;
  name: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
  batch_number?: string;
  expiry_date?: string | null;
  non_expiring?: boolean;
};

export type StockMovement = {
  id: string;
  product_id: string;
  product_name: string;
  movement_type: string;
  quantity_delta: number;
  reference: string;
  created_at: string;
  user_name: string;
  note: string;
  batch_number?: string;
  expiry_date?: string;
  non_expiring?: boolean;
};

export type Purchase = {
  id: string;
  ref_no: string;
  items: PurchaseItem[];
  supplier_id?: string | null;
  supplier_name: string;
  total: number;
  paid_amount?: number;
  note: string;
  user_name: string;
  created_at: string;
  transaction_date?: string;
  pending?: boolean; // true while a locally-created purchase is waiting to sync
};

export type ExpenseBucket = "cogs" | "operating" | "personal";
export type Expense = {
  id: string;
  title: string;
  category: string;
  bucket: ExpenseBucket;
  amount: number;
  note: string;
  user_name: string;
  created_at: string;
  transaction_date?: string;
};

export type ReportSummary = {
  range: string;
  revenue: number;
  gross_revenue: number;
  discount_total?: number;
  returns_total: number;
  returns_count: number;
  cogs_goods: number;
  cogs_expenses: number;
  cogs_total: number;
  personal_expenses: number;
  gross_profit: number;
  gross_profit_before_partner_allocation?: number;
  net_profit_before_partner_allocation?: number;
  partner_allocation_gross_profit?: number;
  partner_allocation_net_profit?: number;
  partner_allocation_other?: number;
  partner_allocation_total?: number;
  gross_profit_before_lost_stock?: number;
  lost_stock_gross_profit_transfer?: number;
  lost_stock_remaining_balance_addition?: number;
  lost_stock_transfers?: Array<{
    product_id: string;
    product_name: string;
    date: string;
    quantity: number;
    reason: string;
    purchase_cost: number;
    gross_profit_deduction: number;
    remaining_balance_addition: number;
  }>;
  lost_products_net_profit_deduction?: number;
  profit_products_net_profit_addition?: number;
  lost_products_net_profit_details?: Array<{
    product_id: string;
    product_name: string;
    date: string;
    quantity: number;
    reason: string;
    purchase_cost: number;
    net_profit_change: number;
  }>;
  profit_products_net_profit_details?: Array<{
    product_id: string;
    product_name: string;
    date: string;
    quantity: number;
    reason: string;
    purchase_cost: number;
    net_profit_change: number;
  }>;
  operating_expenses: number;
  lost_products_cost?: number;
  profit_products_value?: number;
  total_expenses: number;
  supplier_payments: number;
  customer_receipts: number;
  supplier_refunds?: number;
  customer_refunds?: number;
  net_profit_adjustment?: number;
  remaining_balance_adjustment?: number;
  opening_purchase_budget?: number;
  monthly_expenses_budget?: number;
  net_profit: number;
  remaining_balance: number;
  remaining_balance_opening_carry?: number;
  income_in?: number;
  income_out?: number;
  sales_income?: number;
  total_sell?: number;
  total_sell_minus_gross_profit_before_partner_allocation?: number;
  rb_daily?: Array<{ date: string; income_in: number; income_out: number; net: number; closing_balance: number }>;
  rb_monthly?: Array<{ month: string; income_in: number; income_out: number; net: number; closing_balance: number }>;
  units_sold: number;
  transactions: number;
  purchase_total: number;
  purchase_gross?: number;
  purchase_returns_total?: number;
  inventory_value: number;
  zero_cost_sold_quantity?: number;
  zero_cost_sales_value?: number;
  zero_cost_stock_quantity?: number;
  product_count: number;
  low_stock: Product[];
};

export type ReturnItem = {
  product_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  purchase_price: number;
  line_total: number;
};

export type ReturnRecord = {
  id: string;
  ref_no: string;
  sale_id: string;
  invoice_no: string;
  customer_name: string;
  items: ReturnItem[];
  refund_total: number;
  refund_cogs: number;
  refund_profit: number;
  reason: string;
  user_name: string;
  created_at: string;
};

export type DayCloseRow = {
  user_name: string;
  transactions: number;
  units: number;
  gross_sales: number;
  discount: number;
  cash_sales?: number;
  receipts?: number;
  refunds?: number;
  net_collected?: number;
  range?: string;
};

export type DayClose = {
  me: DayCloseRow;
  by_user: DayCloseRow[] | null;
};

export type CustomerRow = {
  customer_id?: string | null;
  name: string;
  orders: number;
  total: number;
  units: number;
};

export const EXPENSE_CATEGORIES = [
  "Rent",
  "Salaries",
  "Utilities",
  "Supplies",
  "Transport",
  "Marketing",
  "Maintenance",
  "Other",
];
