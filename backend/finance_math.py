"""Pure financial arithmetic shared by the online report endpoint and unit tests.

All amounts are rounded to two decimal places at report boundaries. Stock-only
adjustments are not finance entries. A row can affect only the target field(s)
explicitly named by accounting_target.
"""
import math
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Iterable, Mapping


def money_round(value: float) -> float:
    """Round money to 2dp half-up, matching the JS epsilon-safe half-up.

    Python round() is banker's rounding on the binary float, so
    money_round(2.675) == 2.67 while the app shows Rs2.68. Decimal(str(...))
    with ROUND_HALF_UP plus a 1e-9 epsilon (for computed sums a hair below
    a half-cent, e.g. 1.0049999999999999) aligns both sides:
    2.675 -> 2.68, 1.005 -> 1.01, -2.675 -> -2.68.
    Half-up was chosen over banker's rounding (flagged to user).
    """
    try:
        v = float(value or 0.0)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(v):
        return 0.0
    epsilon = Decimal("1e-9") if v >= 0 else Decimal("-1e-9")
    return float((Decimal(str(v)) + epsilon).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _amount(row: Mapping[str, Any], key: str, default: float = 0.0) -> float:
    try:
        value = row.get(key, default)
        return float(default if value is None else value)
    except (TypeError, ValueError):
        return float(default)


SUPPLIER_PAYMENT_KINDS = {"pay", "supplier_payment", "payment", "paid"}
SUPPLIER_REFUND_KINDS = {"supplier_refund", "refund_from_supplier"}


def _is_supplier_party(row):
    party_type = str(row.get("party_type") or "").strip().lower()
    return party_type in ("", "supplier")


def is_supplier_payment(row) -> bool:
    """All supplier cash payments cut Remaining Balance exactly once.

    Canonical rows are kind="pay". Legacy/restored rows may carry an alias
    kind; count those only for a supplier (or missing party_type, legacy).
    A "pay" row belonging to a customer is not supplier cash and must not cut.
    """
    if row.get("deleted") is True:
        return False
    kind = str(row.get("kind") or "").strip().lower()
    return kind in SUPPLIER_PAYMENT_KINDS and _is_supplier_party(row)


def is_supplier_refund(row) -> bool:
    if row.get("deleted") is True:
        return False
    kind = str(row.get("kind") or "").strip().lower()
    return kind in SUPPLIER_REFUND_KINDS and _is_supplier_party(row)


def _row_order_key(row):
    return (
        str(row.get("created_at") or ""),
        str(row.get("_id") or row.get("id") or ""),
        str(row.get("client_id") or ""),
    )


def dedupe_payments(rows):
    """One active row per replay identity, deterministic earliest copy wins.

    Dedupe must happen before period/carry classification. Sorting by
    created_at then id makes the online winner match the offline winner;
    deduping inside each period let one duplicate count in carry and again
    in the selected period.
    """
    seen_client_ids=set(); seen_ids=set(); out=[]
    for row in sorted((r for r in rows if r.get("deleted") is not True), key=_row_order_key):
        cid=str(row.get("client_id") or "").strip()
        rid=str(row.get("_id") or row.get("id") or "").strip()
        if (cid and cid in seen_client_ids) or (rid and rid in seen_ids):
            continue
        if cid: seen_client_ids.add(cid)
        if rid: seen_ids.add(rid)
        out.append(row)
    return out


# Replay/restore duplicates must count once in every finance collection,
# not only payments: a duplicated sale/return/expense client_id otherwise
# moves Remaining Balance twice online while the offline report dedupes.
dedupe_rows = dedupe_payments


def dedupe_adjustments(rows):
    """Newest edited adjustment copy wins, matching the offline cache.

    Adjustments are edited in place; an old replayed copy must not shadow
    the edited amount/date. Period and carry derive from this same list.
    """
    def _time(row):
        return str(row.get("edited_at") or row.get("created_at") or row.get("date") or "")
    ordered=sorted(
        (r for r in rows if r.get("deleted") is not True),
        key=lambda r: (_time(r), _row_order_key(r)),
        reverse=True,
    )
    seen_client_ids=set(); seen_ids=set(); seen_fallback=set(); out=[]
    for row in ordered:
        cid=str(row.get("client_id") or "").strip()
        rid=str(row.get("_id") or row.get("id") or "").strip()
        fallback="" if cid or rid else "|".join(str(row.get(k) or "") for k in (
            "product_id", "date", "delta", "reason", "adjustment_type",
            "loss_cost", "profit_value", "accounting_target",
            "net_profit_adjustment", "remaining_balance_adjustment"))
        if ((cid and cid in seen_client_ids) or (rid and rid in seen_ids)
                or (fallback and fallback in seen_fallback)):
            continue
        if cid: seen_client_ids.add(cid)
        if rid: seen_ids.add(rid)
        if fallback: seen_fallback.add(fallback)
        out.append(row)
    return sorted(out, key=_row_order_key)


def opening_budget_movement(rows, legacy_amount=0.0, period_start=None, period_end=None):
    """Opening budget counts ONLY ONCE and remains permanent (user,
    2026-12-20: "The opening budget count only one and it remain
    permanent if i delete transaction of opening budget or add
    transaction then amount change").

    An entry is Income In only in its transaction period; in every
    later selected period it is in opening carry, never In again.
    Delete removes exactly that entry once (deleted tombstone wins
    over a replayed active copy, same client_id/id); duplicate replay
    counts once. Legacy singleton counts once ONLY when no ledger row
    has ever existed, so deleting the last entry cannot resurrect it
    and ledger + Settings total never double-count. Dateless entries
    are permanent (carry before a period, In for all-time/to-date).
    Rows may carry "_entry_date" (date) pre-parsed by the caller;
    otherwise a YYYY-MM-DD "date" is parsed here.
    Mirrors openingBudgetMovement in frontend report-math.ts.
    """
    from datetime import date as _date

    raw = list(rows or [])

    def _key(row):
        return str(row.get("client_id") or "").strip() or str(
            row.get("id") or row.get("_id") or "").strip()

    deleted_keys = {_key(r) for r in raw if r.get("deleted") is True and _key(r)}
    seen = set()
    active = []
    for row in raw:
        if row.get("deleted") is True:
            continue
        key = _key(row)
        if key and (key in deleted_keys or key in seen):
            continue
        if key:
            seen.add(key)
        active.append(row)

    def _day(row):
        entry = row.get("_entry_date")
        if entry is not None:
            return entry
        raw_day = str(row.get("date") or "")[:10]
        try:
            return _date.fromisoformat(raw_day)
        except ValueError:
            return None

    in_period = 0.0
    carry_before = 0.0
    total = 0.0
    in_period_rows = []

    def _classify(amount, day, row=None):
        nonlocal in_period, carry_before, total
        total += amount
        if day is not None and period_start is not None and day < period_start:
            carry_before += amount
            return
        if day is not None and period_end is not None and day >= period_end:
            total -= amount
            return
        if day is None and period_start is not None:
            carry_before += amount
            return
        in_period += amount
        if row is not None:
            in_period_rows.append(row)

    for row in active:
        _classify(_amount(row, "amount"), _day(row), row)
    legacy = 0.0
    if not raw:
        try:
            legacy = float(legacy_amount or 0.0)
        except (TypeError, ValueError):
            legacy = 0.0
        if legacy:
            _classify(legacy, None)
    return {
        "in_period": money_round(in_period),
        "carry_before": money_round(carry_before),
        "total": money_round(total),
        "total_active": money_round(
            sum(_amount(r, "amount") for r in active) + legacy),
        "legacy_counted": legacy != 0,
        "active_rows": active,
        "in_period_rows": in_period_rows,
    }


def _line_cost_total(row: Mapping[str, Any], cost_key: str, fallback_price_key: str) -> float | None:
    """Return item-level recorded cost when any line has a cost snapshot."""
    items = row.get("items") or []
    if not items:
        return None
    has_cost = any(item.get(cost_key) is not None or item.get(fallback_price_key) is not None for item in items)
    if not has_cost:
        return None
    total = 0.0
    for item in items:
        quantity = max(0.0, _amount(item, "quantity"))
        if item.get(cost_key) is not None:
            total += _amount(item, cost_key)
        else:
            total += quantity * max(0.0, _amount(item, fallback_price_key))
    return money_round(total)


def sale_cogs(row) -> float:
    """Use header COGS, then item snapshots, then legacy total-minus-profit."""
    if row.get("cogs") is not None:
        return _amount(row, "cogs")
    item_cost = _line_cost_total(row, "line_cogs", "purchase_price")
    if item_cost is not None:
        return item_cost
    if row.get("profit") is not None:
        return _amount(row, "total") - _amount(row, "profit")
    return 0.0


def return_cogs(row) -> float:
    """Use return header COGS, then item snapshots, then legacy refund-profit."""
    if row.get("refund_cogs") is not None:
        return _amount(row, "refund_cogs")
    item_cost = _line_cost_total(row, "line_cogs", "purchase_price")
    if item_cost is not None:
        return item_cost
    if row.get("refund_profit") is not None:
        return _amount(row, "refund_total") - _amount(row, "refund_profit")
    return 0.0


def sale_profit(row) -> float:
    """Sale profit is net invoice total minus the best recorded COGS source."""
    if row.get("cogs") is not None:
        return _amount(row, "total") - sale_cogs(row)
    item_cost = _line_cost_total(row, "line_cogs", "purchase_price")
    if item_cost is not None:
        return _amount(row, "total") - item_cost
    if row.get("profit") is not None:
        return _amount(row, "profit")
    return _amount(row, "total")


def return_profit(row) -> float:
    if row.get("refund_cogs") is not None:
        return _amount(row, "refund_total") - return_cogs(row)
    item_cost = _line_cost_total(row, "line_cogs", "purchase_price")
    if item_cost is not None:
        return _amount(row, "refund_total") - item_cost
    if row.get("refund_profit") is not None:
        return _amount(row, "refund_profit")
    return _amount(row, "refund_total")


def expense_bucket(row) -> str:
    """Missing/unknown legacy bucket is operating, as expense_public
    already displays it; excluding it left Net Profit too high."""
    bucket = str(row.get("bucket") or "").strip().lower()
    return bucket if bucket in ("cogs", "operating", "personal") else "operating"


def zero_cost_audit(sales, products) -> dict:
    """Diagnostic only (no formula change): units sold/stocked at zero
    recorded cost count as pure profit, the main suspect when Gross
    Profit looks too high. Sale lines use cost_layers_used when present
    so a partly zero-cost line is measured exactly."""
    sold_qty = 0.0
    sold_value = 0.0
    for sale in sales or []:
        if sale.get("deleted") is True:
            continue
        for item in sale.get("items") or []:
            qty = max(0.0, _amount(item, "quantity"))
            if qty <= 0:
                continue
            lots = item.get("cost_layers_used") or []
            if lots:
                zero_qty = sum(max(0.0, _amount(lot, "quantity")) for lot in lots
                               if _amount(lot, "unit_cost") <= 0)
                zero_qty = min(qty, zero_qty)
            else:
                line_cogs = item.get("line_cogs")
                unit_cost = (_amount(item, "line_cogs") / qty if line_cogs is not None
                             else _amount(item, "purchase_price"))
                zero_qty = qty if unit_cost <= 0 else 0.0
            if zero_qty > 0:
                sold_qty += zero_qty
                sold_value += zero_qty * max(0.0, _amount(item, "unit_price"))
    stock_qty = 0.0
    for product in products or []:
        if product.get("deleted") is True:
            continue
        on_hand = max(0.0, _amount(product, "quantity"))
        if on_hand <= 0:
            continue
        layers = [lot for lot in (product.get("cost_layers") or [])
                  if _amount(lot, "quantity") > 0]
        if layers:
            zero_qty = sum(_amount(lot, "quantity") for lot in layers
                           if _amount(lot, "unit_cost") <= 0)
            layer_qty = sum(_amount(lot, "quantity") for lot in layers)
            if layer_qty < on_hand and _amount(product, "purchase_price") <= 0:
                zero_qty += on_hand - layer_qty
            stock_qty += min(on_hand, zero_qty)
        elif _amount(product, "purchase_price") <= 0:
            stock_qty += on_hand
    return {
        "zero_cost_sold_quantity": round(sold_qty, 8),
        "zero_cost_sales_value": money_round(sold_value),
        "zero_cost_stock_quantity": round(stock_qty, 8),
    }


def partner_allocation_source(row: Mapping[str, Any]):
    """Which profit a partner allocation cuts: "gross", "net" or "other".

    Allocations were always taken from Net Profit, but the old client stored
    source="gross_profit" on every allocation (that value only ever meant
    Gross for cash in/out). Treating legacy "gross_profit" allocations as
    Gross would suddenly cut Gross Profit for all historical allocations, so
    only the explicit new source "gross_profit_allocation" cuts Gross.
    Legacy/missing/"net_profit" allocations cut Net, as they always meant.
    "other" is money from outside profit and cuts neither.
    """
    if row.get("kind") != "profit_allocation" or row.get("deleted") is True:
        return None
    source = str(row.get("source") or "")
    if source == "gross_profit_allocation":
        return "gross"
    if source == "other":
        return "other"
    return "net"


def partner_allocation_totals(rows: Iterable[Mapping[str, Any]]) -> dict[str, float]:
    totals = {"gross": 0.0, "net": 0.0, "other": 0.0}
    # Replay duplicate allocation (same client_id) must cut profit once.
    for row in dedupe_rows(list(rows or [])):
        source = partner_allocation_source(row)
        if source:
            totals[source] += _amount(row, "amount")
    return {key: money_round(value) for key, value in totals.items()}


def calculate_finance_totals(
    sales: Iterable[Mapping[str, Any]],
    returns: Iterable[Mapping[str, Any]],
    expenses: Iterable[Mapping[str, Any]],
    payments: Iterable[Mapping[str, Any]],
    stock_adjustments: Iterable[Mapping[str, Any]],
    opening_purchase_budget: float = 0.0,
    monthly_expenses_budget: float = 0.0,
    partner_allocations: Iterable[Mapping[str, Any]] = (),
) -> dict[str, float]:
    # Deleted rows are tombstones, not finance entries. Filter every
    # collection here defensively so a stale cache/caller cannot resurrect
    # a deleted sale, return, expense, payment or reversed adjustment
    # (e.g. a deleted Rs1,000 sale must not add Rs1,000 to Net Sales).
    sales = dedupe_rows([row for row in sales if row.get("deleted") is not True])
    returns = dedupe_rows([row for row in returns if row.get("deleted") is not True])
    expenses = dedupe_rows([row for row in expenses if row.get("deleted") is not True])
    payments = dedupe_payments([row for row in payments if row.get("deleted") is not True])
    stock_adjustments = dedupe_adjustments([row for row in stock_adjustments if row.get("deleted") is not True])

    gross_revenue = money_round(sum(
        _amount(row, "subtotal", _amount(row, "total") + max(0.0, _amount(row, "discount")))
        for row in sales))
    sales_revenue = money_round(sum(_amount(row, "total") for row in sales))
    returns_total = money_round(sum(_amount(row, "refund_total") for row in returns))
    returns_cogs = money_round(sum(return_cogs(row) for row in returns))
    revenue = money_round(sales_revenue - returns_total)
    # Effective discount given (stored discount above subtotal floors total
    # at 0, so gross - billed is the discount actually given).
    discount_total = money_round(max(0.0, gross_revenue - sales_revenue))

    gross_profit_before_partner_allocation = money_round(
        sum(sale_profit(row) for row in sales)
        - sum(return_profit(row) for row in returns)
    )
    allocation = partner_allocation_totals(partner_allocations)
    # A Gross-source allocation cuts Gross Profit (and therefore Net once,
    # through the formula below). A Net-source allocation cuts Net only.
    gross_profit = money_round(
        gross_profit_before_partner_allocation - allocation["gross"]
    )
    cogs_goods = money_round(
        sum(sale_cogs(row) for row in sales) - returns_cogs
    )
    cogs_expenses = money_round(sum(_amount(row, "amount") for row in expenses if expense_bucket(row) == "cogs"))
    operating_expenses = money_round(sum(_amount(row, "amount") for row in expenses if expense_bucket(row) == "operating"))
    personal_expenses = money_round(sum(_amount(row, "amount") for row in expenses if expense_bucket(row) == "personal"))
    total_expenses = money_round(cogs_expenses + operating_expenses + personal_expenses)

    supplier_payments = money_round(sum(_amount(row, "amount") for row in payments if is_supplier_payment(row)))
    customer_receipts = money_round(sum(_amount(row, "amount") for row in payments if row.get("kind") == "receive"))
    supplier_refunds = money_round(sum(_amount(row, "amount") for row in payments if is_supplier_refund(row)))
    customer_refunds = money_round(sum(_amount(row, "amount") for row in payments if row.get("kind") == "customer_refund"))

    # Ignore legacy/corrupted values in the destination not selected by the row.
    net_profit_adjustment = money_round(sum(
        _amount(row, "net_profit_adjustment")
        for row in stock_adjustments
        if row.get("accounting_target", "none") in ("net_profit", "both", "split_50_50", "net_profit_to_remaining_balance")
    ))
    remaining_balance_adjustment = money_round(sum(
        _amount(row, "remaining_balance_adjustment")
        for row in stock_adjustments
        if row.get("accounting_target", "none") in ("remaining_balance", "both", "split_50_50", "net_profit_to_remaining_balance")
    ))

    # COGS expenses are routed to Remaining Balance, not Net Profit.
    # Operating and personal expenses both reduce Net Profit. Partner
    # allocation then cuts the profit it was taken from: Gross-source is
    # already inside gross_profit above (cut once, never twice); Net-source
    # is deducted here. Headline Net/Gross therefore move when an allocation
    # is recorded, edited or deleted (user, 2026-12-19).
    net_profit_before_partner_allocation = money_round(
        gross_profit_before_partner_allocation
        - operating_expenses - personal_expenses + net_profit_adjustment
    )
    net_profit = money_round(
        gross_profit - operating_expenses - personal_expenses
        + net_profit_adjustment - allocation["net"]
    )

    # Store formula (user, 2026-12-15: "Operating cut from only gross
    # profit only"): operating expenses reduce Gross Profit to Net Profit
    # above and are NOT deducted again here.
    # Net Sales - Gross Profit - Supplier Payments - COGS Expenses
    # + Supplier Refunds + Opening Purchase Budget (Settings only).
    # Monthly expense budget removed from calculations (user,
    # 2026-12-19: "Remove this budget from expenses side and its
    # calculations remain only opening budget from setting"); the
    # monthly_expenses_budget parameter is kept for caller compatibility
    # and deliberately ignored, stored value untouched.
    # Remaining Balance keeps the pre-allocation Gross Profit: allocation is
    # a profit share, not cash in, so cutting Gross there would manufacture
    # cash and inflate Remaining Balance by the allocation amount.
    # User correction 2026-12-20: "remaining balance show direct
    # revenue not show total sell- gross profit before partner profit
    # allocation then other formula as use before". RB must NOT use
    # direct revenue (full net sales) as Income In. Income In =
    # (Total Sell - Gross Profit before partner allocation) + supplier
    # refunds + opening entries + positive adjustment. Gross here is
    # BEFORE partner allocation, so allocation never moves RB.
    # Customer receipts are separate info, never double-counted.
    # Operating expenses still do not cut RB (user setting, PR #75).
    total_sell_minus_gross = money_round(revenue - gross_profit_before_partner_allocation)
    # Gross In/Out per adjustment row, matching daily/monthly and offline:
    # +100 and -30 adjustments show In 100 / Out 30, not netted In 70.
    _rb_adj_rows = [
        _amount(row, "remaining_balance_adjustment")
        for row in stock_adjustments
        if row.get("accounting_target", "none") in ("remaining_balance", "both", "split_50_50", "net_profit_to_remaining_balance")
    ]
    income_in = money_round(total_sell_minus_gross + supplier_refunds + float(opening_purchase_budget or 0.0) + sum(max(0.0, a) for a in _rb_adj_rows))
    income_out = money_round(supplier_payments + cogs_expenses + sum(max(0.0, -a) for a in _rb_adj_rows))
    remaining_balance = money_round(income_in - income_out)

    return {
        "gross_revenue": gross_revenue,
        "sales_revenue": sales_revenue,
        "discount_total": discount_total,
        "returns_total": returns_total,
        "returns_cogs": returns_cogs,
        "revenue": revenue,
        "gross_profit": gross_profit,
        "gross_profit_before_partner_allocation": gross_profit_before_partner_allocation,
        "net_profit_before_partner_allocation": net_profit_before_partner_allocation,
        "partner_allocation_gross_profit": allocation["gross"],
        "partner_allocation_net_profit": allocation["net"],
        "partner_allocation_other": allocation["other"],
        "partner_allocation_total": money_round(allocation["gross"] + allocation["net"]),
        "cogs_goods": cogs_goods,
        "cogs_expenses": cogs_expenses,
        "operating_expenses": operating_expenses,
        "personal_expenses": personal_expenses,
        "total_expenses": total_expenses,
        "supplier_payments": supplier_payments,
        "customer_receipts": customer_receipts,
        "supplier_refunds": supplier_refunds,
        "customer_refunds": customer_refunds,
        "net_profit_adjustment": net_profit_adjustment,
        "remaining_balance_adjustment": remaining_balance_adjustment,
        "net_profit": net_profit,
        "income_in": income_in,
        "income_out": income_out,
        "sales_income": total_sell_minus_gross,
        "total_sell": revenue,
        "total_sell_minus_gross_profit_before_partner_allocation": total_sell_minus_gross,
        "remaining_balance": remaining_balance,
    }



def signed_customer_balance_transfer(source_balance: float, requested_amount: float) -> float:
    """Return the signed amount to move out of a customer balance.

    Positive customer balances are receivables; negative balances are credits
    owed by the store. A transfer keeps that sign while moving the value.
    """
    try:
        source = float(source_balance)
        requested = float(requested_amount)
    except (TypeError, ValueError):
        raise ValueError("Transfer amount and source balance must be valid numbers")
    if not math.isfinite(source) or not math.isfinite(requested):
        raise ValueError("Transfer amount and source balance must be valid numbers")
    amount = money_round(requested)
    available = money_round(abs(source))
    if amount <= 0:
        raise ValueError("Transfer amount must be greater than zero")
    if available <= 0:
        raise ValueError("The source customer has no remaining balance or credit to transfer")
    if amount > available:
        raise ValueError("Transfer amount cannot exceed the source customer's remaining balance or credit")
    return amount if source > 0 else -amount


def apply_customer_balance_transfers(
    balances: Mapping[str, float],
    transfers: Iterable[Mapping[str, Any]],
) -> dict[str, float]:
    """Apply immutable source-to-destination customer balance ledger entries."""
    result = {
        str(party_id): money_round(_amount({"balance": balance}, "balance"))
        for party_id, balance in balances.items()
    }
    for transfer in transfers:
        source_id = str(transfer.get("from_party_id") or "")
        destination_id = str(transfer.get("to_party_id") or "")
        if not source_id or not destination_id or source_id == destination_id:
            continue
        signed_amount = money_round(_amount(transfer, "balance_amount"))
        if signed_amount == 0:
            continue
        result[source_id] = money_round(result.get(source_id, 0.0) - signed_amount)
        result[destination_id] = money_round(result.get(destination_id, 0.0) + signed_amount)
    return result


def edited_sale_totals(*, items_total: float, discount: float, prior_balance: float,
                       include_previous_balance: bool, apply_customer_credit: bool,
                       saved_previous_balance: float = 0.0, same_customer: bool = True) -> dict[str, float]:
    """Totals for an edited sale.

    A previous balance already shown on the saved sale is a snapshot (for
    example 300 on a 700 bill = 1000 combined). Editing the items to 800 must
    keep that same 300 snapshot, giving 1100 -- it must not be recomputed
    from a later ledger balance (payments since then would shrink it) and it
    must not be charged a second time. Only a sale that did not already
    include a previous balance snapshots the current prior balance.
    """
    total = money_round(max(0.0, float(items_total or 0.0) - capped_discount(items_total, discount)))
    saved = money_round(float(saved_previous_balance or 0.0))
    prior = money_round(float(prior_balance or 0.0))
    credit_applied = money_round(min(total, max(0.0, -prior))) if apply_customer_credit else 0.0
    if include_previous_balance and same_customer and saved > 0:
        previous_balance = saved
    elif include_previous_balance and prior > 0:
        previous_balance = prior
    elif apply_customer_credit and prior < 0:
        previous_balance = prior
    else:
        previous_balance = 0.0
    amount_due = money_round(max(0.0, total - credit_applied))
    combined_due = money_round(max(0.0, previous_balance + total)) if previous_balance else amount_due
    return {
        "total": total,
        "credit_applied": credit_applied,
        "previous_balance": previous_balance,
        "amount_due": amount_due,
        "combined_due": combined_due,
    }


def purchase_edit_additions(old_items, new_items) -> list[dict[str, Any]]:
    """Return only the added/increased lines of a purchase edit, or raise.

    Adding another product (or increasing a line) must work even when part
    of the original purchase lot has already been sold. That is only safe
    when every original line is still present unchanged (same product, cost,
    batch and expiry, at least the same quantity); the caller then applies
    just these additions to stock instead of reversing the whole lot.
    """
    def key(item):
        return (
            str(item.get("product_id") or ""),
            round(float(item.get("unit_cost", 0) or 0), 8),
            str(item.get("batch_number") or "").strip(),
            str(item.get("expiry_date") or "").strip(),
            bool(item.get("non_expiring", False)),
        )
    remaining = {}
    for item in new_items:
        remaining[key(item)] = remaining.get(key(item), 0.0) + float(item.get("quantity", 0) or 0)
    for item in old_items:
        k = key(item)
        qty = float(item.get("quantity", 0) or 0)
        if remaining.get(k, 0.0) + 1e-9 < qty:
            raise ValueError("original purchase line changed")
        remaining[k] = remaining.get(k, 0.0) - qty
    additions = []
    for item in new_items:
        k = key(item)
        qty = min(float(item.get("quantity", 0) or 0), max(0.0, remaining.get(k, 0.0)))
        if qty > 1e-9:
            additions.append({**item, "quantity": qty})
            remaining[k] -= qty
    return additions


def _finite(value: Any, default: float = 0.0) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if math.isfinite(number) else default


def capped_discount(subtotal: float, discount: float) -> float:
    """Discount actually stored on a bill: never below 0, never above the
    subtotal. Typing Rs1,500 discount on a Rs1,000 bill already floored the
    total at 0, but storing 1,500 corrupted later refund/report math."""
    return money_round(min(max(0.0, _finite(subtotal)), max(0.0, _finite(discount))))


def price_lot_segments(
    lines: Iterable[Mapping[str, Any]],
    *,
    already_returned_qty: float,
    return_qty: float,
    price_key: str = "unit_price",
) -> list[dict[str, Any]]:
    """Allocate a return across the original bill lines in order.

    Duplicate lines for one product at different prices are separate price
    lots: sale lines 5 @ Rs100 + 5 @ Rs200 with 4 already returned, returning
    3 more is 1 @ 100 + 2 @ 200 = Rs500 gross. Using only the first line's
    price gave Rs300 and only the last gave Rs600. Each segment keeps the
    source line's fields (batch/expiry/cost layers) with its own quantity.
    """
    skip = max(0.0, _finite(already_returned_qty))
    remaining = max(0.0, _finite(return_qty))
    segments: list[dict[str, Any]] = []
    for line in lines:
        if remaining <= 1e-9:
            break
        line_qty = max(0.0, _finite(line.get("quantity")))
        skipped = min(line_qty, skip)
        skip -= skipped
        take = min(line_qty - skipped, remaining)
        if take > 1e-9:
            price = max(0.0, _finite(line.get(price_key)))
            segments.append({
                **dict(line),
                "quantity": take,
                price_key: price,
                "gross_line_total": money_round(take * price),
            })
            remaining -= take
    if remaining > 1e-6:
        raise ValueError("Return quantity exceeds the quantity on the original bill")
    return segments


def discounted_return_refund(
    *,
    gross_refund: float,
    subtotal: float,
    total: float,
    prior_refund_total: float = 0.0,
    completes_bill: bool = False,
) -> float:
    """Net refund for returned goods from a discounted bill.

    The bill discount is spread proportionally over the bill: a Rs1,000 bill
    with Rs100 discount was paid at Rs900, so a full return refunds Rs900
    (not Rs1,000) and a half return refunds Rs450. The refund is capped at
    the bill total not yet refunded, and the return that completes the bill
    trues up rounding so all refunds together equal the bill total exactly.
    """
    bill_subtotal = max(0.0, _finite(subtotal))
    bill_total = max(0.0, _finite(total))
    prior = max(0.0, _finite(prior_refund_total))
    remaining_net = money_round(max(0.0, bill_total - prior))
    if completes_bill:
        return remaining_net
    if bill_subtotal <= 1e-9:
        return 0.0
    ratio = min(1.0, bill_total / bill_subtotal)
    return money_round(min(remaining_net, max(0.0, _finite(gross_refund)) * ratio))


def allocate_net_refund(gross_amounts: Iterable[float], net_total: float) -> list[float]:
    """Split a net refund across return lines proportionally to their gross
    amounts, with the last line truing up rounding so parts sum exactly."""
    gross = [max(0.0, _finite(amount)) for amount in gross_amounts]
    net = money_round(max(0.0, _finite(net_total)))
    if not gross:
        return []
    gross_total = sum(gross)
    if gross_total <= 1e-9:
        return [0.0] * len(gross)
    parts = [money_round(net * amount / gross_total) for amount in gross[:-1]]
    parts.append(money_round(net - sum(parts)))
    return parts


# ---------------------------------------------------------------------------
# Negative-stock pending cost (Option A, user cotton example 2026-12-23)
#
# Stock 0, sell 6 cotton @ Rs200 with old buy price Rs150: provisional
# profit +Rs300, stock -6. Buying 6 @ Rs250 to complete the negative
# stock makes real COGS Rs1,500 and profit -Rs300. The negative portion
# of a sale is therefore saved as a pending segment (provisional cost);
# a later purchase allocates to the oldest pending segments first and
# reprices sale COGS/profit. Only purchase quantity above the pending
# deficit becomes a stock layer. Deallocating (purchase edit/delete/
# supplier return) turns allocated segments back to pending at their
# provisional cost, so profit always matches the actual purchase.
# ---------------------------------------------------------------------------

def _seg_qty(seg) -> float:
    return max(0.0, _finite(seg.get("quantity")))


def is_pending_segment(seg) -> bool:
    return bool(seg.get("pending_negative_stock"))


def is_allocated_segment(seg) -> bool:
    return bool(seg.get("allocated_negative_stock"))


def mark_negative_pending(used_layers, stock_before: float, quantity: float, allow_negative_stock: bool = False) -> list[dict[str, Any]]:
    """Split the fallback (unverified) tail of a sale's used layers into
    genuinely unverified positive stock vs pending negative stock.

    Only units beyond the stock that existed before this line are
    pending: stock 2, sell 6 -> 4 pending; stock 0, sell 6 -> 6 pending;
    stock -6, sell 2 more -> 2 pending. Missing layers for positive
    stock stay cost_unverified so the caller still blocks guessing.
    """
    # Checkbox ON: every unknown-cost unit is pending (0 stock, and low
    # stock whose lots are missing/unverified) so sale is not blocked;
    # direct restock reprices it. Checkbox OFF: only below-zero units.
    unverified_qty = sum(_seg_qty(seg) for seg in used_layers if seg.get("cost_unverified"))
    pending_qty = unverified_qty if allow_negative_stock else max(0.0, _finite(quantity) - max(0.0, _finite(stock_before)))
    if pending_qty <= 1e-9:
        return [dict(seg) for seg in used_layers]
    result: list[dict[str, Any]] = []
    # Pending units are the LAST units sold, so walk from the tail.
    remaining_pending = pending_qty
    tail: list[dict[str, Any]] = []
    for seg in reversed([dict(s) for s in used_layers]):
        qty = _seg_qty(seg)
        if remaining_pending > 1e-9 and seg.get("cost_unverified"):
            take = min(qty, remaining_pending)
            if qty - take > 1e-9:
                tail.append({**seg, "quantity": qty - take})
            tail.append({
                "quantity": take,
                "unit_cost": max(0.0, _finite(seg.get("unit_cost"))),
                "provisional_unit_cost": max(0.0, _finite(seg.get("unit_cost"))),
                "purchase_id": None,
                "batch_number": "",
                "expiry_date": None,
                "non_expiring": False,
                "pending_negative_stock": True,
            })
            remaining_pending -= take
        else:
            tail.append(seg)
    result = list(reversed(tail))
    return result


def _recompute_sale_totals(sale: dict) -> None:
    cogs = 0.0
    for item in sale.get("items", []) or []:
        segments = item.get("cost_layers_used") or []
        if segments:
            line_cogs = money_round(sum(_seg_qty(s) * max(0.0, _finite(s.get("unit_cost"))) for s in segments))
            item["line_cogs"] = line_cogs
            qty = _finite(item.get("quantity"))
            if qty > 1e-9:
                item["purchase_price"] = round(line_cogs / qty, 8)
        cogs += _finite(item.get("line_cogs"))
    sale["cogs"] = money_round(cogs)
    sale["profit"] = money_round(_finite(sale.get("total")) - sale["cogs"])


def _recompute_return_totals(ret: dict) -> None:
    cogs = 0.0
    for item in ret.get("items", []) or []:
        segments = item.get("cost_layers_used") or []
        if segments:
            line_cogs = money_round(sum(_seg_qty(s) * max(0.0, _finite(s.get("unit_cost"))) for s in segments))
            item["line_cogs"] = line_cogs
            qty = _finite(item.get("quantity"))
            if qty > 1e-9:
                item["purchase_price"] = round(line_cogs / qty, 8)
        cogs += _finite(item.get("line_cogs"))
    ret["refund_cogs"] = money_round(cogs)
    ret["refund_profit"] = money_round(_finite(ret.get("refund_total")) - ret["refund_cogs"])


def _pending_qty_in_items(items, product_id: str) -> float:
    total = 0.0
    for item in items or []:
        if str(item.get("product_id") or "") != str(product_id):
            continue
        for seg in item.get("cost_layers_used") or []:
            if is_pending_segment(seg):
                total += _seg_qty(seg)
    return total


def pending_exposure(sales, returns, product_id: str) -> float:
    """Net pending units: sale pending minus customer-return pending."""
    sale_pending = sum(_pending_qty_in_items(s.get("items"), product_id) for s in sales if s.get("deleted") is not True)
    return_pending = sum(_pending_qty_in_items(r.get("items"), product_id) for r in returns if r.get("deleted") is not True)
    return max(0.0, sale_pending - return_pending)


def allocate_purchase_to_pending(sales, returns, *, product_id: str, quantity: float,
                                 unit_cost: float, purchase_id, batch_number: str = "",
                                 expiry_date=None, non_expiring: bool = False,
                                 legacy_unverified: bool = False) -> float:
    """Allocate purchase units to oldest pending negative sales first.

    Mutates the given sale dicts (callers persist changed rows) and
    returns the allocated quantity; the caller adds only the residual
    quantity as a stock layer. Net exposure subtracts pending units
    already returned by customers, so a returned unit is never priced
    twice. With legacy_unverified, old unverified fallback segments
    (pre-pending-marker sales) are treated as pending candidates; used
    only by historical reconciliation against leftover stock layers.
    """
    remaining = max(0.0, _finite(quantity))
    if remaining <= 1e-9:
        return 0.0
    cost = max(0.0, _finite(unit_cost))

    def candidate(seg) -> bool:
        if is_pending_segment(seg):
            return True
        return bool(legacy_unverified and seg.get("cost_unverified")
                    and not seg.get("purchase_id"))

    # Pending returned units cancel exposure sale-by-sale.
    returned_pending: dict[str, float] = {}
    for ret in returns:
        if ret.get("deleted") is True:
            continue
        qty = _pending_qty_in_items(ret.get("items"), product_id)
        if qty > 1e-9:
            key = str(ret.get("sale_id") or "")
            returned_pending[key] = returned_pending.get(key, 0.0) + qty

    allocated = 0.0
    for sale in sorted((s for s in sales if s.get("deleted") is not True), key=_row_order_key):
        if remaining <= 1e-9:
            break
        sale_key = str(sale.get("_id") or sale.get("id") or "")
        # Legacy sales may carry no id in pure tests; exposure then uses
        # the aggregate returned-pending pool under the empty key.
        cancel = returned_pending.get(sale_key, 0.0)
        changed = False
        for item in sale.get("items", []) or []:
            if remaining <= 1e-9:
                break
            if str(item.get("product_id") or "") != str(product_id):
                continue
            new_segments = []
            for seg in item.get("cost_layers_used") or []:
                qty = _seg_qty(seg)
                if remaining > 1e-9 and candidate(seg):
                    exposure = max(0.0, qty - cancel)
                    cancel = max(0.0, cancel - qty)
                    take = min(exposure, remaining)
                    if take > 1e-9:
                        provisional = max(0.0, _finite(seg.get("provisional_unit_cost", seg.get("unit_cost"))))
                        new_segments.append({
                            "quantity": take,
                            "unit_cost": cost,
                            "provisional_unit_cost": provisional,
                            "purchase_id": purchase_id,
                            "batch_number": str(batch_number or ""),
                            "expiry_date": expiry_date or None,
                            "non_expiring": bool(non_expiring),
                            "allocated_negative_stock": True,
                        })
                        allocated += take
                        remaining -= take
                        changed = True
                        qty -= take
                    if qty > 1e-9:
                        new_segments.append({**seg, "quantity": qty,
                                             "pending_negative_stock": True,
                                             "provisional_unit_cost": max(0.0, _finite(seg.get("provisional_unit_cost", seg.get("unit_cost"))))})
                        if seg.get("cost_unverified"):
                            new_segments[-1].pop("cost_unverified", None)
                            new_segments[-1].pop("cost_issue", None)
                            changed = True
                    continue
                new_segments.append(seg)
            item["cost_layers_used"] = new_segments
        if changed:
            _recompute_sale_totals(sale)
            sale["_pending_reallocated"] = True
    return allocated


def deallocate_purchase_from_sales(sales, returns, *, purchase_id, product_id: str = "",
                                   quantity: float | None = None, unit_cost: float | None = None) -> float:
    """Reverse allocated segments from one purchase back to pending.

    Used by purchase edit/delete and supplier return. Newest sales are
    deallocated first (the allocation being undone is the latest one).
    Matching customer-return allocated segments become pending too, so
    net exposure stays exact. Returns deallocated net quantity.
    """
    remaining = None if quantity is None else max(0.0, _finite(quantity))
    if remaining is not None and remaining <= 1e-9:
        return 0.0
    deallocated = 0.0

    def matches(seg, item) -> bool:
        if not is_allocated_segment(seg):
            return False
        if str(seg.get("purchase_id") or "") != str(purchase_id or ""):
            return False
        if product_id and str(item.get("product_id") or "") != str(product_id):
            return False
        if unit_cost is not None and abs(_finite(seg.get("unit_cost")) - _finite(unit_cost)) > 1e-6:
            return False
        return True

    # Net allocated per sale = sale allocated - return allocated.
    return_allocated: dict[str, float] = {}
    for ret in returns:
        if ret.get("deleted") is True:
            continue
        for item in ret.get("items", []) or []:
            for seg in item.get("cost_layers_used") or []:
                if matches(seg, item):
                    key = str(ret.get("sale_id") or "")
                    return_allocated[key] = return_allocated.get(key, 0.0) + _seg_qty(seg)

    ordered = sorted((s for s in sales if s.get("deleted") is not True), key=_row_order_key, reverse=True)
    for sale in ordered:
        if remaining is not None and remaining <= 1e-9:
            break
        sale_key = str(sale.get("_id") or sale.get("id") or "")
        cancel = return_allocated.get(sale_key, 0.0)
        changed = False
        for item in sale.get("items", []) or []:
            new_segments = []
            for seg in item.get("cost_layers_used") or []:
                qty = _seg_qty(seg)
                if matches(seg, item) and (remaining is None or remaining > 1e-9):
                    exposure = max(0.0, qty - cancel)
                    cancel = max(0.0, cancel - qty)
                    take = exposure if remaining is None else min(exposure, remaining)
                    if take > 1e-9:
                        provisional = max(0.0, _finite(seg.get("provisional_unit_cost", seg.get("unit_cost"))))
                        new_segments.append({
                            "quantity": take,
                            "unit_cost": provisional,
                            "provisional_unit_cost": provisional,
                            "purchase_id": None,
                            "batch_number": "",
                            "expiry_date": None,
                            "non_expiring": False,
                            "pending_negative_stock": True,
                        })
                        deallocated += take
                        if remaining is not None:
                            remaining -= take
                        changed = True
                        qty -= take
                    if qty > 1e-9:
                        new_segments.append({**seg, "quantity": qty})
                    continue
                new_segments.append(seg)
            item["cost_layers_used"] = new_segments
        if changed:
            _recompute_sale_totals(sale)
            sale["_pending_reallocated"] = True

    # Customer-return allocated segments stay allocated: they cancel
    # the matching sale allocated units, so net allocated falls by
    # exactly the deallocated quantity.
    return deallocated


def allocated_quantity(sales, returns, *, purchase_id, product_id: str = "",
                       unit_cost: float | None = None) -> float:
    """Net units of one purchase allocated to negative sales."""
    def total(rows, is_return):
        qty = 0.0
        for row in rows:
            if row.get("deleted") is True:
                continue
            for item in row.get("items", []) or []:
                if product_id and str(item.get("product_id") or "") != str(product_id):
                    continue
                for seg in item.get("cost_layers_used") or []:
                    if not is_allocated_segment(seg):
                        continue
                    if str(seg.get("purchase_id") or "") != str(purchase_id or ""):
                        continue
                    if unit_cost is not None and abs(_finite(seg.get("unit_cost")) - _finite(unit_cost)) > 1e-6:
                        continue
                    qty += _seg_qty(seg)
        return qty
    return max(0.0, total(sales, False) - total(returns, True))
