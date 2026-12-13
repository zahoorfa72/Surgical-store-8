import os
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "backend")))
from finance_math import (
    apply_customer_balance_transfers,
    calculate_finance_totals,
    signed_customer_balance_transfer,
    edited_sale_totals,
    purchase_edit_additions,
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
        self.assertEqual(result["remaining_balance"], 57.00)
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
        self.assertEqual(result["remaining_balance"], 33.00)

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
        self.assertEqual(result["remaining_balance"], 33.25)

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
        self.assertEqual(result["remaining_balance"], 45.34)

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
        self.assertEqual(result["remaining_balance"], 33.00)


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
