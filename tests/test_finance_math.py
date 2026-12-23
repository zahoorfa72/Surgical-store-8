import os
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "backend")))
from finance_math import (
    apply_customer_balance_transfers,
    money_round,
    calculate_finance_totals,
    signed_customer_balance_transfer,
    edited_sale_totals,
    purchase_edit_additions,
    capped_discount,
    price_lot_segments,
    discounted_return_refund,
    allocate_net_refund,
    partner_allocation_source,
    partner_allocation_totals,
    sale_profit,
    return_profit,
    expense_bucket,
    zero_cost_audit,
    mark_negative_pending,
    allocate_purchase_to_pending,
    deallocate_purchase_from_sales,
    pending_exposure,
)


class FinanceMathTests(unittest.TestCase):
    def setUp(self):
        self.sales = [{
            "subtotal": 120.00,
            "total": 100.00,
            "cogs": 60.00,
            "profit": 40.00,
        }]
        self.returns = [{
            "refund_total": 20.00,
            "refund_cogs": 12.00,
            "refund_profit": 8.00,
        }]
        self.expenses = [
            {"bucket": "cogs", "amount": 5.00},
            {"bucket": "operating", "amount": 3.00},
            {"bucket": "personal", "amount": 2.00},
        ]
        self.payments = [
            {"kind": "pay", "amount": 10.00},
            {"kind": "supplier_refund", "amount": 3.00},
            {"kind": "receive", "amount": 25.00},
            {"kind": "customer_refund", "amount": 4.00},
        ]

    def test_discount_returns_and_profit_expense_formula(self):
        result = calculate_finance_totals(
            self.sales, self.returns, self.expenses, self.payments, [],
            opening_purchase_budget=20, monthly_expenses_budget=4,
        )
        self.assertEqual(result["gross_revenue"], 120.00)
        self.assertEqual(result["revenue"], 80.00)
        self.assertEqual(result["cogs_goods"], 48.00)
        self.assertEqual(result["gross_profit"], 32.00)
        self.assertEqual(result["total_expenses"], 10.00)
        self.assertEqual(result["net_profit"], 27.00)
        # Operating Rs3 cut from Gross Profit only, not Remaining Balance.
        # Monthly budget Rs4 removed from calculations (user, 2026-12-19),
        # opening Rs20 only, Total Sell - Gross before allocation
        # (user correction 2026-12-20): in (80-32)+3+20=71, out 15 => 56.
        self.assertEqual(result["remaining_balance"], 56.00)
        self.assertEqual(result["income_in"], 71.00)
        self.assertEqual(result["income_out"], 15.00)
        self.assertEqual(result["sales_income"], 48.00)
        self.assertEqual(result["total_sell"], 80.00)
        self.assertEqual(result["total_sell_minus_gross_profit_before_partner_allocation"], 48.00)
        self.assertEqual(result["customer_receipts"], 25.00)
        self.assertEqual(result["customer_refunds"], 4.00)

    def test_none_and_inventory_only_are_financially_inert(self):
        adjustments = [
            {"accounting_target": "none", "net_profit_adjustment": 900, "remaining_balance_adjustment": 800},
            {"accounting_target": "inventory_only", "net_profit_adjustment": 700, "remaining_balance_adjustment": 600},
        ]
        result = calculate_finance_totals(self.sales, self.returns, self.expenses, self.payments, adjustments)
        self.assertEqual(result["net_profit_adjustment"], 0)
        self.assertEqual(result["remaining_balance_adjustment"], 0)
        self.assertEqual(result["net_profit"], 27.00)
        self.assertEqual(result["remaining_balance"], 36.00)  # 80-32+3-10-5

    def test_each_selected_destination_is_isolated(self):
        adjustments = [
            {"accounting_target": "net_profit", "net_profit_adjustment": 7, "remaining_balance_adjustment": 999},
            {"accounting_target": "remaining_balance", "net_profit_adjustment": 999, "remaining_balance_adjustment": -4},
            {"accounting_target": "both", "net_profit_adjustment": 2, "remaining_balance_adjustment": 3},
            {"accounting_target": "split_50_50", "net_profit_adjustment": 1.25, "remaining_balance_adjustment": 1.25},
            {"accounting_target": "gross_profit_to_remaining_balance", "net_profit_adjustment": 999, "remaining_balance_adjustment": 999},
        ]
        result = calculate_finance_totals(self.sales, self.returns, self.expenses, self.payments, adjustments)
        self.assertEqual(result["net_profit_adjustment"], 10.25)
        self.assertEqual(result["remaining_balance_adjustment"], 0.25)
        self.assertEqual(result["net_profit"], 37.25)
        self.assertEqual(result["remaining_balance"], 36.25)

    def test_lost_product_transfer_moves_same_amount_from_net_profit_to_remaining_balance(self):
        adjustments = [{
            "accounting_target": "net_profit_to_remaining_balance",
            "net_profit_adjustment": -12.34,
            "remaining_balance_adjustment": 12.34,
        }]
        result = calculate_finance_totals(self.sales, self.returns, self.expenses, self.payments, adjustments)
        self.assertEqual(result["net_profit_adjustment"], -12.34)
        self.assertEqual(result["remaining_balance_adjustment"], 12.34)
        self.assertEqual(result["net_profit"], 14.66)
        self.assertEqual(result["remaining_balance"], 48.34)

    def test_soft_deleted_transfer_is_ignored_even_if_present_in_a_stale_cache(self):
        deleted_transfer = {
            "deleted": True,
            "accounting_target": "net_profit_to_remaining_balance",
            "net_profit_adjustment": -37.50,
            "remaining_balance_adjustment": 37.50,
        }
        result = calculate_finance_totals(
            self.sales, self.returns, self.expenses, self.payments, [deleted_transfer],
        )
        baseline = calculate_finance_totals(
            self.sales, self.returns, self.expenses, self.payments, [],
        )
        self.assertEqual(result["net_profit"], baseline["net_profit"])
        self.assertEqual(result["remaining_balance"], baseline["remaining_balance"])

    def test_undoing_lost_or_profit_stock_transfer_restores_finance_totals(self):
        transfer = {
            "accounting_target": "net_profit_to_remaining_balance",
            "net_profit_adjustment": -37.50,
            "remaining_balance_adjustment": 37.50,
        }
        before = calculate_finance_totals(
            self.sales, self.returns, self.expenses, self.payments, [],
        )
        while_active = calculate_finance_totals(
            self.sales, self.returns, self.expenses, self.payments,
            [{"adjustment_type": "lost_product", **transfer}],
        )
        after_undo = calculate_finance_totals(
            self.sales, self.returns, self.expenses, self.payments, [],
        )
        self.assertEqual(while_active["net_profit"], before["net_profit"] - 37.50)
        self.assertEqual(while_active["remaining_balance"], before["remaining_balance"] + 37.50)
        self.assertEqual(after_undo["net_profit"], before["net_profit"])
        self.assertEqual(after_undo["remaining_balance"], before["remaining_balance"])

    def test_customer_transfer_keeps_receivable_and_credit_signs(self):
        self.assertEqual(signed_customer_balance_transfer(8930, 2500), 2500)
        self.assertEqual(signed_customer_balance_transfer(-8930, 2500), -2500)

    def test_customer_transfer_rejects_zero_or_excess_amount(self):
        with self.assertRaises(ValueError):
            signed_customer_balance_transfer(0, 1)
        with self.assertRaises(ValueError):
            signed_customer_balance_transfer(100, 100.01)
        with self.assertRaises(ValueError):
            signed_customer_balance_transfer(100, 0)

    def test_customer_balance_transfer_conserves_total_and_moves_credit(self):
        receivables = apply_customer_balance_transfers(
            {"from": 8930, "to": 150},
            [{"from_party_id": "from", "to_party_id": "to", "balance_amount": 4000}],
        )
        self.assertEqual(receivables, {"from": 4930, "to": 4150})
        self.assertEqual(sum(receivables.values()), 9080)

        credits = apply_customer_balance_transfers(
            {"from": -8930, "to": 150},
            [{"from_party_id": "from", "to_party_id": "to", "balance_amount": -2500}],
        )
        self.assertEqual(credits, {"from": -6430, "to": -2350})
        self.assertEqual(sum(credits.values()), -8780)

    def test_profit_product_and_lost_product_none_do_not_change_gross_profit(self):
        adjustments = [
            {"adjustment_type": "profit_product", "accounting_target": "none", "loss_cost": 1500},
            {"adjustment_type": "lost_product", "accounting_target": "none", "loss_cost": 763},
        ]
        result = calculate_finance_totals(self.sales, self.returns, self.expenses, self.payments, adjustments)
        self.assertEqual(result["gross_profit"], 32.00)
        self.assertEqual(result["net_profit"], 27.00)
        self.assertEqual(result["remaining_balance"], 36.00)

class PartnerAllocationProfitTests(unittest.TestCase):
    # User example 2026-12-19: Gross Rs2,850, operating Rs400, personal
    # Rs200 => Net Rs2,250. Allocate Rs500.
    def totals(self, allocations):
        return calculate_finance_totals(
            [{"subtotal": 10000, "total": 10000, "cogs": 7150, "profit": 2850}],
            [],
            [{"bucket": "operating", "amount": 400},
             {"bucket": "personal", "amount": 200}],
            [], [],
            partner_allocations=allocations,
        )

    def test_no_allocation_baseline(self):
        result = self.totals([])
        self.assertEqual(result["gross_profit"], 2850)
        self.assertEqual(result["net_profit"], 2250)

    def test_allocate_500_from_net_cuts_net_only(self):
        result = self.totals([{"kind": "profit_allocation", "source": "net_profit", "amount": 500}])
        self.assertEqual(result["gross_profit"], 2850)
        self.assertEqual(result["net_profit"], 1750)
        self.assertEqual(result["partner_allocation_net_profit"], 500)
        # Available must not double-cut: before 2250 - allocated 500 = 1750,
        # which is exactly the headline Net Profit after allocation.
        self.assertEqual(
            result["net_profit_before_partner_allocation"] - result["partner_allocation_total"],
            result["net_profit"],
        )

    def test_allocate_500_from_gross_cuts_gross_and_net_once(self):
        result = self.totals([{"kind": "profit_allocation", "source": "gross_profit_allocation", "amount": 500}])
        self.assertEqual(result["gross_profit"], 2350)
        self.assertEqual(result["net_profit"], 1750)  # not 1250: cut once
        self.assertEqual(result["partner_allocation_gross_profit"], 500)

    def test_legacy_gross_profit_source_allocation_means_net(self):
        # Old client stored source="gross_profit" on every allocation while
        # meaning Net; history must not suddenly cut Gross.
        result = self.totals([{"kind": "profit_allocation", "source": "gross_profit", "amount": 500}])
        self.assertEqual(result["gross_profit"], 2850)
        self.assertEqual(result["net_profit"], 1750)
        self.assertEqual(partner_allocation_source(
            {"kind": "profit_allocation", "source": "gross_profit"}), "net")

    def test_other_source_cuts_neither_and_remaining_balance_unchanged(self):
        baseline = self.totals([])
        for source in ("net_profit", "gross_profit_allocation", "other"):
            result = self.totals([{"kind": "profit_allocation", "source": source, "amount": 500}])
            # Allocation is a profit share, not cash in: Remaining Balance
            # must not move (gross-source must not manufacture Rs500 cash).
            self.assertEqual(result["remaining_balance"], baseline["remaining_balance"])
        other = self.totals([{"kind": "profit_allocation", "source": "other", "amount": 500}])
        self.assertEqual(other["gross_profit"], 2850)
        self.assertEqual(other["net_profit"], 2250)
        self.assertEqual(other["partner_allocation_other"], 500)
        self.assertEqual(other["partner_allocation_total"], 0)

    def test_delete_or_edit_allocation_restores_exactly(self):
        active = self.totals([{"kind": "profit_allocation", "source": "gross_profit_allocation", "amount": 500}])
        deleted = self.totals([{"kind": "profit_allocation", "source": "gross_profit_allocation", "amount": 500, "deleted": True}])
        self.assertEqual((active["gross_profit"], active["net_profit"]), (2350, 1750))
        self.assertEqual((deleted["gross_profit"], deleted["net_profit"]), (2850, 2250))
        edited = self.totals([{"kind": "profit_allocation", "source": "net_profit", "amount": 300}])
        self.assertEqual((edited["gross_profit"], edited["net_profit"]), (2850, 1950))
        self.assertEqual(partner_allocation_totals([
            {"kind": "profit_allocation", "source": "gross_profit_allocation", "amount": 500},
            {"kind": "profit_allocation", "source": "net_profit", "amount": 300},
            {"kind": "cash_out", "source": "gross_profit", "amount": 999},
        ]), {"gross": 500, "net": 300, "other": 0})


class MoneyRoundingTests(unittest.TestCase):
    def test_half_up_matches_js_not_bankers(self):
        # Python round(2.675, 2) == 2.67; app/JS shows Rs2.68.
        self.assertEqual(money_round(2.675), 2.68)
        self.assertEqual(money_round(1.005), 1.01)
        self.assertEqual(money_round(2.665), 2.67)
        self.assertEqual(money_round(-2.675), -2.68)
        self.assertEqual(money_round(2.674), 2.67)

    def test_expense_bucket_example_and_effective_discount(self):
        # Gross profit 1000, COGS expense 200, operating 100, personal 50:
        # Net Profit 850 (COGS expense routes to Remaining Balance only).
        result = calculate_finance_totals(
            [{"subtotal": 1120, "total": 1100, "cogs": 100, "profit": 1000},
             {"subtotal": 50, "total": 0, "cogs": 0, "profit": 0}],
            [],
            [{"bucket": "cogs", "amount": 200},
             {"bucket": "operating", "amount": 100},
             {"bucket": "personal", "amount": 50}],
            [], [],
        )
        self.assertEqual(result["net_profit"], 850)
        # Effective discount 20 + 50 (Rs80 stored on Rs50 bill floors at 0).
        self.assertEqual(result["discount_total"], 70)

    def test_profit_overstatement_stale_profit_bucket_zero_cost(self):
        # Stored profit stale after discount: 800-600=200, not stored 400.
        self.assertEqual(sale_profit({"total": 800, "cogs": 600, "profit": 400}), 200)
        self.assertEqual(return_profit({"refund_total": 400, "refund_cogs": 300, "refund_profit": 250}), 100)
        self.assertEqual(sale_profit({"total": 800, "profit": 200}), 200)
        # Missing/unknown bucket = operating (as displayed), cuts Net.
        self.assertEqual(expense_bucket({}), "operating")
        self.assertEqual(expense_bucket({"bucket": "direct"}), "operating")
        result = calculate_finance_totals(
            [{"subtotal": 1000, "total": 1000, "cogs": 600, "profit": 400}],
            [], [{"amount": 100}, {"bucket": "unknown", "amount": 50}], [], [])
        self.assertEqual(result["operating_expenses"], 150)
        self.assertEqual(result["net_profit"], 250)
        self.assertEqual(result["total_expenses"], 150)
        # Zero-cost diagnostic: 3 of 10 sold at Rs0 cost, Rs300 pure profit;
        # stock 5 with layers 2@0 + 1@50 + missing 2 at purchase_price 0.
        audit = zero_cost_audit(
            [{"items": [{"quantity": 10, "unit_price": 100,
                         "cost_layers_used": [{"quantity": 7, "unit_cost": 60},
                                              {"quantity": 3, "unit_cost": 0}]}]}],
            [{"quantity": 5, "purchase_price": 0,
              "cost_layers": [{"quantity": 2, "unit_cost": 0},
                              {"quantity": 1, "unit_cost": 50}]}])
        self.assertEqual(audit, {"zero_cost_sold_quantity": 3,
                                 "zero_cost_sales_value": 300,
                                 "zero_cost_stock_quantity": 4})

    def test_screenshot_reconciliation_implied_gross(self):
        # User screenshots: Total Sell 625,269, supplier payments
        # 519,604.30, opening 178,100, adjustment +1,781.80, RB -2,118.08
        # (COGS expenses 0, refunds 0) => Gross before allocation must be
        # 625,269-519,604.30+178,100+1,781.80+2,118.08 = 287,664.58 and
        # COGS goods = 625,269-287,664.58 = 337,604.42 (46.0% margin).
        gross = 625269 - 519604.30 + 178100 + 1781.80 + 2118.08
        self.assertEqual(round(gross, 2), 287664.58)
        self.assertEqual(round(625269 - gross, 2), 337604.42)
        result = calculate_finance_totals(
            [{"subtotal": 643069, "total": 630269, "cogs": 337604.42,
              "profit": 292664.58}],
            [{"refund_total": 5000, "refund_cogs": 0, "refund_profit": 5000}],
            [], [{"kind": "pay", "party_type": "supplier", "amount": 519604.30}],
            [{"accounting_target": "remaining_balance",
              "remaining_balance_adjustment": 1781.80}],
            opening_purchase_budget=178100)
        self.assertEqual(result["revenue"], 625269)
        self.assertEqual(result["gross_profit_before_partner_allocation"], 287664.58)
        self.assertEqual(result["remaining_balance"], -2118.08)


if __name__ == "__main__":
    unittest.main()


class EditedSaleTotalsTests(unittest.TestCase):
    def test_user_example_700_plus_300_then_edit_add_100_is_1100(self):
        # Original: bill 700, previous balance 300 included => 1000.
        original = edited_sale_totals(items_total=700, discount=0, prior_balance=300,
            include_previous_balance=True, apply_customer_credit=False)
        self.assertEqual(original["total"], 700)
        self.assertEqual(original["previous_balance"], 300)
        self.assertEqual(original["combined_due"], 1000)
        # Edit: add products costing 100 => items 800, same 300 snapshot => 1100,
        # even if the later ledger prior balance has since changed (e.g. paid).
        edited = edited_sale_totals(items_total=800, discount=0, prior_balance=0,
            include_previous_balance=True, apply_customer_credit=False,
            saved_previous_balance=300, same_customer=True)
        self.assertEqual(edited["total"], 800)
        self.assertEqual(edited["previous_balance"], 300)
        self.assertEqual(edited["combined_due"], 1100)

    def test_edit_remove_products_and_no_previous_balance(self):
        removed = edited_sale_totals(items_total=600, discount=0, prior_balance=300,
            include_previous_balance=True, apply_customer_credit=False,
            saved_previous_balance=300, same_customer=True)
        self.assertEqual(removed["combined_due"], 900)
        plain = edited_sale_totals(items_total=800, discount=0, prior_balance=300,
            include_previous_balance=False, apply_customer_credit=False)
        self.assertEqual(plain["previous_balance"], 0)
        self.assertEqual(plain["combined_due"], 800)
        # Editing twice keeps the same snapshot, never double-adds it.
        twice = edited_sale_totals(items_total=900, discount=0, prior_balance=300,
            include_previous_balance=True, apply_customer_credit=False,
            saved_previous_balance=removed["previous_balance"], same_customer=True)
        self.assertEqual(twice["combined_due"], 1200)


class PurchaseEditAdditionsTests(unittest.TestCase):
    def test_adding_another_product_is_only_the_addition(self):
        old = [{"product_id": "a", "quantity": 10, "unit_cost": 5}]
        new = old + [{"product_id": "b", "quantity": 3, "unit_cost": 7}]
        self.assertEqual(purchase_edit_additions(old, new),
                         [{"product_id": "b", "quantity": 3, "unit_cost": 7}])

    def test_increasing_a_line_is_only_the_increase(self):
        old = [{"product_id": "a", "quantity": 10, "unit_cost": 5}]
        new = [{"product_id": "a", "quantity": 14, "unit_cost": 5}]
        additions = purchase_edit_additions(old, new)
        self.assertEqual(additions[0]["quantity"], 4)

    def test_reducing_or_changing_original_line_is_rejected(self):
        old = [{"product_id": "a", "quantity": 10, "unit_cost": 5}]
        with self.assertRaises(ValueError):
            purchase_edit_additions(old, [{"product_id": "a", "quantity": 8, "unit_cost": 5}])
        with self.assertRaises(ValueError):
            purchase_edit_additions(old, [{"product_id": "a", "quantity": 10, "unit_cost": 6}])


class MoneyAuditRound2Tests(unittest.TestCase):
    def test_discount_stored_capped_at_subtotal(self):
        # Bill Rs1,000, discount typed Rs1,500: total was already floored at 0
        # but stored discount 1,500 broke later return/refund math.
        self.assertEqual(capped_discount(1000, 1500), 1000)
        self.assertEqual(capped_discount(1000, 100), 100)
        self.assertEqual(capped_discount(1000, -5), 0)

    def test_return_refund_is_net_of_bill_discount(self):
        # Rs1,000 bill, Rs100 discount, customer paid 900. Full return must
        # refund 900, not 1,000. Half return refunds 450; second half 450.
        self.assertEqual(discounted_return_refund(
            gross_refund=1000, subtotal=1000, total=900), 900)
        self.assertEqual(discounted_return_refund(
            gross_refund=500, subtotal=1000, total=900), 450)
        self.assertEqual(discounted_return_refund(
            gross_refund=500, subtotal=1000, total=900,
            prior_refund_total=450, completes_bill=True), 450)
        # Never refund more than the bill total still unrefunded, even if an
        # older return already refunded gross (500 of a 900-net bill).
        self.assertEqual(discounted_return_refund(
            gross_refund=500, subtotal=1000, total=900,
            prior_refund_total=500, completes_bill=True), 400)
        # Completing return trues up rounding so all refunds sum to total.
        self.assertEqual(discounted_return_refund(
            gross_refund=33.33, subtotal=99.99, total=89.99,
            prior_refund_total=59.98, completes_bill=True), 30.01)

    def test_duplicate_lines_at_different_prices_allocate_by_price_lot(self):
        # Sale lines 5 @ Rs100 + 5 @ Rs200; 4 already returned, return 3 more
        # = 1 @ 100 + 2 @ 200 = 500 (first-price-only gave 300, last 600).
        lines = [{"product_id": "a", "quantity": 5, "unit_price": 100},
                 {"product_id": "a", "quantity": 5, "unit_price": 200}]
        segments = price_lot_segments(lines, already_returned_qty=4, return_qty=3)
        self.assertEqual([(s["quantity"], s["unit_price"]) for s in segments],
                         [(1, 100), (2, 200)])
        self.assertEqual(sum(s["gross_line_total"] for s in segments), 500)
        # Purchase lines 5 @ Rs80 + 5 @ Rs120; first lot fully returned,
        # returning 2 more must credit 2 x 120 = 240, not 2 x 80 = 160.
        po = [{"product_id": "a", "quantity": 5, "unit_cost": 80},
              {"product_id": "a", "quantity": 5, "unit_cost": 120}]
        segments = price_lot_segments(po, already_returned_qty=5, return_qty=2,
                                      price_key="unit_cost")
        self.assertEqual(sum(s["gross_line_total"] for s in segments), 240)
        with self.assertRaises(ValueError):
            price_lot_segments(lines, already_returned_qty=9, return_qty=2)

    def test_deleted_rows_never_count_in_remaining_balance(self):
        # Remaining Balance audit: a deleted Rs1,000 sale (profit 400),
        # deleted Rs100 operating expense and deleted Rs50 supplier payment
        # in a stale cache must not move the balance. Live: revenue 2000,
        # gross 1000, supplier payments 300, operating 100 (cut from Gross
        # Profit only, not here), COGS 200, refunds 20, budgets 30+10,
        # adjustment -5 => in (2000-1000)+20+30=1050, out 505 => Rs545.
        result = calculate_finance_totals(
            sales=[{"subtotal": 2000, "total": 2000, "cogs": 1000, "profit": 1000},
                   {"subtotal": 1000, "total": 1000, "cogs": 600, "profit": 400,
                    "deleted": True}],
            returns=[{"refund_total": 999, "refund_cogs": 1, "refund_profit": 1,
                      "deleted": True}],
            expenses=[{"bucket": "operating", "amount": 100},
                      {"bucket": "cogs", "amount": 200},
                      {"bucket": "operating", "amount": 100, "deleted": True}],
            payments=[{"kind": "pay", "amount": 300},
                      {"kind": "supplier_refund", "amount": 20},
                      {"kind": "pay", "amount": 50, "deleted": True}],
            stock_adjustments=[{
                "adjustment_type": "adjustment",
                "accounting_target": "remaining_balance",
                "remaining_balance_adjustment": -5,
            }],
            opening_purchase_budget=30,
            monthly_expenses_budget=10,
        )
        self.assertEqual(result["revenue"], 2000)
        # Monthly Rs10 ignored (removed 2026-12-19).
        self.assertEqual(result["remaining_balance"], 545)
        self.assertEqual(result["income_in"], 1050)
        self.assertEqual(result["income_out"], 505)
        # Net Profit still cuts operating: 1000 - 100 - 0 personal = 900.
        self.assertEqual(result["net_profit"], 900)

    def test_generic_adjustment_explicitly_routed_counts(self):
        # A generic-type adjustment explicitly routed to Remaining Balance
        # counts (offline always did; online report used to drop it).
        result = calculate_finance_totals(
            sales=[], returns=[], expenses=[], payments=[],
            stock_adjustments=[{
                "adjustment_type": "adjustment",
                "accounting_target": "remaining_balance",
                "remaining_balance_adjustment": 500,
            }],
        )
        self.assertEqual(result["remaining_balance"], 500)

    def test_net_refund_allocation_sums_exactly(self):
        self.assertEqual(allocate_net_refund([500, 500], 900), [450, 450])
        parts = allocate_net_refund([33.33, 33.33, 33.33], 90)
        self.assertEqual(round(sum(parts), 2), 90)


class SupplierPaymentRemainingBalanceTests(unittest.TestCase):
    def test_all_supplier_payments_cut_once(self):
        # Total Sell 10000 - Gross before allocation 2000 = 8000 in.
        result = calculate_finance_totals(
            sales=[{"subtotal": 10000, "total": 10000, "cogs": 8000, "profit": 2000}],
            returns=[], expenses=[],
            payments=[
                {"kind": "pay", "party_type": "supplier", "amount": 100, "client_id": "a"},
                {"kind": "pay", "party_type": "supplier", "amount": 100, "client_id": "a"},
                {"kind": "supplier_payment", "party_type": "supplier", "amount": 50},
                {"kind": "pay", "amount": 25},
                {"kind": "pay", "party_type": "customer", "amount": 999},
                {"kind": "receive", "party_type": "customer", "amount": 999},
                {"kind": "supplier_refund", "party_type": "supplier", "amount": 40},
                {"kind": "pay", "party_type": "supplier", "amount": 999, "deleted": True},
            ],
            stock_adjustments=[],
        )
        self.assertEqual(result["supplier_payments"], 175)
        self.assertEqual(result["supplier_refunds"], 40)
        self.assertEqual(result["remaining_balance"], 8000 - 175 + 40)


class RemainingBalanceDeepAuditTests(unittest.TestCase):
    def test_total_sell_minus_gross_before_allocation_receipt_not_double_counted(self):
        # Credit sale Total Sell Rs10,000, Gross before allocation
        # Rs3,000, customer pays later Rs10,000 receipt: RB in is
        # 10,000-3,000=7,000, receipt is collection info only.
        result = calculate_finance_totals(
            sales=[{"subtotal": 10000, "total": 10000, "cogs": 7000, "profit": 3000}],
            returns=[], expenses=[],
            payments=[{"kind": "receive", "party_type": "customer", "amount": 10000}],
            stock_adjustments=[], opening_purchase_budget=178100,
        )
        self.assertEqual(result["sales_income"], 7000)
        self.assertEqual(result["total_sell"], 10000)
        self.assertEqual(result["income_in"], 185100)
        self.assertEqual(result["income_out"], 0)
        self.assertEqual(result["remaining_balance"], 185100)
        self.assertEqual(result["customer_receipts"], 10000)

    def test_duplicate_client_id_rows_count_once_and_corrupt_amount_zero(self):
        result = calculate_finance_totals(
            sales=[{"subtotal": 1000, "total": 1000, "cogs": 600, "client_id": "s1"},
                   {"subtotal": 1000, "total": 1000, "cogs": 600, "client_id": "s1"},
                   {"subtotal": "abc", "total": "abc", "cogs": 0}],
            returns=[], expenses=[{"bucket": "cogs", "amount": "abc"}],
            payments=[{"kind": "supplier_payment", "party_type": "supplier", "amount": 100, "client_id": "p1"},
                      {"kind": "supplier_payment", "party_type": "supplier", "amount": 100, "client_id": "p1"}],
            stock_adjustments=[],
        )
        # Missing profit falls back total-cogs=400 Gross; RB in 1000-400=600, out 100.
        self.assertEqual(result["gross_profit"], 400)
        self.assertEqual(result["remaining_balance"], 500)


class OpeningBudgetPermanentTests(unittest.TestCase):
    """User 2026-12-20: opening counts once, permanent; delete/add
    transaction changes amount exactly once."""

    def test_once_permanent_delete_add_edit_duplicate_legacy(self):
        from datetime import date
        from finance_math import opening_budget_movement
        opening = [{"id": "o1", "client_id": "legacy-opening-budget",
                    "amount": 178100, "date": "2026-11-15"}]
        m = opening_budget_movement(opening, 178100, date(2026, 11, 1), date(2026, 12, 1))
        self.assertEqual((m["in_period"], m["carry_before"], m["total"]), (178100, 0, 178100))
        m = opening_budget_movement(opening, 178100, date(2026, 12, 1), date(2027, 1, 1))
        self.assertEqual((m["in_period"], m["carry_before"]), (0, 178100))
        m = opening_budget_movement(opening, 178100, date(2026, 10, 1), date(2026, 11, 1))
        self.assertEqual(m["total"], 0)
        deleted = [{**opening[0], "deleted": True}]
        for start, end in [(date(2026, 11, 1), date(2026, 12, 1)),
                           (date(2026, 12, 1), date(2027, 1, 1)), (None, None)]:
            m = opening_budget_movement(deleted, 178100, start, end)
            self.assertEqual((m["total"], m["total_active"]), (0, 0))
        m = opening_budget_movement(deleted + opening, 178100)
        self.assertEqual(m["total"], 0)
        m = opening_budget_movement(opening + [{**opening[0], "id": "copy"}])
        self.assertEqual(m["total"], 178100)
        added = opening + [{"id": "o2", "client_id": "add-1", "amount": 10000, "date": "2026-12-10"}]
        m = opening_budget_movement(added, 178100, date(2026, 12, 1), date(2027, 1, 1))
        self.assertEqual((m["carry_before"], m["in_period"], m["total"]), (178100, 10000, 188100))
        m = opening_budget_movement(added, 178100, date(2027, 1, 1), date(2027, 2, 1))
        self.assertEqual((m["in_period"], m["carry_before"]), (0, 188100))
        edited = [opening[0], {"id": "o2", "client_id": "add-1", "amount": 12500, "date": "2026-12-10"}]
        m = opening_budget_movement(edited, 0, date(2027, 1, 1), date(2027, 2, 1))
        self.assertEqual(m["carry_before"], 190600)
        m = opening_budget_movement([], 178100, date(2026, 12, 1), date(2027, 1, 1))
        self.assertEqual((m["carry_before"], m["in_period"]), (178100, 0))
        m = opening_budget_movement([], 178100)
        self.assertEqual((m["in_period"], m["total"]), (178100, 178100))


class RemainingBalancePeriodPaymentTests(unittest.TestCase):
    """User 2026-12-20: same amount every date/month/all-time and
    supplier payment not cutting. Period closing = carry + In - Out."""

    def test_dec_closing_and_supplier_payment_100_cut(self):
        # Dec: Total Sell 10,000 - Gross 3,000 - pay 4,000 - COGS 300.
        dec = calculate_finance_totals(
            sales=[{"subtotal": 10000, "total": 10000, "cogs": 7000, "profit": 3000}],
            returns=[], expenses=[{"bucket": "cogs", "amount": 300}],
            payments=[{"kind": "pay", "party_type": "supplier", "amount": 4000}],
            stock_adjustments=[],
        )
        self.assertEqual((dec["income_in"], dec["income_out"]), (7000, 4300))
        self.assertEqual(178100 + dec["remaining_balance"], 180800)  # Dec/all-time closing
        # Pay supplier Rs100 more today: Dec, month and all-time drop 100.
        after = calculate_finance_totals(
            sales=[{"subtotal": 10000, "total": 10000, "cogs": 7000, "profit": 3000}],
            returns=[], expenses=[{"bucket": "cogs", "amount": 300}],
            payments=[{"kind": "pay", "party_type": "supplier", "amount": 4100}],
            stock_adjustments=[],
        )
        self.assertEqual(178100 + after["remaining_balance"], 180700)
        # Jan no movement: period net 0, closing carried 180,800.
        jan = calculate_finance_totals(sales=[], returns=[], expenses=[],
                                       payments=[], stock_adjustments=[])
        self.assertEqual((jan["income_in"], jan["income_out"], jan["remaining_balance"]), (0, 0, 0))
        self.assertEqual(180800 + jan["remaining_balance"], 180800)


class RemainingBalanceTotalSellMinusGrossTests(unittest.TestCase):
    """User 2026-12-20 01:55: RB show total sell - gross profit before
    partner allocation, then other formula as before, not direct revenue."""

    def test_exact_example_and_allocation_does_not_move_rb(self):
        base = dict(
            sales=[{"subtotal": 10000, "total": 10000, "cogs": 7000, "profit": 3000}],
            returns=[], expenses=[{"bucket": "cogs", "amount": 300}],
            payments=[{"kind": "pay", "party_type": "supplier", "amount": 4000}],
            stock_adjustments=[], opening_purchase_budget=178100,
        )
        result = calculate_finance_totals(**base)
        # 178100 + 10000 - 3000 - 4000 - 300 = 180800, not 183800.
        self.assertEqual(result["remaining_balance"], 180800)
        for source in ("gross_profit_allocation", "net_profit", "other"):
            allocated = calculate_finance_totals(
                **base,
                partner_allocations=[{"kind": "profit_allocation",
                                      "source": source, "amount": 500}],
            )
            self.assertEqual(allocated["remaining_balance"], 180800, source)
            self.assertEqual(
                allocated["gross_profit_before_partner_allocation"], 3000)
        # Screenshot all-time: old direct-revenue RB 285546.5 drops by
        # Gross before allocation (example gross 200000 here).
        shot = calculate_finance_totals(
            sales=[{"subtotal": 625269, "total": 625269, "cogs": 425269,
                    "profit": 200000}],
            returns=[], expenses=[],
            payments=[{"kind": "pay", "party_type": "supplier",
                       "amount": 519604.3}],
            stock_adjustments=[{"accounting_target": "remaining_balance",
                                "remaining_balance_adjustment": 1781.8}],
            opening_purchase_budget=178100,
        )
        self.assertEqual(shot["remaining_balance"], 285546.5 - 200000)


class AuditDedupeTest(unittest.TestCase):
    def test_duplicate_partner_allocation_cuts_once(self):
        row = {"kind": "profit_allocation", "source": "net_profit",
               "amount": 500, "client_id": "alloc-1"}
        result = calculate_finance_totals(
            sales=[{"subtotal": 10000, "total": 10000, "cogs": 7000, "profit": 3000}],
            returns=[], expenses=[], payments=[], stock_adjustments=[],
            partner_allocations=[row, dict(row)],
        )
        self.assertEqual(result["partner_allocation_net_profit"], 500)

    def test_rb_income_in_out_gross_adjustments(self):
        result = calculate_finance_totals(
            sales=[], returns=[], expenses=[], payments=[],
            stock_adjustments=[
                {"accounting_target": "remaining_balance",
                 "remaining_balance_adjustment": 100},
                {"accounting_target": "remaining_balance",
                 "remaining_balance_adjustment": -30},
            ],
        )
        self.assertEqual(result["income_in"], 100)
        self.assertEqual(result["income_out"], 30)
        self.assertEqual(result["remaining_balance"], 70)


    def test_profit_discount_deep_audit(self):
        # Gross 643,069, discount 12,800, returns 5,000 => revenue 625,269;
        # gross-revenue 17,800 is discount+returns, discount_total 12,800.
        result = calculate_finance_totals(
            [{"subtotal": 643069, "discount": 12800, "total": 630269,
              "cogs": 400000, "profit": 230269}],
            [{"refund_total": 5000, "refund_cogs": 3000, "refund_profit": 2000}],
            [], [], [])
        self.assertEqual(result["gross_revenue"], 643069)
        self.assertEqual(result["discount_total"], 12800)
        self.assertEqual(result["revenue"], 625269)
        self.assertEqual(result["gross_profit_before_partner_allocation"], 228269)
        # Legacy sale without subtotal: gross = total + discount.
        legacy = calculate_finance_totals(
            [{"discount": 100, "total": 900, "cogs": 600}], [], [], [], [])
        self.assertEqual(legacy["gross_revenue"], 1000)
        self.assertEqual(legacy["discount_total"], 100)
        self.assertEqual(legacy["gross_profit_before_partner_allocation"], 300)
        # Discount above subtotal: effective discount capped by total floor.
        capped = calculate_finance_totals(
            [{"subtotal": 50, "discount": 80, "total": 0, "cogs": 30, "profit": -30}],
            [], [], [], [])
        self.assertEqual(capped["discount_total"], 50)


class LegacyItemCostFallbackTests(unittest.TestCase):
    def test_item_cost_snapshots_reconcile_missing_header_cogs_and_ignore_expenses_for_gross(self):
        sale = {
            "subtotal": 120, "total": 100, "profit": 999,
            "items": [{"quantity": 2, "line_cogs": 60, "purchase_price": 30}],
        }
        returned = {
            "refund_total": 20, "refund_profit": 999,
            "items": [{"quantity": 1, "purchase_price": 30}],
        }
        totals = calculate_finance_totals(
            sales=[sale], returns=[returned],
            expenses=[{"bucket": "operating", "amount": 5000},
                      {"bucket": "cogs", "amount": 700}],
            payments=[], stock_adjustments=[],
        )
        # Gross = (100 - 60) - (20 - 30) = 50. Expenses do not
        # reduce gross profit, and stale stored legacy profit is ignored
        # when item-level historical costs are available.
        self.assertEqual(totals["gross_profit_before_partner_allocation"], 50)
        self.assertEqual(totals["cogs_goods"], 30)
        self.assertEqual(sale_profit(sale), 40)
        self.assertEqual(return_profit(returned), -10)

    def test_legacy_profit_is_used_only_when_no_cost_snapshot_exists(self):
        self.assertEqual(sale_profit({"total": 100, "profit": 35}), 35)
        self.assertEqual(return_profit({"refund_total": 40, "refund_profit": 12}), 12)


class NegativeStockProfitTests(unittest.TestCase):
    def cotton_sale(self, stock_before=0, qty=6):
        # Cotton rolta: old buy 150, sell 200. Fallback segment is
        # unverified tail; verified lot for positive stock first.
        layers=[]
        if stock_before>0:
            layers.append({"quantity":stock_before,"unit_cost":150,"purchase_id":"old"})
        if qty>stock_before:
            layers.append({"quantity":qty-stock_before,"unit_cost":150,"purchase_id":None,"cost_unverified":True})
        layers=mark_negative_pending(layers, stock_before, qty)
        sale={"id":"s1","created_at":"2026-12-23T10:00:00+05:00","total":200*qty,
              "items":[{"product_id":"cotton","quantity":qty,"line_cogs":150*qty,"cost_layers_used":layers}]}
        sale["cogs"]=150*qty; sale["profit"]=sale["total"]-sale["cogs"]
        return sale

    def test_cotton_plus300_to_minus300_and_back(self):
        sale=self.cotton_sale()
        self.assertEqual(sale["profit"],300)
        self.assertEqual(pending_exposure([sale],[],"cotton"),6)
        alloc=allocate_purchase_to_pending([sale],[],product_id="cotton",quantity=6,unit_cost=250,purchase_id="p1")
        self.assertEqual(alloc,6); self.assertEqual(sale["cogs"],1500); self.assertEqual(sale["profit"],-300)
        # Replay same purchase: no pending left, no double correction.
        self.assertEqual(allocate_purchase_to_pending([sale],[],product_id="cotton",quantity=6,unit_cost=250,purchase_id="p1"),0)
        self.assertEqual(sale["profit"],-300)
        # Purchase edit 250->260: deallocate then allocate.
        self.assertEqual(deallocate_purchase_from_sales([sale],[],purchase_id="p1"),6)
        self.assertEqual(sale["profit"],300)
        allocate_purchase_to_pending([sale],[],product_id="cotton",quantity=6,unit_cost=260,purchase_id="p1")
        self.assertEqual(sale["profit"],-360)
        # Purchase delete: back to provisional.
        deallocate_purchase_from_sales([sale],[],purchase_id="p1")
        self.assertEqual(sale["profit"],300)

    def test_partial_stock_and_partial_fill(self):
        sale=self.cotton_sale(stock_before=2)  # sell 6, 4 pending
        alloc=allocate_purchase_to_pending([sale],[],product_id="cotton",quantity=4,unit_cost=250,purchase_id="p1")
        self.assertEqual(alloc,4); self.assertEqual(sale["cogs"],1300); self.assertEqual(sale["profit"],-100)
        sale2=self.cotton_sale()
        allocate_purchase_to_pending([sale2],[],product_id="cotton",quantity=4,unit_cost=250,purchase_id="p2")
        self.assertEqual(sale2["cogs"],1300); self.assertEqual(sale2["profit"],-100)
        self.assertEqual(pending_exposure([sale2],[],"cotton"),2)
        allocate_purchase_to_pending([sale2],[],product_id="cotton",quantity=2,unit_cost=300,purchase_id="p3")
        self.assertEqual(sale2["cogs"],1600); self.assertEqual(sale2["profit"],-400)

    def test_return_before_purchase_cancels_exposure(self):
        sale=self.cotton_sale()
        ret={"id":"r1","sale_id":"s1","refund_total":400,
             "items":[{"product_id":"cotton","quantity":2,"line_cogs":300,
                       "cost_layers_used":[{"quantity":2,"unit_cost":150,"pending_negative_stock":True}]}]}
        self.assertEqual(pending_exposure([sale],[ret],"cotton"),4)
        alloc=allocate_purchase_to_pending([sale],[ret],product_id="cotton",quantity=6,unit_cost=250,purchase_id="p1")
        self.assertEqual(alloc,4)

    def test_low_stock_unverified_layers_sell_when_allow_on(self):
        # User 2026-12-24: low/0 stock not selling even with checkbox.
        # Stock 2 with missing lots + sell 6: allow-on marks every
        # unknown-cost unit pending (no 409 blocker), restock 6@250
        # reprices profit +300 -> -300. Allow-off keeps blocker.
        used=[{"quantity":2,"unit_cost":150,"purchase_id":None,"cost_unverified":True},
              {"quantity":4,"unit_cost":150,"purchase_id":None,"cost_unverified":True}]
        marked=mark_negative_pending(used,2,6,allow_negative_stock=True)
        self.assertFalse(any(s.get("cost_unverified") for s in marked))
        sale={"id":"s1","created_at":"2026-12-24T04:00:00+05:00","total":1200,"cogs":900,"profit":300,
              "items":[{"product_id":"cotton","quantity":6,"line_cogs":900,"cost_layers_used":marked}]}
        self.assertEqual(pending_exposure([sale],[],"cotton"),6)
        self.assertEqual(allocate_purchase_to_pending([sale],[],product_id="cotton",quantity=6,unit_cost=250,purchase_id="p1"),6)
        self.assertEqual(sale["profit"],-300)
        marked_off=mark_negative_pending(used[:1],2,2,allow_negative_stock=False)
        self.assertTrue(any(s.get("cost_unverified") for s in marked_off))
