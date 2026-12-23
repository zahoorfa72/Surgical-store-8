"""Surgical Store Manager — multi-user POS + inventory + accounting backend.

FastAPI + Supabase PostgreSQL. JWT email/password auth with roles:
  - admin   : everything, including managing users
  - partner : sell, stock, purchases, parties, expenses, reports
  - cashier : sell + reprint receipts only
"""

import os
import re
import hashlib
import hmac
import ipaddress
import logging
import secrets
import uuid
import smtplib
from email.message import EmailMessage
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from enum import Enum
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from typing import Annotated, List, Optional
from urllib.parse import urlparse

import jwt
from bson import ObjectId, Binary
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, APIRouter, Query, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response, JSONResponse
from fastapi.security import OAuth2PasswordBearer, OAuth2PasswordRequestForm
from jwt.exceptions import InvalidTokenError
from supabase_store import SupabaseDocumentDB
from pwdlib import PasswordHash
from pydantic import BaseModel, EmailStr, Field
from starlette.middleware.cors import CORSMiddleware

try:
    from .report_dates import local_business_date, range_start, range_end
except ImportError:
    from report_dates import local_business_date, range_start, range_end

try:
    from .finance_math import (
        apply_customer_balance_transfers,
        calculate_finance_totals,
        signed_customer_balance_transfer,
        edited_sale_totals,
        money_round,
        purchase_edit_additions,
        capped_discount,
        price_lot_segments,
        discounted_return_refund,
        allocate_net_refund,
        partner_allocation_source,
        partner_allocation_totals,
        is_supplier_payment,
        is_supplier_refund,
        dedupe_payments,
        dedupe_rows,
        dedupe_adjustments,
        sale_profit,
        sale_cogs,
        return_profit,
        opening_budget_movement,
        zero_cost_audit,
        mark_negative_pending,
        allocate_purchase_to_pending,
        deallocate_purchase_from_sales,
        allocated_quantity,
        is_pending_segment,
    )
except ImportError:
    from finance_math import (
        apply_customer_balance_transfers,
        calculate_finance_totals,
        signed_customer_balance_transfer,
        edited_sale_totals,
        money_round,
        purchase_edit_additions,
        capped_discount,
        price_lot_segments,
        discounted_return_refund,
        allocate_net_refund,
        partner_allocation_source,
        partner_allocation_totals,
        is_supplier_payment,
        is_supplier_refund,
        dedupe_payments,
        dedupe_rows,
        dedupe_adjustments,
        sale_profit,
        sale_cogs,
        return_profit,
        opening_budget_movement,
        zero_cost_audit,
        mark_negative_pending,
        allocate_purchase_to_pending,
        deallocate_purchase_from_sales,
        allocated_quantity,
        is_pending_segment,
    )

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / ".env")

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("surgical-store")

SUPABASE_DB_URL = os.environ.get("SUPABASE_DB_URL") or os.environ.get("DATABASE_URL")
if not SUPABASE_DB_URL:
    raise RuntimeError("SUPABASE_DB_URL (or DATABASE_URL) is required for the Supabase PostgreSQL backend")
JWT_SECRET = os.environ["JWT_SECRET"]
JWT_ALGORITHM = "HS256"
JWT_MINUTES = int(os.environ.get("JWT_EXPIRE_MINUTES", "43200"))  # 30 days
ADMIN_EMAIL = os.environ.get("ADMIN_EMAIL", "admin@store.com").lower()
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "Admin786")
PARTNER_EMAIL = os.environ.get("PARTNER_EMAIL", "partner@store.com").lower()
PARTNER_PASSWORD = os.environ.get("PARTNER_PASSWORD", "partner123")
CASHIER_EMAIL = os.environ.get("CASHIER_EMAIL", "cashier@store.com").lower()
CASHIER_PASSWORD = os.environ.get("CASHIER_PASSWORD", "cashier123")

# Name shown in password-reset emails.
EMAIL_FROM_NAME = os.environ.get("EMAIL_FROM_NAME", "Surgical Store")

# Password-reset config
RESET_PEPPER = os.environ.get("RESET_TOKEN_PEPPER", JWT_SECRET)
RESET_TTL_MINUTES = 15

# Optional self-hosted SMTP for password-reset emails. The core store does not
# depend on any external provider; leave SMTP_* unset if password-reset email is
# not needed on the server.
SMTP_HOST = os.environ.get("SMTP_HOST", "").strip()
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587"))
SMTP_USER = os.environ.get("SMTP_USER", "").strip()
SMTP_PASSWORD = os.environ.get("SMTP_PASSWORD", "")
SMTP_FROM = os.environ.get("SMTP_FROM", SMTP_USER).strip()

password_hash = PasswordHash.recommended()
DUMMY_HASH = password_hash.hash("dummy-not-used")
oauth2 = OAuth2PasswordBearer(tokenUrl="/api/auth/login")

db = SupabaseDocumentDB(SUPABASE_DB_URL)



# ---------------------------------------------------------------------------
# Email helpers — used for password reset codes
# ---------------------------------------------------------------------------
_SHORTENERS = ("bit.ly", "tinyurl.com", "t.co", "is.gd", "cutt.ly", "goo.gl", "rebrand.ly")
_CRED_ASK = ("reply with your password", "reply with the code", "send your password", "cvv",
             "send us your password", "enter your password below", "confirm your card number",
             "your full card number", "seed phrase", "recovery phrase", "verify your card",
             "social security number", "confirm your bank details")
_HOSTISH = re.compile(r"\b(?:https?://)?((?:[a-z0-9-]+\.)+[a-z]{2,})", re.I)


def _host_ok(host: str) -> bool:
    if not host or "xn--" in host:
        return False
    try:
        ipaddress.ip_address(host)
        return False
    except ValueError:
        pass
    return not any(host == s or host.endswith("." + s) for s in _SHORTENERS)


def _same_site(shown: str, real: str) -> bool:
    return shown == real or real.endswith("." + shown) or shown.endswith("." + real)


class _EmailScan(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags, self.urls, self.anchors = set(), [], []
        self._href, self._text = None, []

    def handle_starttag(self, tag, attrs):
        self.tags.add(tag.lower())
        self.urls += [v for k, v in attrs if k.lower() in ("href", "src") and v]
        if tag.lower() == "a":
            self._href = dict((k.lower(), v) for k, v in attrs).get("href")
            self._text = []

    def handle_data(self, data):
        if self._href is not None:
            self._text.append(data)

    def handle_endtag(self, tag):
        if tag.lower() == "a" and self._href is not None:
            self.anchors.append((self._href, "".join(self._text)))
            self._href, self._text = None, []


def _assert_safe_email(subject: str, html: str) -> None:
    scan = _EmailScan()
    scan.feed(html)
    if scan.tags & {"form", "input", "textarea", "select"}:
        raise ValueError("No forms or input fields in email (G2)")
    body = f"{subject}\n{html}".lower()
    for p in _CRED_ASK:
        if p in body:
            raise ValueError(f"Email asks the recipient for credentials: {p!r} (G2)")
    for url in scan.urls:
        low = url.strip().lower()
        if low.startswith(("mailto:", "tel:", "cid:", "#")):
            continue
        if not low.startswith("https://"):
            raise ValueError(f"Email links/assets must be absolute https: {url!r} (G3)")
        host = urlparse(low).hostname or ""
        if not _host_ok(host) or urlparse(low).username is not None:
            raise ValueError(f"Shortened, numeric-host or credential-bearing URL: {url!r} (G3)")
    for href, text in scan.anchors:
        real = urlparse(href.strip().lower()).hostname or ""
        if not real:
            continue
        for m in _HOSTISH.finditer(text):
            if not _same_site(m.group(1).lower(), real):
                raise ValueError(f"Anchor text {m.group(1)!r} != real link host {real!r} (G3)")


async def send_email(*, to: str, subject: str, html: str) -> Optional[str]:
    _assert_safe_email(subject, html)
    if not SMTP_HOST or not SMTP_FROM:
        logger.warning("SMTP is not configured; skipping password-reset email")
        return None

    def _send() -> None:
        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = SMTP_FROM
        msg["To"] = to
        msg.set_content("Your email client does not support HTML email. Please use the reset code shown in the message.")
        msg.add_alternative(html, subtype="html")
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=30) as smtp:
            smtp.ehlo()
            smtp.starttls()
            smtp.ehlo()
            if SMTP_USER:
                smtp.login(SMTP_USER, SMTP_PASSWORD)
            smtp.send_message(msg)

    await run_in_threadpool(_send)
    return None

def _reset_code_hash(code: str) -> str:
    return hmac.new(RESET_PEPPER.encode(), code.encode(), hashlib.sha256).hexdigest()


# ---------------------------------------------------------------------------
# Roles & enums
# ---------------------------------------------------------------------------
class Role(str, Enum):
    admin = "admin"
    partner = "partner"
    cashier = "cashier"


class PartyType(str, Enum):
    supplier = "supplier"
    customer = "customer"


class ExpenseBucket(str, Enum):
    cogs = "cogs"            # direct cost expense -> Remaining Balance only
    operating = "operating"  # operating expense -> Net Profit only
    personal = "personal"    # personal expense -> Net Profit only


class PaymentKind(str, Enum):
    pay = "pay"          # money paid to a supplier (settles what we owe)
    receive = "receive"  # money received from a customer (settles what they owe)
    supplier_refund = "supplier_refund"  # cash a supplier gave back to us
    customer_refund = "customer_refund"  # cash we handed back to a customer


def oid(v) -> str:
    return str(v)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# The store's local timezone. Pakistan has no DST, so a fixed UTC+5 offset is
# exact. Used where a client timezone was not supplied (budget month, dated
# budget adjustments) instead of silently using the UTC calendar.
STORE_TZ = timezone(timedelta(hours=5), "Asia/Karachi")


def _store_today() -> str:
    return datetime.now(STORE_TZ).date().isoformat()


def _adjustment_date_str(row: dict) -> str:
    """Business date of a stock adjustment as YYYY-MM-DD (store-local)."""
    found = local_business_date(row.get("date"), row.get("created_at"), -300)
    return found.isoformat() if found else _store_today()


def normalize_transaction_date(value: Optional[str], fallback: Optional[str] = None) -> str:
    """Return a validated YYYY-MM-DD business date without changing the record timestamp.

    A timestamp fallback is converted to the store-local (Karachi) day:
    slicing the UTC timestamp filed 00:00-04:59 Karachi entries a day
    early, moving their Remaining Balance effect to the wrong period.
    """
    raw_value = str(value or "").strip()
    if raw_value:
        try:
            return datetime.strptime(raw_value[:10], "%Y-%m-%d").date().isoformat()
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="Invalid transaction date. Use YYYY-MM-DD.")
    raw_fallback = str(fallback or "").strip()
    if raw_fallback:
        try:
            if len(raw_fallback) <= 10:
                return datetime.strptime(raw_fallback[:10], "%Y-%m-%d").date().isoformat()
            return datetime.fromisoformat(raw_fallback.replace("Z", "+00:00")).astimezone(STORE_TZ).date().isoformat()
        except (TypeError, ValueError):
            pass
    return _store_today()


def _transaction_date_matches(row: dict, start: Optional[datetime], end: Optional[datetime], tz_offset_minutes: int = 0) -> bool:
    """Filter by business date, falling back to created_at for older records."""
    raw_date = row.get("transaction_date")
    if raw_date:
        try:
            business_day = datetime.strptime(str(raw_date)[:10], "%Y-%m-%d").date()
        except (TypeError, ValueError):
            business_day = None
        if business_day is not None:
            local_start = (start - timedelta(minutes=tz_offset_minutes)).date() if start else None
            local_end = (end - timedelta(minutes=tz_offset_minutes)).date() if end else None
            return (local_start is None or business_day >= local_start) and (local_end is None or business_day < local_end)
    raw_created = row.get("created_at")
    if not raw_created:
        return start is None and end is None
    try:
        created = raw_created if isinstance(raw_created, datetime) else datetime.fromisoformat(str(raw_created).replace("Z", "+00:00"))
        created = created.replace(tzinfo=timezone.utc) if created.tzinfo is None else created.astimezone(timezone.utc)
    except (TypeError, ValueError):
        return False
    return (start is None or created >= start) and (end is None or created < end)


def transaction_date_query(start: Optional[datetime], end: Optional[datetime], tz_offset_minutes: int = 0) -> dict:
    """Build a database-side date filter that also includes legacy rows without transaction_date."""
    if start is None and end is None:
        return {}
    local_start = (start - timedelta(minutes=tz_offset_minutes)).date().isoformat() if start else None
    local_end = (end - timedelta(minutes=tz_offset_minutes)).date().isoformat() if end else None
    business_range: dict = {}
    recorded_range: dict = {}
    if local_start:
        business_range["$gte"] = local_start
    if local_end:
        business_range["$lt"] = local_end
    if start:
        recorded_range["$gte"] = start.isoformat()
    if end:
        recorded_range["$lt"] = end.isoformat()
    return {
        "$or": [
            {"transaction_date": business_range},
            {"transaction_date": {"$exists": False}, "created_at": recorded_range},
            # Legacy rows can carry ""/null instead of no field; they were
            # excluded from every period online but counted offline.
            {"transaction_date": {"$in": [None, ""]}, "created_at": recorded_range},
        ]
    }


def _local_period_bounds(start, end, tz_offset_minutes: int = 0):
    local_start = (start - timedelta(minutes=tz_offset_minutes)).date() if start else None
    local_end = (end - timedelta(minutes=tz_offset_minutes)).date() if end else None
    return local_start, local_end


def _row_business_day(row: dict, tz_offset_minutes: int = 0, *keys: str):
    """Valid business date wins; invalid/empty falls back to created_at."""
    for key in keys:
        if key == "created_at":
            continue
        if row.get(key):
            return local_business_date(row.get(key), row.get("created_at"), tz_offset_minutes)
    return local_business_date(None, row.get("created_at"), tz_offset_minutes)


def _row_in_period(row: dict, start, end, tz_offset_minutes: int = 0, *keys: str) -> bool:
    if start is None and end is None:
        return True
    day = _row_business_day(row, tz_offset_minutes, *keys)
    if day is None:
        return False
    local_start, local_end = _local_period_bounds(start, end, tz_offset_minutes)
    return (local_start is None or day >= local_start) and (local_end is None or day < local_end)


def _validate_report_range(range_: str) -> None:
    if range_ in ("today", "day", "week", "month", "year", "all"):
        return
    if range_.startswith(("month:", "year:", "date:", "date-range:")):
        return
    raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD or YYYY-MM.")


# ----- Auth models -----
class UserCreate(BaseModel):
    email: EmailStr
    name: str
    password: str = Field(min_length=4)
    role: Role


class UserUpdate(BaseModel):
    email: Optional[EmailStr] = None
    name: Optional[str] = None
    role: Optional[Role] = None
    password: Optional[str] = Field(default=None, min_length=4)
    disabled: Optional[bool] = None


class UserOut(BaseModel):
    id: str
    email: EmailStr
    name: str
    role: Role
    disabled: bool = False
    pending: bool = False
    created_at: Optional[str] = None


class Token(BaseModel):
    access_token: str
    token_type: str
    user: UserOut


class SignupIn(BaseModel):
    email: EmailStr
    name: str
    password: str = Field(min_length=4)


class ForgotIn(BaseModel):
    email: EmailStr


class ResetIn(BaseModel):
    email: EmailStr
    code: str = Field(min_length=4, max_length=10)
    new_password: str = Field(min_length=4)


class SettingsIn(BaseModel):
    store_name: Optional[str] = Field(default=None, min_length=1, max_length=60)
    search_to_add_enabled: Optional[bool] = None
    product_categories: Optional[List[str]] = None


# ----- Product models -----
class ProductIn(BaseModel):
    name: str
    barcode: str = ""
    category: str = ""
    purchase_price: float = 0
    sale_price: float = 0
    low_stock_threshold: float = 5
    expiry_date: Optional[str] = None
    # Trash restore re-posts the deleted record including its original id,
    # quantity and FIFO lots. Only honoured when the id matches a
    # soft-deleted product (see create_product); a normal create still
    # starts at quantity 0.
    id: Optional[str] = None
    quantity: Optional[float] = None
    cost_layers: Optional[List[dict]] = None


class ProductOut(ProductIn):
    id: str
    cost_layers: List[dict] = Field(default_factory=list)
    quantity: float = 0
    created_at: str
    updated_at: str


# ----- Party models -----
class PartyIn(BaseModel):
    name: str
    type: PartyType
    phone: str = ""
    address: str = ""


class PartyOut(PartyIn):
    id: str
    created_at: str
    balance: float = 0.0  # supplier: amount we owe; customer: amount they owe us


# ----- Payment / ledger models -----
class PaymentIn(BaseModel):
    party_id: str
    kind: PaymentKind
    amount: float = Field(ge=0)
    adjustment: float = 0.0  # signed non-cash adjustment: positive reduces balance; negative increases it
    note: str = ""
    sale_id: Optional[str] = None
    purchase_id: Optional[str] = None
    transaction_date: Optional[str] = None  # business date; backdated/offline payments cut RB in this period
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: replay must not pay twice


class CustomerBalanceTransferIn(BaseModel):
    from_party_id: str
    to_party_id: str
    amount: float = Field(gt=0, allow_inf_nan=False)
    note: str = Field(default="", max_length=500)
    client_id: Optional[str] = Field(default=None, max_length=160)


# ----- Budget model -----
class BudgetIn(BaseModel):
    monthly_amount: float = 0.0
    opening_amount: Optional[float] = None


class OpeningBudgetTransactionIn(BaseModel):
    amount: float = Field(gt=0)
    date: str = Field(min_length=10, max_length=10)
    note: str = Field(default="", max_length=500)
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: replay must not add budget twice


# ----- Sale models -----
class SaleItemIn(BaseModel):
    product_id: str
    quantity: float
    unit_price: float  # editable sale price at cart time


class SaleIn(BaseModel):
    items: List[SaleItemIn]
    transaction_date: Optional[str] = None
    customer_id: Optional[str] = None
    discount: float = 0
    note: str = ""
    credit: bool = False  # if true (with a customer), adds to customer's owed balance
    allow_negative_stock: bool = False  # explicit override: permit selling below zero stock
    apply_customer_credit: bool = True  # legacy clients keep existing behavior; UI asks admin first
    include_previous_balance: bool = False  # snapshot an existing positive customer balance onto the receipt
    previous_balance: float = 0.0  # saved snapshot sent back on edit so it is kept exactly once
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: retry/replay must not deduct stock twice


# ----- Purchase models -----
class PurchaseItemIn(BaseModel):
    product_id: str
    quantity: float
    unit_cost: float  # editable purchase price
    batch_number: str = ""
    expiry_date: Optional[str] = None
    non_expiring: bool = False


class PurchaseIn(BaseModel):
    items: List[PurchaseItemIn]
    transaction_date: Optional[str] = None
    supplier_id: Optional[str] = None
    note: str = ""
    expiry_required_categories: List[str] = Field(default_factory=list)
    paid_amount: float = Field(default=0.0, ge=0)  # cash paid to supplier now; creates one linked pay payment cutting RB
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: retry/replay must not add stock twice


class InventoryAdjustmentIn(BaseModel):
    product_id: str
    delta: float
    reason: str = ""
    adjustment_type: str = "adjustment"
    date: Optional[str] = None
    loss_cost: float = 0
    client_id: Optional[str] = None
    net_profit_adjustment: float = 0
    remaining_balance_adjustment: float = 0
    accounting_target: str = "none"


class StockTransferIn(BaseModel):
    from_product_id: str
    to_product_id: str
    quantity: float = Field(gt=0)
    reason: str = ""
    client_id: Optional[str] = Field(default=None, max_length=160)



async def _ensure_cost_layers(product: dict) -> list:
    """Reconcile historical cost lots to the authoritative stock quantity."""
    qty = float(product.get("quantity", 0) or 0)
    if qty <= 0:
        return []
    layers = []
    # Normalize duplicate representations of the same lot. Distinct purchase IDs
    # remain separate, even when the product and unit cost are identical.
    for raw in (product.get("cost_layers") or []):
        quantity = float(raw.get("quantity", 0) or 0)
        if quantity <= 1e-9:
            continue
        layer = {**raw, "quantity": quantity}
        match = next((x for x in layers
                      if str(x.get("purchase_id") or "") == str(layer.get("purchase_id") or "")
                      and abs(float(x.get("unit_cost", 0) or 0) - float(layer.get("unit_cost", 0) or 0)) <= 1e-8
                      and str(x.get("batch_number") or "") == str(layer.get("batch_number") or "")
                      and str(x.get("expiry_date") or "") == str(layer.get("expiry_date") or "")
                      and bool(x.get("non_expiring", False)) == bool(layer.get("non_expiring", False))
                       and bool(x.get("cost_unverified", False)) == bool(layer.get("cost_unverified", False))
                       and str(x.get("cost_issue") or "") == str(layer.get("cost_issue") or "")), None)
        if match is None:
            layers.append(layer)
        else:
            match["quantity"] = float(match.get("quantity", 0) or 0) + quantity
    total = sum(float(x.get("quantity", 0) or 0) for x in layers)
    if abs(total - qty) <= 1e-9:
        return layers
    if total < qty:
        # Do not silently treat the latest product.purchase_price as the cost
        # of missing historical stock. That value may belong to a newer lot
        # and can materially overstate or understate gross profit. Keep the
        # fallback visible so sales can be stopped until the lot is reconciled.
        return [*layers, {
            "quantity": qty - total,
            "unit_cost": max(0.0, float(product.get("purchase_price", 0) or 0)),
            "purchase_id": None,
            "cost_unverified": True,
            "cost_issue": "missing_cost_layer",
        }]
    # Layers exceed authoritative stock: the missing consumption came
    # from the OLDEST FIFO lots, so keep the newest tail. Keeping the
    # oldest head valued remaining stock (and next sale COGS) at old
    # cheap lots: stock 5, layers 5@60 + 5@100 kept 5@60 (COGS 300,
    # profit overstated) instead of 5@100 (COGS 500).
    result = []
    remaining = qty
    for layer in reversed(layers):
        if remaining <= 1e-9:
            break
        take = min(float(layer.get("quantity", 0) or 0), remaining)
        if take > 1e-9:
            result.append({**layer, "quantity": take})
            remaining -= take
    return list(reversed(result))


def _consume_cost_layers(layers: list, quantity: float, fallback_unit_cost: float = 0.0) -> tuple[list, float]:
    """Consume FIFO layers while tolerating/reconciling legacy layer drift.
    
    Stock quantity is authoritative. If an old/corrupted dataset has fewer
    cost-layer units than stock, value the missing units at the product's
    current purchase price instead of blocking sale/edit/update.
    """
    remaining = float(quantity)
    total_cost = 0.0
    next_layers = []
    for index, layer in enumerate(layers):
        q = float(layer.get("quantity", 0) or 0)
        if q <= 0:
            continue
        take = min(q, remaining)
        total_cost += take * float(layer.get("unit_cost", 0) or 0)
        left = q - take
        if left > 1e-9:
            next_layers.append({**layer, "quantity": left})
        remaining -= take
        if remaining <= 1e-9:
            next_layers.extend(layers[index + 1:])
            break
    if remaining > 1e-9:
        repair_cost = max(0.0, float(fallback_unit_cost or 0.0))
        total_cost += remaining * repair_cost
        remaining = 0.0
    return next_layers, total_cost



def _consume_cost_layers_with_breakdown(layers: list, quantity: float, fallback_unit_cost: float = 0.0) -> tuple[list, float, list]:
    """Consume oldest FIFO lots and retain the exact cost-lot composition for returns."""
    remaining = float(quantity)
    total_cost = 0.0
    next_layers = []
    used_layers = []
    for index, layer in enumerate(layers):
        q = max(0.0, float(layer.get("quantity", 0) or 0))
        if q <= 0:
            continue
        take = min(q, remaining)
        if take > 1e-9:
            unit_cost = max(0.0, float(layer.get("unit_cost", 0) or 0))
            used_layers.append({**layer, "quantity": take, "unit_cost": unit_cost, "purchase_id": layer.get("purchase_id")})
            total_cost += take * unit_cost
        left = q - take
        if left > 1e-9:
            next_layers.append({**layer, "quantity": left})
        remaining -= take
        if remaining <= 1e-9:
            next_layers.extend(layers[index + 1:])
            break
    if remaining > 1e-9:
        repair_cost = max(0.0, float(fallback_unit_cost or 0.0))
        used_layers.append({
            "quantity": remaining,
            "unit_cost": repair_cost,
            "purchase_id": None,
            "cost_unverified": True,
            "cost_issue": "stock_exceeds_known_cost_layers",
        })
        total_cost += remaining * repair_cost
    return next_layers, total_cost, used_layers


def _cost_layer_slice(layers: list, skip_quantity: float, quantity: float) -> list:
    """Get a sequential slice from a sale's recorded FIFO lot composition."""
    skip = max(0.0, float(skip_quantity))
    remaining = max(0.0, float(quantity))
    result = []
    for layer in layers:
        layer_qty = max(0.0, float(layer.get("quantity", 0) or 0))
        skipped = min(layer_qty, skip)
        skip -= skipped
        available = layer_qty - skipped
        take = min(available, remaining)
        if take > 1e-9:
            result.append({**layer, "quantity": take, "unit_cost": float(layer.get("unit_cost", 0) or 0), "purchase_id": layer.get("purchase_id")})
            remaining -= take
        if remaining <= 1e-9:
            break
    return result


def _sale_item_cost_layers(item: dict) -> list:
    """Return a complete cost snapshot for a historical sale line.

    Older invoices may have no lot snapshot or a partial one. Preserve their
    recorded line COGS by representing the missing portion as an explicitly
    unverified synthetic lot; never silently promote an estimated average
    cost into a verified purchase lot.
    """
    quantity = max(0.0, float(item.get("quantity", 0) or 0))
    if quantity <= 1e-9:
        return []
    raw_layers = item.get("cost_layers_used") or []
    raw_quantity = sum(max(0.0, float(x.get("quantity", 0) or 0)) for x in raw_layers)
    layers = []
    remaining = quantity
    for raw in raw_layers:
        layer_qty = max(0.0, float(raw.get("quantity", 0) or 0))
        take = min(layer_qty, remaining)
        if take > 1e-9:
            layers.append({**raw, "quantity": take, "unit_cost": max(0.0, float(raw.get("unit_cost", 0) or 0))})
            remaining -= take
        if remaining <= 1e-9:
            break
    if raw_quantity > quantity + 1e-9:
        # The stored snapshot claims more units than the invoice sold. We
        # cannot know which costs belong to this line, so retain the cost
        # amounts for historical refunds but do not certify the restored lot.
        layers = [{**layer, "cost_unverified": True,
                   "cost_issue": "legacy_sale_cost_snapshot_quantity_mismatch"} for layer in layers]
    if remaining > 1e-9:
        recorded_cogs = item.get("line_cogs")
        if recorded_cogs is None:
            recorded_cogs = quantity * float(item.get("purchase_price", 0) or 0)
        known_cost = sum(float(x.get("quantity", 0) or 0) * float(x.get("unit_cost", 0) or 0) for x in layers)
        residual_cost = max(0.0, float(recorded_cogs or 0) - known_cost)
        layers.append({
            "quantity": remaining,
            "unit_cost": residual_cost / remaining,
            "purchase_id": None,
            "batch_number": "",
            "expiry_date": None,
            "non_expiring": False,
            "cost_unverified": True,
            "cost_issue": "legacy_sale_cost_snapshot_incomplete",
        })
    return layers


def _append_cost_layer(
    layers: list,
    quantity: float,
    unit_cost: float,
    purchase_id: Optional[str] = None,
    batch_number: str = "",
    expiry_date: Optional[str] = None,
    non_expiring: bool = False,
    cost_unverified: bool = False,
    cost_issue: Optional[str] = None,
) -> list:
    """Add stock to a matching FIFO lot while keeping batch identity and cost verification intact."""
    quantity = float(quantity)
    unit_cost = float(unit_cost)
    batch_number = str(batch_number or "").strip()
    expiry_date = str(expiry_date or "").strip() or None
    non_expiring = bool(non_expiring)
    if quantity <= 0:
        return layers
    for index, layer in enumerate(layers):
        same_purchase = str(layer.get("purchase_id") or "") == str(purchase_id or "")
        same_cost = abs(float(layer.get("unit_cost", 0) or 0) - unit_cost) <= 1e-8
        same_batch = str(layer.get("batch_number") or "") == batch_number
        same_expiry = str(layer.get("expiry_date") or "") == str(expiry_date or "")
        same_expiry_type = bool(layer.get("non_expiring", False)) == non_expiring
        same_verification = bool(layer.get("cost_unverified", False)) == bool(cost_unverified)
        if same_purchase and same_cost and same_batch and same_expiry and same_expiry_type and same_verification:
            updated = list(layers)
            updated[index] = {
                **layer,
                "quantity": float(layer.get("quantity", 0) or 0) + quantity,
                "unit_cost": unit_cost,
                "purchase_id": purchase_id,
                "batch_number": batch_number,
                "expiry_date": expiry_date,
                "non_expiring": non_expiring,
                **({"cost_unverified": True, "cost_issue": cost_issue or layer.get("cost_issue") or "unverified_cost"} if cost_unverified else {}),
            }
            return updated
    return [*layers, {
        "quantity": quantity, "unit_cost": unit_cost, "purchase_id": purchase_id,
        "batch_number": batch_number, "expiry_date": expiry_date, "non_expiring": non_expiring,
        **({"cost_unverified": True, "cost_issue": cost_issue or "unverified_cost"} if cost_unverified else {}),
    }]


def _remove_cost_layer_composition(layers: list, used_layers: list) -> list:
    """Remove exact returned lots; never substitute another purchase lot at a similar cost."""
    result = [{**layer, "quantity": max(0.0, float(layer.get("quantity", 0) or 0))} for layer in layers]
    for used in used_layers or []:
        if is_pending_segment(used):
            continue  # pending units were never in stock layers
        remaining = max(0.0, float(used.get("quantity", 0) or 0))
        unit_cost = max(0.0, float(used.get("unit_cost", 0) or 0))
        purchase_id = str(used.get("purchase_id") or "")
        for layer in result:
            if remaining <= 1e-9:
                break
            if str(layer.get("purchase_id") or "") != purchase_id:
                continue
            if abs(float(layer.get("unit_cost", 0) or 0) - unit_cost) > 1e-6:
                continue
            if str(layer.get("batch_number") or "") != str(used.get("batch_number") or ""):
                continue
            if str(layer.get("expiry_date") or "") != str(used.get("expiry_date") or ""):
                continue
            if bool(layer.get("non_expiring", False)) != bool(used.get("non_expiring", False)):
                continue
            if bool(layer.get("cost_unverified", False)) != bool(used.get("cost_unverified", False)):
                continue
            available = max(0.0, float(layer.get("quantity", 0) or 0))
            take = min(available, remaining)
            layer["quantity"] = available - take
            remaining -= take
        if remaining > 1e-9:
            raise HTTPException(
                status_code=400,
                detail="Cannot reverse this return safely: its original cost lot is no longer available in stock.",
            )
    return [layer for layer in result if float(layer.get("quantity", 0) or 0) > 1e-9]

async def _save_cost_layers(product_id: str, layers: list):
    clean = [
        {"quantity": round(float(x.get("quantity", 0)), 8), "unit_cost": round(float(x.get("unit_cost", 0)), 8), "purchase_id": x.get("purchase_id"), "batch_number": x.get("batch_number", ""), "expiry_date": x.get("expiry_date"), "non_expiring": bool(x.get("non_expiring", False)),
         **({"cost_unverified": True, "cost_issue": x.get("cost_issue") or "unverified_cost"} if x.get("cost_unverified") else {}),
         **({"pending_negative_stock": True, "provisional_unit_cost": x.get("provisional_unit_cost")} if x.get("pending_negative_stock") else {}),
         **({"allocated_negative_stock": True, "provisional_unit_cost": x.get("provisional_unit_cost")} if x.get("allocated_negative_stock") else {})}
        for x in layers if float(x.get("quantity", 0) or 0) > 1e-9
    ]
    await db.products.update_one(
        {"_id": ObjectId(product_id)},
        {"$set": {"cost_layers": clean, "updated_at": now_iso()}},
    )


async def _consume_cost_layers_matching(layers: list, quantity: float, unit_cost: float) -> tuple[list, float]:
    """Consume stock at a requested historical cost when possible, then FIFO."""
    remaining = float(quantity)
    total = 0.0
    used = [False] * len(layers)
    for idx, layer in enumerate(layers):
        if abs(float(layer.get("unit_cost", 0) or 0) - float(unit_cost)) > 1e-6:
            continue
        q = float(layer.get("quantity", 0) or 0)
        if q <= 0: continue
        take = min(q, remaining)
        left = q - take
        total += take * float(layer.get("unit_cost", 0) or 0)
        if left > 1e-9: layers[idx] = {**layer, "quantity": left}
        else: used[idx] = True
        remaining -= take
        if remaining <= 1e-9: break
    if remaining > 1e-9:
        for idx, layer in enumerate(layers):
            if used[idx]: continue
            q = float(layer.get("quantity", 0) or 0)
            if q <= 0: continue
            take = min(q, remaining)
            left = q - take
            total += take * float(layer.get("unit_cost", 0) or 0)
            if left > 1e-9: layers[idx] = {**layer, "quantity": left}
            else: used[idx] = True
            remaining -= take
            if remaining <= 1e-9: break
    if remaining > 1e-9:
        # Legacy/synced data can have stock without a matching historical lot.
        # Consume the remaining quantity as an unassigned historical lot at the
        # requested cost instead of making purchase/sale edits fail.
        total += remaining * max(0.0, float(unit_cost or 0.0))
        remaining = 0.0
    return [x for i, x in enumerate(layers) if not used[i] and float(x.get("quantity", 0) or 0) > 1e-9], total


def _purchase_lot_quantity_at_cost(layers: list, purchase_id: str, unit_cost: float) -> float:
    return sum(
        float(layer.get("quantity", 0) or 0)
        for layer in layers
        if str(layer.get("purchase_id") or "") == str(purchase_id)
        and abs(float(layer.get("unit_cost", 0) or 0) - float(unit_cost)) <= 1e-6
    )


def _remove_purchase_cost_lot(layers: list, quantity: float, purchase_id: str, unit_cost: float) -> list:
    remaining = float(quantity)
    result = []
    for layer in layers:
        q = max(0.0, float(layer.get("quantity", 0) or 0))
        matches = (
            str(layer.get("purchase_id") or "") == str(purchase_id)
            and abs(float(layer.get("unit_cost", 0) or 0) - float(unit_cost)) <= 1e-6
        )
        if matches and remaining > 1e-9:
            take = min(q, remaining)
            remaining -= take
            if q - take > 1e-9:
                result.append({**layer, "quantity": q - take})
        else:
            result.append(layer)
    if remaining > 1e-9:
        raise HTTPException(status_code=400, detail="Cannot return this purchase lot safely: its matching cost layer is missing or already used.")
    return [layer for layer in result if float(layer.get("quantity", 0) or 0) > 1e-9]


def _purchase_lot_quantity(layers: list, purchase_id: str) -> float:
    return sum(float(layer.get("quantity", 0) or 0) for layer in layers
               if str(layer.get("purchase_id") or "") == purchase_id)


def _remove_purchase_lot(layers: list, quantity: float, purchase_id: str) -> list:
    """Remove only this purchase's identified cost lot; never consume a different lot."""
    remaining = float(quantity)
    result = []
    for layer in layers:
        q = max(0.0, float(layer.get("quantity", 0) or 0))
        if remaining > 1e-9 and str(layer.get("purchase_id") or "") == purchase_id:
            take = min(q, remaining)
            remaining -= take
            if q - take > 1e-9:
                result.append({**layer, "quantity": q - take})
        else:
            result.append(layer)
    if remaining > 1e-9:
        raise HTTPException(status_code=400, detail="Cannot change this purchase safely: its own remaining stock lot is missing or already used. Other lots were left untouched.")
    return [layer for layer in result if float(layer.get("quantity", 0) or 0) > 1e-9]



async def _load_sales_returns():
    sales = await db.sales.find({"deleted": {"$ne": True}}).to_list(None)
    returns = await db.returns.find({"deleted": {"$ne": True}}).to_list(None)
    return sales, returns


async def _persist_reallocated(sales, returns) -> None:
    for sale in sales:
        if sale.pop("_pending_reallocated", None):
            await db.sales.update_one(
                {"_id": sale["_id"]},
                {"$set": {"items": sale.get("items", []), "cogs": sale.get("cogs", 0),
                          "profit": sale.get("profit", 0), "edited_at": now_iso()}},
            )
    for ret in returns:
        if ret.pop("_pending_reallocated", None):
            await db.returns.update_one(
                {"_id": ret["_id"]},
                {"$set": {"items": ret.get("items", []), "refund_cogs": ret.get("refund_cogs", 0),
                          "refund_profit": ret.get("refund_profit", 0), "edited_at": now_iso()}},
            )


async def _allocate_stock_in(product_id: str, quantity: float, unit_cost: float, purchase_id,
                             batch_number: str = "", expiry_date=None, non_expiring: bool = False,
                             legacy_unverified: bool = False) -> float:
    """Allocate stock-in units to pending negative sales; return residual
    quantity that should become a stock layer. Cotton: buy 6 @250 against
    -6 pending allocates 6, residual 0, profit +300 -> -300."""
    sales, returns = await _load_sales_returns()
    allocated = allocate_purchase_to_pending(
        sales, returns, product_id=str(product_id), quantity=float(quantity),
        unit_cost=float(unit_cost), purchase_id=purchase_id,
        batch_number=batch_number or "", expiry_date=expiry_date,
        non_expiring=bool(non_expiring), legacy_unverified=legacy_unverified,
    )
    if allocated > 1e-9:
        await _persist_reallocated(sales, returns)
    return max(0.0, float(quantity) - allocated)


async def _deallocate_stock_in(purchase_id, product_id: str = "", quantity=None, unit_cost=None) -> float:
    sales, returns = await _load_sales_returns()
    deallocated = deallocate_purchase_from_sales(
        sales, returns, purchase_id=purchase_id, product_id=product_id,
        quantity=quantity, unit_cost=unit_cost,
    )
    if deallocated > 1e-9:
        await _persist_reallocated(sales, returns)
    return deallocated


async def _allocated_qty(purchase_id, product_id: str = "", unit_cost=None) -> float:
    sales, returns = await _load_sales_returns()
    return allocated_quantity(sales, returns, purchase_id=purchase_id,
                              product_id=product_id, unit_cost=unit_cost)


async def _migrate_legacy_cost_layers() -> dict:
    """Reconstruct cost lots for existing products from historical transactions."""
    products = await db.products.find({"deleted": {"$ne": True}}).to_list(None)
    purchases = await db.purchases.find({"deleted": {"$ne": True}}).sort("created_at", 1).to_list(None)
    sales = await db.sales.find({"deleted": {"$ne": True}}).sort("created_at", 1).to_list(None)
    returns = await db.returns.find({"deleted": {"$ne": True}}).sort("created_at", 1).to_list(None)
    purchase_returns = await db.purchase_returns.find({"deleted": {"$ne": True}}).sort("created_at", 1).to_list(None)
    purchases_by_product = {}
    events = {}
    for po in purchases:
        for it in po.get("items", []) or []:
            pid = str(it.get("product_id"))
            purchases_by_product.setdefault(pid, []).append((po.get("created_at", ""), float(it.get("quantity", 0) or 0), float(it.get("unit_cost", 0) or 0), oid(po["_id"])))
    for sale in sales:
        for it in sale.get("items", []) or []:
            events.setdefault(str(it.get("product_id")), []).append((sale.get("created_at", ""), "sale", float(it.get("quantity", 0) or 0), float(it.get("purchase_price", 0) or 0)))
    for ret in returns:
        for it in ret.get("items", []) or []:
            events.setdefault(str(it.get("product_id")), []).append((ret.get("created_at", ""), "sale_return", float(it.get("quantity", 0) or 0), float(it.get("purchase_price", 0) or 0)))
    for ret in purchase_returns:
        for it in ret.get("items", []) or []:
            events.setdefault(str(it.get("product_id")), []).append((ret.get("created_at", ""), "purchase_return", float(it.get("quantity", 0) or 0), float(it.get("unit_cost", 0) or 0)))
    # Historical negative-stock repair: a purchase that filled negative
    # stock before pending markers existed left a phantom layer while
    # the sale kept old-price profit (cotton +300 instead of -300).
    # Allocate excess layers to legacy unverified/pending sale segments
    # oldest-first, once; allocated segments are never repriced again.
    for product in products:
        pid = str(product["_id"])
        target_qty = float(product.get("quantity", 0) or 0)
        layers = product.get("cost_layers") or []
        layered = sum(float(x.get("quantity", 0) or 0) for x in layers)
        excess = layered - max(0.0, target_qty)
        if excess <= 1e-9:
            continue
        remaining_excess = excess
        kept = []
        for layer in layers:
            layer_qty = float(layer.get("quantity", 0) or 0)
            if remaining_excess > 1e-9:
                take = min(layer_qty, remaining_excess)
                if take > 1e-9:
                    await _allocate_stock_in(
                        pid, take, float(layer.get("unit_cost", 0) or 0),
                        layer.get("purchase_id"), layer.get("batch_number", ""),
                        layer.get("expiry_date"), layer.get("non_expiring", False),
                        legacy_unverified=True,
                    )
                    remaining_excess -= take
                    layer_qty -= take
            if layer_qty > 1e-9:
                kept.append({**layer, "quantity": layer_qty})
        product["cost_layers"] = kept
        await _save_cost_layers(pid, kept)
    migrated = 0
    reconciled = 0
    for product in products:
        pid = str(product["_id"])
        existing_layers = product.get("cost_layers") or []
        target_qty = float(product.get("quantity", 0) or 0)
        existing_qty = sum(float(x.get("quantity", 0) or 0) for x in existing_layers)
        # Rebuild only when layers are missing or no longer reconcile to stock.
        if existing_layers and abs(existing_qty - target_qty) <= 1e-9:
            continue
        layers = [{"quantity": q, "unit_cost": cost, "purchase_id": purchase_id}
                  for _, q, cost, purchase_id in purchases_by_product.get(pid, []) if q > 0]
        for _, kind, qty, unit_cost in sorted(events.get(pid, []), key=lambda x: x[0]):
            if qty <= 0: continue
            if kind == "sale_return":
                layers = _append_cost_layer(layers, qty, unit_cost, None)
            else:
                available_layers = sum(float(x.get("quantity", 0) or 0) for x in layers)
                consume_qty = min(qty, max(0.0, available_layers))
                if consume_qty > 1e-9:
                    layers, _ = _consume_cost_layers_matching(layers, consume_qty, unit_cost)
        target = float(product.get("quantity", 0) or 0)
        current = sum(float(x.get("quantity", 0) or 0) for x in layers)
        diff = target - current
        if diff > 1e-9:
            # The remaining quantity cannot be assigned to a purchase bill
            # from the available history. Never present a guessed cost as
            # verified FIFO cost.
            layers = [*layers, {
                "quantity": diff,
                "unit_cost": max(0.0, float(product.get("purchase_price", 0) or 0)),
                "purchase_id": None,
                "cost_unverified": True,
                "cost_issue": "legacy_stock_without_purchase_record",
            }]
            reconciled += 1
        elif diff < -1e-9:
            layers, _ = _consume_cost_layers(layers, -diff, float(product.get("purchase_price", 0) or 0))
            reconciled += 1
        await _save_cost_layers(pid, layers)
        migrated += 1
    return {"migrated": migrated, "reconciled": reconciled}

def _aggregate_item_quantities(items) -> dict:
    totals = {}
    for item in items:
        if item.quantity > 0:
            totals[item.product_id] = totals.get(item.product_id, 0) + float(item.quantity)
    return totals

# ----- Expense models -----
class ExpenseIn(BaseModel):
    title: str
    category: str = "Other"
    bucket: ExpenseBucket = ExpenseBucket.operating
    # A negative expense silently inflated profit/balance; reject it.
    amount: float = Field(ge=0, allow_inf_nan=False)
    note: str = ""
    transaction_date: Optional[str] = None
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: replay must not spend twice


# ----- Return / refund models -----
class ReturnItemIn(BaseModel):
    product_id: str
    quantity: float


class ReturnIn(BaseModel):
    sale_id: str
    items: List[ReturnItemIn]
    reason: str = ""
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: replay must not restore stock/refund twice


class PurchaseReturnIn(BaseModel):
    purchase_id: str
    items: List[ReturnItemIn]
    reason: str = ""
    client_id: Optional[str] = Field(default=None, max_length=160)


# ---------------------------------------------------------------------------
# Lifespan: indexes + seed users
# ---------------------------------------------------------------------------
async def seed_user(email: str, name: str, pwd: str, role: Role):
    await db.users.update_one(
        {"email": email},
        {"$setOnInsert": {
            "email": email,
            "name": name,
            "password_hash": password_hash.hash(pwd),
            "role": role.value,
            "disabled": False,
            "pending": False,
            "created_at": now_iso(),
        }},
        upsert=True,
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    # The store is offline-first on the device. The server is optional and only
    # used for live sync when a Supabase URL is configured. If the database is
    # unreachable (e.g. no SUPABASE_DB_URL yet), keep the API process up so the
    # app can be pointed at it later — endpoints will surface a clear error
    # instead of the whole server crash-looping.
    try:
        await db.connect()
        await db.users.create_index("email", unique=True)
        await db.password_resets.create_index("expires_at", expireAfterSeconds=0)
        await db.opening_budget_transactions.create_index("date")
        # Opening Purchase Budget is now a dated ledger. A legacy single
        # amount with no ledger rows must be migrated, never cleared:
        # clearing it silently removed the whole opening fund (e.g.
        # Rs178,100) from Remaining Balance.
        if not await db.opening_budget_transactions.find({}).to_list(1):
            legacy_budget = await db.budget.find_one({"_id": "singleton"})
            try:
                legacy_opening = money_round(float((legacy_budget or {}).get("opening_amount", 0) or 0))
            except (TypeError, ValueError):
                legacy_opening = 0.0
            if legacy_opening:
                legacy_date = str((legacy_budget or {}).get("updated_at") or (legacy_budget or {}).get("created_at") or "")[:10]
                try:
                    datetime.strptime(legacy_date, "%Y-%m-%d")
                except ValueError:
                    legacy_date = _store_today()
                await db.opening_budget_transactions.insert_one({
                    "amount": legacy_opening,
                    "date": legacy_date,
                    "note": "Opening budget (migrated)",
                    "client_id": "legacy-opening-budget",
                    "created_at": now_iso(),
                    "updated_at": now_iso(),
                })
        await seed_user(ADMIN_EMAIL, "Administrator", ADMIN_PASSWORD, Role.admin)
        await seed_user(PARTNER_EMAIL, "Store Partner", PARTNER_PASSWORD, Role.partner)
        await seed_user(CASHIER_EMAIL, "Front Cashier", CASHIER_PASSWORD, Role.cashier)
        migration = await _migrate_legacy_cost_layers()
        logger.info("Startup complete; users seeded; cost-layer migration: %s", migration)
    except Exception as e:  # noqa: BLE001
        logger.error(f"Database unavailable at startup ({e}); running without a live DB.")
    yield
    try:
        await db.close()
    except Exception:  # noqa: BLE001
        pass


app = FastAPI(title="Surgical Store Manager API", lifespan=lifespan)
api = APIRouter(prefix="/api")

@app.middleware("http")
async def stale_edit_guard(request: Request, call_next):
    # Client sends the last-known updated_at for records being edited/deleted.
    # Reject a stale write so one device cannot silently overwrite another.
    if request.method in ("PUT", "DELETE"):
        match = re.match(r"^/api/(products|sales|purchases)/([0-9a-fA-F]{24})$", request.url.path)
        expected = request.headers.get("x-expected-updated-at")
        if match and expected:
            collection_name, record_id = match.groups()
            collection = db[collection_name]
            try:
                current = await collection.find_one({"_id": ObjectId(record_id), "deleted": {"$ne": True}})
            except Exception:
                current = None
            if current and str(current.get("updated_at", "")) != expected:
                return JSONResponse(
                    status_code=409,
                    content={"detail": "This record changed on another device. Refresh before saving your changes."},
                )

    response = await call_next(request)

    # Persist a lightweight server audit event for business mutations. No request
    # body is stored here, so passwords/tokens or sale details cannot leak into
    # the audit collection. Audit failures never break the business request.
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and not request.url.path.startswith("/api/auth/"):
        try:
            actor = "unknown"
            actor_id = None
            auth = request.headers.get("authorization", "")
            if auth.lower().startswith("bearer "):
                try:
                    payload = jwt.decode(auth.split(" ", 1)[1], JWT_SECRET, algorithms=[JWT_ALGORITHM])
                    uid = payload.get("sub")
                    if uid and ObjectId.is_valid(uid):
                        actor_doc = await db.users.find_one({"_id": ObjectId(uid)})
                        if actor_doc:
                            actor = actor_doc.get("name") or actor_doc.get("email") or "unknown"
                            actor_id = str(actor_doc.get("_id"))
                except Exception:
                    pass
            await db["audit"].insert_one({
                "action": request.method,
                "path": request.url.path,
                "status": response.status_code,
                "user_id": actor_id,
                "user_name": actor,
                "created_at": now_iso(),
                "deleted": False,
            })
        except Exception:
            pass

    return response



# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------
def user_public(doc: dict) -> UserOut:
    return UserOut(
        id=oid(doc["_id"]),
        email=doc["email"],
        name=doc.get("name", ""),
        role=doc["role"],
        disabled=doc.get("disabled", False),
        pending=doc.get("pending", False),
        created_at=doc.get("created_at"),
    )


def make_token(doc: dict) -> str:
    now = datetime.now(timezone.utc)
    return jwt.encode(
        {"sub": oid(doc["_id"]), "iat": now, "exp": now + timedelta(minutes=JWT_MINUTES)},
        JWT_SECRET,
        algorithm=JWT_ALGORITHM,
    )


async def current_user(token: str = Depends(oauth2)) -> dict:
    unauthorized = HTTPException(status_code=401, detail="Invalid or expired session",
                                 headers={"WWW-Authenticate": "Bearer"})
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
        uid = payload.get("sub")
        if not uid or not ObjectId.is_valid(uid):
            raise unauthorized
    except (InvalidTokenError, TypeError):
        raise unauthorized
    doc = await db.users.find_one({"_id": ObjectId(uid)})
    if not doc or doc.get("disabled", False):
        raise unauthorized
    return doc


def require_role(*roles: Role):
    async def check(user: dict = Depends(current_user)) -> dict:
        if user["role"] not in [r.value for r in roles]:
            raise HTTPException(status_code=403, detail="You do not have permission for this action")
        return user
    return check


CurrentUser = Annotated[dict, Depends(current_user)]
Staff = Annotated[dict, Depends(require_role(Role.admin, Role.partner))]
AdminOnly = Annotated[dict, Depends(require_role(Role.admin))]
AnyUser = Annotated[dict, Depends(require_role(Role.admin, Role.partner, Role.cashier))]

# ---------------------------------------------------------------------------
# Offline-tools cloud sync: cash shifts + document attachments
# ---------------------------------------------------------------------------
class CashShiftIn(BaseModel):
    opened_at: str
    opened_by: str = ""
    opening_cash: float = Field(ge=0)
    closed_at: Optional[str] = None
    closing_cash: Optional[float] = Field(default=None, ge=0)


class AttachmentIn(BaseModel):
    client_id: str = Field(min_length=8, max_length=100)
    name: str = "Store photo"
    data_url: str = Field(min_length=20)
    created_at: Optional[str] = None
    user: str = ""


@api.get("/cash-shifts/current")
async def get_current_cash_shift(user: AnyUser):
    row = await db["cash_shifts"].find_one(
        {"user_id": oid(user["_id"]), "closed_at": None, "deleted": {"$ne": True}},
        sort=[("opened_at", -1)],
    )
    if not row:
        return None
    return {**row, "id": oid(row["_id"])}


@api.post("/cash-shifts")
async def save_cash_shift(payload: CashShiftIn, user: AnyUser):
    now = now_iso()
    doc = payload.model_dump()
    doc.update({"user_id": oid(user["_id"]), "user_name": user.get("name", ""), "updated_at": now})
    if payload.closed_at:
        await db["cash_shifts"].update_many(
            {"user_id": oid(user["_id"]), "closed_at": None, "deleted": {"$ne": True}},
            {"$set": {"closed_at": payload.closed_at, "closing_cash": payload.closing_cash, "updated_at": now}},
        )
    existing = await db["cash_shifts"].find_one(
        {"user_id": oid(user["_id"]), "opened_at": payload.opened_at, "deleted": {"$ne": True}}
    )
    if existing:
        await db["cash_shifts"].update_one({"_id": existing["_id"]}, {"$set": doc})
        return {**doc, "id": oid(existing["_id"])}
    result = await db["cash_shifts"].insert_one(doc)
    return {**doc, "id": oid(result.inserted_id)}


@api.get("/attachments")
async def list_attachments(user: AnyUser):
    rows = await db["attachments"].find(
        {"user_id": oid(user["_id"]), "deleted": {"$ne": True}}
    ).sort("created_at", -1).to_list(None)
    return [{**row, "id": oid(row["_id"])} for row in rows]


@api.post("/attachments")
async def save_attachment(payload: AttachmentIn, user: AnyUser):
    if len(payload.data_url) > 7_000_000:
        raise HTTPException(status_code=413, detail="Attachment is too large. Maximum 5 MB image data is allowed.")
    if not payload.data_url.startswith("data:image/"):
        raise HTTPException(status_code=400, detail="Only image attachments are supported.")
    doc = payload.model_dump()
    doc.update({
        "user_id": oid(user["_id"]),
        "user": user.get("name", ""),
        "created_at": payload.created_at or now_iso(),
        "updated_at": now_iso(),
    })
    existing = await db["attachments"].find_one({
        "user_id": oid(user["_id"]),
        "client_id": payload.client_id,
        "deleted": {"$ne": True},
    })
    if existing:
        await db["attachments"].update_one({"_id": existing["_id"]}, {"$set": doc})
        return {**doc, "id": oid(existing["_id"])}
    result = await db["attachments"].insert_one(doc)
    return {**doc, "id": oid(result.inserted_id)}



# ---------------------------------------------------------------------------
# Audit log
# ---------------------------------------------------------------------------
@api.get("/audit")
async def list_audit(_: AdminOnly):
    rows = await db["audit"].find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    return [
        {
            "id": oid(row["_id"]),
            "action": row.get("action", ""),
            "method": row.get("action", ""),
            "path": row.get("path", ""),
            "status": row.get("status"),
            "user_name": row.get("user_name", "unknown"),
            "created_at": row.get("created_at", ""),
        }
        for row in rows
    ]

async def next_seq(name: str) -> int:
    doc = await db.counters.find_one_and_update(
        {"_id": name}, {"$inc": {"seq": 1}}, upsert=True, return_document=True,
    )
    return doc["seq"]


# ---------------------------------------------------------------------------
# Auth routes
# ---------------------------------------------------------------------------
@api.post("/auth/login", response_model=Token)
async def login(form: OAuth2PasswordRequestForm = Depends()):
    email = form.username.lower().strip()
    doc = await db.users.find_one({"email": email})
    valid = password_hash.verify(form.password, doc["password_hash"]) if doc else password_hash.verify(form.password, DUMMY_HASH)
    if not doc or not valid or doc.get("disabled", False):
        raise HTTPException(status_code=401, detail="Incorrect email or password")
    return Token(access_token=make_token(doc), token_type="bearer", user=user_public(doc))


@api.get("/auth/me", response_model=UserOut)
async def me(user: CurrentUser):
    return user_public(user)


@api.post("/auth/signup", status_code=202)
async def signup(body: SignupIn):
    email = body.email.lower().strip()
    existing = await db.users.find_one({"email": email})
    if existing:
        raise HTTPException(status_code=409, detail="An account with this email already exists")
    doc = {
        "email": email,
        "name": body.name.strip() or email,
        "password_hash": password_hash.hash(body.password),
        "role": Role.cashier.value,   # least privilege; admin can change on approval
        "disabled": True,             # blocked until an admin approves
        "pending": True,
        "created_at": now_iso(),
    }
    await db.users.insert_one(doc)
    return {"message": "Account created. An admin must approve it before you can sign in."}


@api.post("/auth/forgot-password", status_code=202)
async def forgot_password(body: ForgotIn):
    email = body.email.lower().strip()
    user = await db.users.find_one({"email": email})
    # Generic response either way (no account enumeration).
    if user and not user.get("disabled", False):
        code = f"{secrets.randbelow(1000000):06d}"
        await db.password_resets.delete_many({"email": email})
        await db.password_resets.insert_one({
            "email": email,
            "code_hash": _reset_code_hash(code),
            "expires_at": datetime.now(timezone.utc) + timedelta(minutes=RESET_TTL_MINUTES),
            "created_at": now_iso(),
        })
        subject = f"Your {EMAIL_FROM_NAME} password reset code"
        html = (
            f'<table role="presentation" width="100%"><tr><td style="padding:24px;'
            f'font-family:Arial,sans-serif;color:#0f172a">'
            f'<p style="font-size:16px">Hi {escape(user.get("name", ""))},</p>'
            f'<p>Use this code to reset your {escape(EMAIL_FROM_NAME)} password. '
            f'It expires in {RESET_TTL_MINUTES} minutes.</p>'
            f'<p style="font-size:32px;font-weight:800;letter-spacing:6px;margin:16px 0">{code}</p>'
            f'<p style="font-size:13px;color:#64748b">If you did not request this, ignore this email. '
            f'We never ask for your password by email.</p>'
            f'<p style="font-size:12px;color:#94a3b8">Sent by {escape(EMAIL_FROM_NAME)}.</p>'
            f'</td></tr></table>'
        )
        try:
            await send_email(to=user["email"], subject=subject, html=html)
        except Exception as e:  # noqa: BLE001
            logger.error(f"reset email failed: {e}")
    return {"message": "If that account exists, a reset code has been emailed."}


@api.post("/auth/reset-password")
async def reset_password(body: ResetIn):
    email = body.email.lower().strip()
    row = await db.password_resets.find_one({
        "email": email,
        "code_hash": _reset_code_hash(body.code.strip()),
        "expires_at": {"$gt": datetime.now(timezone.utc)},
    })
    if not row:
        raise HTTPException(status_code=400, detail="Invalid or expired reset code")
    await db.users.update_one(
        {"email": email},
        {"$set": {"password_hash": password_hash.hash(body.new_password)}},
    )
    await db.password_resets.delete_many({"email": email})
    return {"ok": True}


# ---------------------------------------------------------------------------
# User management (admin)
# ---------------------------------------------------------------------------
@api.get("/users", response_model=List[UserOut])
async def list_users(_: AdminOnly):
    docs = await db.users.find().sort("created_at", 1).to_list(None)
    return [user_public(d) for d in docs]


@api.post("/users", response_model=UserOut, status_code=201)
async def create_user(body: UserCreate, _: AdminOnly):
    existing = await db.users.find_one({"email": body.email.lower()})
    if existing:
        raise HTTPException(status_code=409, detail="Email already exists")
    doc = {
        "email": body.email.lower(),
        "name": body.name,
        "password_hash": password_hash.hash(body.password),
        "role": body.role.value,
        "disabled": False,
        "created_at": now_iso(),
    }
    res = await db.users.insert_one(doc)
    doc["_id"] = res.inserted_id
    return user_public(doc)


@api.put("/users/{user_id}", response_model=UserOut)
async def update_user(user_id: str, body: UserUpdate, admin: AdminOnly):
    if not ObjectId.is_valid(user_id):
        raise HTTPException(status_code=404, detail="User not found")
    update = {}
    if body.email is not None:
        new_email = str(body.email).lower().strip()
        existing = await db.users.find_one({"email": new_email, "_id": {"$ne": ObjectId(user_id)}})
        if existing:
            raise HTTPException(status_code=409, detail="Email already exists")
        update["email"] = new_email
    if body.name is not None:
        update["name"] = body.name
    if body.role is not None:
        update["role"] = body.role.value
    if body.disabled is not None:
        update["disabled"] = body.disabled
        if body.disabled is False:
            update["pending"] = False  # approving a pending signup
    if body.password:
        update["password_hash"] = password_hash.hash(body.password)
    if update:
        await db.users.update_one({"_id": ObjectId(user_id)}, {"$set": update})
    doc = await db.users.find_one({"_id": ObjectId(user_id)})
    if not doc:
        raise HTTPException(status_code=404, detail="User not found")
    return user_public(doc)


@api.delete("/users/{user_id}")
async def delete_user(user_id: str, admin: AdminOnly):
    if str(admin["_id"]) == user_id:
        raise HTTPException(status_code=400, detail="You cannot delete your own account")
    await db.users.update_one({"_id": ObjectId(user_id)}, {"$set": {"disabled": True}})
    return {"ok": True}


# ---------------------------------------------------------------------------
# Products
# ---------------------------------------------------------------------------
def _suggest_product_category(name: str) -> str:
    """Conservative name-based first-pass category; staff can always override it."""
    value = str(name or "").casefold()
    rules = [
        ("Gloves & PPE", ("glove", "mask", "gown", "cap", "shoe cover", "apron", "face shield", "ppe")),
        ("Syringes & Needles", ("syringe", "needle", "insulin")),
        ("IV & Infusion", ("iv set", "infusion", "drip set", "blood set", "extension line", "three way", "3 way", "iv cannula", "scalp vein", "n/s", "r/l", "normal saline", "ringer lactate", "ringer's lactate", "nss")),
        ("Catheters & Tubes", ("catheter", "foley", "feeding tube", "ryle", "endotracheal", "suction tube", "nasogastric", "drain tube")),
        ("Dressings & Wound Care", ("gauze", "dressing", "bandage", "cotton", "abdominal pad", "adhesive tape", "micropore", "plaster", "swab")),
        ("Sutures & Surgical Consumables", ("suture", "vicryl", "prolene", "silk", "catgut", "monocryl", "staple", "skin stapler")),
        ("Orthopaedic & Implants", ("bone plate", "locking plate", "recon plate", "dcp", "lcp", "t-plate", "l-plate", "screw", "intramedullary nail", "interlocking nail", "k wire", "k-wire", "external fixator", "prosthesis", "implant", "orthopedic", "orthopaedic", "cast", "crutch", "brace")),
        ("Surgical Instruments", ("forceps", "scissor", "scissors", "retractor", "clamp", "mosquito", "needle holder", "speculum", "dilator", "probe", "blade", "instrument")),
        ("Anaesthesia & Respiratory", ("oxygen", "ambu", "nebulizer", "breathing circuit", "laryngoscope", "airway", "anesthesia", "anaesthesia")),
        ("Laboratory & Diagnostics", ("test kit", "test strip", "reagent", "vacutainer", "blood collection", "urine", "centrifuge", "slide", "lab ", "diagnostic", "glucometer", "thermometer", "bp apparatus", "stethoscope")),
        ("Disposables & General Supplies", ("disposable", "kidney tray", "urinal", "bed pan", "specimen", "container", "linen", "mattress")),
    ]
    for category, keywords in rules:
        if any(keyword in value for keyword in keywords):
            return category
    return "General Surgical Supplies"


def product_public(d: dict) -> ProductOut:
    return ProductOut(
        id=oid(d["_id"]), name=d["name"], barcode=d.get("barcode", ""),
        category=d.get("category", ""),
        purchase_price=max(0.0, float(d.get("purchase_price", 0) or 0)),
        sale_price=max(0.0, float(d.get("sale_price", 0) or 0)),
        low_stock_threshold=max(0.0, float(d.get("low_stock_threshold", 5) or 0)),
        expiry_date=d.get("expiry_date"),
        cost_layers=[
            {"quantity": round(float(x.get("quantity", 0) or 0), 8), "unit_cost": round(float(x.get("unit_cost", 0) or 0), 8), "purchase_id": x.get("purchase_id"), "batch_number": x.get("batch_number", ""), "expiry_date": x.get("expiry_date"), "non_expiring": bool(x.get("non_expiring", False)),
              **({"cost_unverified": True, "cost_issue": x.get("cost_issue") or "unverified_cost"} if x.get("cost_unverified") else {})}
            for x in (d.get("cost_layers") or []) if float(x.get("quantity", 0) or 0) > 1e-9
        ],
        # Negative quantity is valid only for an explicit forced sale; keep it visible so inventory shows the real deficit.
        quantity=float(d.get("quantity", 0) or 0),
        created_at=d.get("created_at", ""), updated_at=d.get("updated_at", ""),
    )


@api.get("/products", response_model=List[ProductOut])
async def list_products(_: AnyUser):
    docs = await db.products.find({"deleted": {"$ne": True}}).sort("name", 1).to_list(None)
    # Lazy one-time migration for legacy products; preserve manually chosen categories.
    for doc in docs:
        if not str(doc.get("category") or "").strip():
            category = _suggest_product_category(doc.get("name", ""))
            await db.products.update_one({"_id": doc["_id"]}, {"$set": {"category": category}})
            doc["category"] = category
    return [product_public(d) for d in docs]


@api.get("/products/lookup", response_model=Optional[ProductOut])
async def lookup_product(_: AnyUser, barcode: str):
    code = barcode.strip()
    if not code:
        return None
    doc = await db.products.find_one({"barcode": code, "deleted": {"$ne": True}})
    return product_public(doc) if doc else None


@api.post("/products", response_model=ProductOut, status_code=201)
async def create_product(body: ProductIn, _: Staff):
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Product name is required")
    if any(float(v) < 0 for v in (body.purchase_price, body.sale_price, body.low_stock_threshold)):
        raise HTTPException(status_code=400, detail="Product prices and stock threshold cannot be negative")
    barcode = body.barcode.strip()
    # Trash restore: the record carries its original id. Product delete is
    # a soft delete, so the original doc still holds the exact quantity
    # and FIFO lots and all history points at this id. Un-delete it
    # instead of creating a new product at quantity 0 (which zeroed the
    # restored stock, e.g. deleted at 38 units restored as 0, and
    # orphaned purchase/sales history under the old id).
    if body.id and ObjectId.is_valid(body.id):
        existing = await db.products.find_one({"_id": ObjectId(body.id)})
        if existing:
            if existing.get("deleted"):
                await db.products.update_one(
                    {"_id": ObjectId(body.id)},
                    {"$set": {"deleted": False, "updated_at": now_iso()}},
                )
                existing["deleted"] = False
            return product_public(existing)
    duplicate = await db.products.find_one({
        "$or": [
            {"name": {"$regex": f"^{re.escape(name)}$", "$options": "i"}},
            *([{"barcode": barcode}] if barcode else []),
        ],
        "deleted": {"$ne": True},
    })
    if duplicate:
        return product_public(duplicate)
    ts = now_iso()
    doc = body.model_dump(exclude={"id", "quantity", "cost_layers"})
    doc.update({"name": name, "barcode": barcode, "category": body.category.strip() or _suggest_product_category(name), "quantity": 0.0, "deleted": False, "created_at": ts, "updated_at": ts})
    res = await db.products.insert_one(doc)
    doc["_id"] = res.inserted_id
    return product_public(doc)


@api.put("/products/{product_id}", response_model=ProductOut)
async def update_product(product_id: str, body: ProductIn, _: Staff):
    if not ObjectId.is_valid(product_id):
        raise HTTPException(status_code=404, detail="Product not found")
    existing = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
    if not existing:
        raise HTTPException(status_code=404, detail="Product not found")
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Product name is required")
    if any(float(v) < 0 for v in (body.purchase_price, body.sale_price, body.low_stock_threshold)):
        raise HTTPException(status_code=400, detail="Product prices and stock threshold cannot be negative")
    barcode = body.barcode.strip()
    if barcode:
        duplicate = await db.products.find_one({"barcode": barcode, "deleted": {"$ne": True}})
        if duplicate and str(duplicate.get("_id")) != product_id:
            raise HTTPException(status_code=409, detail="A product with this barcode already exists")
    update = body.model_dump(exclude={"id", "quantity", "cost_layers"})
    update.update({"name": name, "barcode": barcode, "category": body.category.strip() or _suggest_product_category(name), "updated_at": now_iso()})
    # Never overwrite quantity while editing product master data.
    await db.products.update_one({"_id": ObjectId(product_id)}, {"$set": update})
    doc = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
    return product_public(doc)


@api.delete("/products/{product_id}")
async def delete_product(product_id: str, _: AdminOnly):
    if not ObjectId.is_valid(product_id):
        raise HTTPException(status_code=404, detail="Product not found")
    product = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
    if not product:
        raise HTTPException(status_code=404, detail="Product not found")
    await db.products.update_one(
        {"_id": ObjectId(product_id)}, {"$set": {"deleted": True, "updated_at": now_iso()}}
    )
    return {"ok": True}


def _normalize_stock_accounting(
    target: str,
    net_profit_amount: float,
    remaining_balance_amount: float,
) -> tuple[str, float, float]:
    """Enforce one-field routing; Both/Split are the only multi-field choices."""
    allowed = ("none", "inventory_only", "split_50_50", "net_profit", "remaining_balance", "both", "net_profit_to_remaining_balance")
    selected = target if target in allowed else "none"
    net_amount = money_round(float(net_profit_amount or 0))
    balance_amount = money_round(float(remaining_balance_amount or 0))
    if selected == "net_profit":
        return selected, net_amount, 0.0
    if selected == "remaining_balance":
        return selected, 0.0, balance_amount
    if selected in ("both", "split_50_50", "net_profit_to_remaining_balance"):
        return selected, net_amount, balance_amount
    return selected, 0.0, 0.0


@api.get("/stock-movements")
async def list_stock_movements(_: Staff, product_id: Optional[str] = None):
    products = await db.products.find({}).to_list(None)
    product_names = {str(row["_id"]): str(row.get("name", "")) for row in products}
    movements = []

    def add(pid, delta, movement_type, reference="", created_at="", user_name="", note="", batch_number="", expiry_date="", non_expiring=False, cost_unverified=False, cost_issue=""):
        pid = str(pid or "")
        if not pid or (product_id and pid != product_id) or abs(float(delta or 0)) < 1e-9:
            return
        movements.append({
            "id": f"{movement_type}:{reference}:{pid}:{len(movements)}",
            "product_id": pid,
            "product_name": product_names.get(pid, "Item"),
            "movement_type": movement_type,
            "quantity_delta": round(float(delta), 4),
            "reference": str(reference or ""),
            "created_at": str(created_at or ""),
            "user_name": str(user_name or ""),
            "note": str(note or ""),
            "batch_number": str(batch_number or ""),
            "expiry_date": str(expiry_date or ""),
            "non_expiring": bool(non_expiring),
            "cost_unverified": bool(cost_unverified),
            "cost_issue": str(cost_issue or ""),
        })

    purchases = await db.purchases.find({"deleted": {"$ne": True}}).to_list(None)
    purchase_by_id = {str(row.get("_id")): row for row in purchases}
    for purchase in purchases:
        for item in purchase.get("items", []):
            add(item.get("product_id"), item.get("quantity", 0), "purchase", purchase.get("ref_no"), purchase.get("created_at"), purchase.get("user_name"), "Stock received", item.get("batch_number"), item.get("expiry_date"), item.get("non_expiring", False))

    sales = await db.sales.find({"deleted": {"$ne": True}}).to_list(None)
    for sale in sales:
        for item in sale.get("items", []):
            lots = item.get("cost_layers_used") or [{"quantity": item.get("quantity", 0)}]
            for lot in lots:
                add(item.get("product_id"), -float(lot.get("quantity", 0) or 0), "sale", sale.get("invoice_no"), sale.get("created_at"), sale.get("cashier_name"), "Stock sold", lot.get("batch_number"), lot.get("expiry_date"), lot.get("non_expiring", False), lot.get("cost_unverified", False), lot.get("cost_issue"))

    returns = await db.returns.find({"deleted": {"$ne": True}}).to_list(None)
    for row in returns:
        for item in row.get("items", []):
            lots = item.get("cost_layers_used") or [{"quantity": item.get("quantity", 0)}]
            for lot in lots:
                add(item.get("product_id"), lot.get("quantity", 0), "customer_return", row.get("ref_no") or row.get("sale_id"), row.get("created_at"), row.get("user_name"), row.get("reason", "Customer return"), lot.get("batch_number"), lot.get("expiry_date"), lot.get("non_expiring", False), lot.get("cost_unverified", False), lot.get("cost_issue"))

    purchase_returns = await db.purchase_returns.find({"deleted": {"$ne": True}}).to_list(None)
    for row in purchase_returns:
        purchase = purchase_by_id.get(str(row.get("purchase_id")), {})
        for item in row.get("items", []):
            add(item.get("product_id"), -float(item.get("quantity", 0) or 0), "supplier_return", purchase.get("ref_no"), row.get("created_at"), row.get("user_name"), row.get("reason", "Supplier return"), item.get("batch_number"), item.get("expiry_date"), item.get("non_expiring", False))

    adjustments = await db.inventory_adjustments.find({"deleted": {"$ne": True}}).to_list(None)
    for row in adjustments:
        add(row.get("product_id"), row.get("delta", 0), row.get("adjustment_type", "adjustment"), row.get("id") or str(row.get("_id")), row.get("created_at"), row.get("user_name"), row.get("reason", ""))

    transfers = await db.stock_transfers.find({"deleted": {"$ne": True}}).to_list(None)
    for row in transfers:
        ref = str(row.get("_id") or "")
        add(row.get("from_product_id"), -float(row.get("quantity", 0) or 0), "stock_transfer_out", ref, row.get("created_at"), row.get("user_name"), row.get("reason", "Product transfer"))
        add(row.get("to_product_id"), float(row.get("quantity", 0) or 0), "stock_transfer_in", ref, row.get("created_at"), row.get("user_name"), row.get("reason", "Product transfer"))

    movements.sort(key=lambda row: row.get("created_at", ""), reverse=True)
    return movements


@api.get("/inventory-adjustments")
async def list_inventory_adjustments(_: Staff):
    rows = await db.inventory_adjustments.find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    return [{
        "id": oid(row["_id"]), "product_id": row.get("product_id", ""), "product_name": row.get("product_name", ""), "delta": row.get("delta", 0),
        "reason": row.get("reason", ""), "adjustment_type": row.get("adjustment_type", "adjustment"),
        "date": _adjustment_date_str(row), "loss_cost": row.get("loss_cost", 0),
        "cost_layers_used": row.get("cost_layers_used", []),
        "net_profit_adjustment": row.get("net_profit_adjustment", 0),
        "remaining_balance_adjustment": row.get("remaining_balance_adjustment", 0),
        "gross_profit_adjustment": row.get("gross_profit_adjustment", 0),
        "accounting_target": row.get("accounting_target", "none"),
        "client_id": row.get("client_id"), "user_name": row.get("user_name", ""), "created_at": row.get("created_at", ""),
        "edited_at": row.get("edited_at", ""),
    } for row in rows]


@api.post("/inventory-adjustments")
async def create_inventory_adjustment(body: InventoryAdjustmentIn, user: Staff):
    if not ObjectId.is_valid(body.product_id):
        raise HTTPException(status_code=404, detail="Product not found")
    delta = float(body.delta)
    if abs(delta) < 1e-9:
        raise HTTPException(status_code=400, detail="Adjustment quantity cannot be zero")
    if body.adjustment_type == "lost_product" and delta >= 0:
        raise HTTPException(status_code=400, detail="Lost product quantity must reduce stock")
    if body.adjustment_type == "profit_product" and delta <= 0:
        raise HTTPException(status_code=400, detail="Profit product quantity must increase stock")
    product = await db.products.find_one({"_id": ObjectId(body.product_id), "deleted": {"$ne": True}})
    if not product:
        raise HTTPException(status_code=404, detail="Product not found")
    # Queue replay can retry after a network timeout. A stable client_id makes
    # lost-product writes idempotent so stock is never deducted twice.
    if body.client_id:
        existing_adjustment = await db.inventory_adjustments.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_adjustment:
            existing_adjustment["id"] = oid(existing_adjustment["_id"])
            return {"ok": True, "adjustment": {k: existing_adjustment.get(k) for k in ("id", "product_id", "product_name", "delta", "reason", "adjustment_type", "date", "loss_cost", "cost_layers_used", "net_profit_adjustment", "remaining_balance_adjustment", "gross_profit_adjustment", "accounting_target", "client_id", "user_name", "created_at", "edited_at")},
                    "product": product_public(product)}
    current = float(product.get("quantity", 0) or 0)
    # Negative stock stays negative (user rule). A queued/offline adjustment
    # valid when entered must apply its exact signed delta even if another
    # sale synced first; UI entry guards still stop deliberate over-entry.
    layers = await _ensure_cost_layers(product)
    loss_cost = 0.0
    cost_layers_used = []
    if delta < 0:
        layers, loss_cost, cost_layers_used = _consume_cost_layers_with_breakdown(
            layers, -delta, float(product.get("purchase_price", 0) or 0)
        )
    else:
        unit_cost = max(0.0, float(body.loss_cost or 0) / delta) if body.loss_cost > 0 else max(0.0, float(product.get("purchase_price", 0) or 0))
        # Added stock covering negative stock settles pending cost first.
        allocation_key = f"adjustment:{body.client_id}" if body.client_id else None
        residual = await _allocate_stock_in(body.product_id, delta, unit_cost, allocation_key)
        layers = _append_cost_layer(layers, residual, unit_cost, None)
        loss_cost = money_round(delta * unit_cost)
    next_qty = current + delta
    ts = now_iso()
    await db.products.update_one({"_id": ObjectId(body.product_id)}, {"$set": {
        "quantity": round(next_qty, 8), "cost_layers": layers, "updated_at": ts
    }})
    target_name, net_adjustment, balance_adjustment = _normalize_stock_accounting(
        body.accounting_target,
        body.net_profit_adjustment,
        body.remaining_balance_adjustment,
    )
    row = {
        "product_id": body.product_id, "product_name": product.get("name", ""), "delta": delta, "reason": body.reason.strip(),
        "adjustment_type": body.adjustment_type, "date": normalize_transaction_date(body.date),
        "loss_cost": money_round(loss_cost),
        "cost_layers_used": cost_layers_used,
        # None and inventory-only are strictly stock valuation/quantity changes.
        "net_profit_adjustment": net_adjustment,
        "remaining_balance_adjustment": balance_adjustment,
        # Stock adjustments never rewrite Gross Profit; only the two explicit
        # finance adjustment fields above can affect their selected destinations.
        "gross_profit_adjustment": 0.0,
        "accounting_target": target_name,
        "client_id": body.client_id,
        "user_id": oid(user["_id"]), "user_name": user.get("name", ""), "created_at": ts, "deleted": False,
    }
    result = await db.inventory_adjustments.insert_one(row)
    row["id"] = oid(result.inserted_id)
    return {"ok": True, "adjustment": {k: row[k] for k in ("id", "product_id", "product_name", "delta", "reason", "adjustment_type", "date", "loss_cost", "cost_layers_used", "net_profit_adjustment", "remaining_balance_adjustment", "gross_profit_adjustment", "accounting_target", "client_id", "user_name", "created_at")},
            "product": product_public({**product, "quantity": next_qty, "cost_layers": layers, "updated_at": ts})}


async def _reversed_inventory_adjustment_state(row: dict, product: dict) -> tuple[float, list]:
    """Calculate reversal in memory. Do not mutate inventory until replacement validation succeeds."""
    delta = float(row.get("delta", 0) or 0)
    qty = abs(delta)
    current = float(product.get("quantity", 0) or 0)
    layers = await _ensure_cost_layers(product)
    if delta < 0:
        used_layers = row.get("cost_layers_used") or []
        if used_layers:
            for used in used_layers:
                layers = _append_cost_layer(
                    layers,
                    float(used.get("quantity", 0) or 0),
                    float(used.get("unit_cost", 0) or 0),
                    used.get("purchase_id"),
                    used.get("batch_number", ""),
                    used.get("expiry_date"),
                )
        else:
            # Older loss records did not retain FIFO composition.
            unit_cost = float(row.get("loss_cost", 0) or 0) / qty if qty > 1e-9 else float(product.get("purchase_price", 0) or 0)
            layers = _append_cost_layer(layers, qty, unit_cost, None)
        next_qty = current + qty
    elif delta > 0:
        # Reversing +3 at stock -5 must give -8 so history still equals
        # stock; blocking/clamping would hide the negative balance.
        unit_cost = float(row.get("loss_cost", 0) or 0) / qty if qty > 1e-9 else float(product.get("purchase_price", 0) or 0)
        layers, _ = await _consume_cost_layers_matching(layers, qty, unit_cost)
        next_qty = current - qty
    else:
        raise HTTPException(status_code=400, detail="Invalid zero-quantity stock adjustment")
    return round(next_qty, 8), layers


async def _reverse_inventory_adjustment_row(row: dict) -> None:
    pid = str(row.get("product_id") or "")
    if not ObjectId.is_valid(pid):
        raise HTTPException(status_code=400, detail="Invalid product on adjustment")
    product = await db.products.find_one({"_id": ObjectId(pid), "deleted": {"$ne": True}})
    if not product:
        raise HTTPException(status_code=404, detail="Product for this adjustment was not found")
    next_qty, layers = await _reversed_inventory_adjustment_state(row, product)
    await db.products.update_one(
        {"_id": ObjectId(pid)},
        {"$set": {"quantity": next_qty, "cost_layers": layers, "updated_at": now_iso()}},
    )


@api.delete("/inventory-adjustments/{adjustment_id}")
async def reverse_inventory_adjustment(adjustment_id: str, _: AdminOnly):
    if not ObjectId.is_valid(adjustment_id):
        raise HTTPException(status_code=404, detail="Adjustment not found")
    row = await db.inventory_adjustments.find_one({"_id": ObjectId(adjustment_id), "deleted": {"$ne": True}})
    if not row:
        raise HTTPException(status_code=404, detail="Adjustment not found")
    await _reverse_inventory_adjustment_row(row)
    await db.inventory_adjustments.update_one({"_id": ObjectId(adjustment_id)}, {"$set": {"deleted": True, "reversed_at": now_iso(), "reversed_by": _.get("name", "")}})
    return {"ok": True, "reversed": True}


@api.put("/inventory-adjustments/{adjustment_id}")
async def edit_inventory_adjustment(adjustment_id: str, body: InventoryAdjustmentIn, _: AdminOnly):
    if not ObjectId.is_valid(adjustment_id):
        raise HTTPException(status_code=404, detail="Adjustment not found")
    old = await db.inventory_adjustments.find_one({"_id": ObjectId(adjustment_id), "deleted": {"$ne": True}})
    if not old:
        raise HTTPException(status_code=404, detail="Adjustment not found")
    if not ObjectId.is_valid(body.product_id) or abs(float(body.delta)) < 1e-9:
        raise HTTPException(status_code=400, detail="Select a product and non-zero quantity")
    if body.adjustment_type != old.get("adjustment_type"):
        raise HTTPException(status_code=400, detail="An adjustment must be edited from its original type")
    if body.adjustment_type == "lost_product" and body.delta >= 0:
        raise HTTPException(status_code=400, detail="Lost product quantity must reduce stock")
    if body.adjustment_type == "profit_product" and body.delta <= 0:
        raise HTTPException(status_code=400, detail="Profit product quantity must increase stock")

    old_pid = str(old.get("product_id") or "")
    new_pid = str(body.product_id)
    old_product = await db.products.find_one({"_id": ObjectId(old_pid), "deleted": {"$ne": True}}) if ObjectId.is_valid(old_pid) else None
    if not old_product:
        raise HTTPException(status_code=404, detail="Product for this adjustment was not found")

    # A reason/date/accounting-only edit must never reverse and re-add stock.
    # This also allows editing metadata on an entry whose units have since been sold.
    old_delta = float(old.get("delta", 0) or 0)
    if old_pid == new_pid and abs(old_delta - float(body.delta)) <= 1e-9:
        target_name, net_adjustment, balance_adjustment = _normalize_stock_accounting(
            body.accounting_target,
            body.net_profit_adjustment,
            body.remaining_balance_adjustment,
        )
        cost = money_round(float(old.get("loss_cost", 0) or 0))
        gross_adjustment = 0.0
        await db.inventory_adjustments.update_one(
            {"_id": ObjectId(adjustment_id)},
            {"$set": {
                "reason": body.reason.strip(),
                "date": normalize_transaction_date(body.date, old.get("date") or old.get("created_at")),
                "net_profit_adjustment": net_adjustment,
                "remaining_balance_adjustment": balance_adjustment,
                "gross_profit_adjustment": gross_adjustment,
                "accounting_target": target_name,
                "edited_at": now_iso(),
                "edited_by": _.get("name", ""),
            }},
        )
        fresh = await db.inventory_adjustments.find_one({"_id": ObjectId(adjustment_id)})
        return {"ok": True, "adjustment": {
            "id": oid(fresh["_id"]),
            "product_id": fresh["product_id"],
            "product_name": fresh.get("product_name", ""),
            "delta": fresh["delta"],
            "reason": fresh["reason"],
            "adjustment_type": fresh["adjustment_type"],
            "date": fresh["date"],
            "loss_cost": fresh["loss_cost"],
            "cost_layers_used": fresh.get("cost_layers_used", []),
            "net_profit_adjustment": fresh.get("net_profit_adjustment", 0),
            "remaining_balance_adjustment": fresh.get("remaining_balance_adjustment", 0),
            "gross_profit_adjustment": fresh.get("gross_profit_adjustment", 0),
            "accounting_target": fresh.get("accounting_target", "none"),
            "client_id": fresh.get("client_id"),
            "user_name": fresh.get("user_name", ""),
            "created_at": fresh.get("created_at", ""),
        "edited_at": fresh.get("edited_at", ""),
        }}

    # First calculate the old entry's reversal without writing it. If the new
    # quantity is invalid, the original stock and adjustment record stay intact.
    restored_old_qty, restored_old_layers = await _reversed_inventory_adjustment_state(old, old_product)
    same_product = old_pid == new_pid
    if same_product:
        target = old_product
        base_qty = restored_old_qty
        base_layers = restored_old_layers
    else:
        target = await db.products.find_one({"_id": ObjectId(new_pid), "deleted": {"$ne": True}})
        if not target:
            raise HTTPException(status_code=404, detail="Product not found")
        base_qty = float(target.get("quantity", 0) or 0)
        base_layers = await _ensure_cost_layers(target)

    delta = float(body.delta)
    # Exact signed delta even into/through negative stock (see create).

    # Build the replacement adjustment entirely in memory.
    cost_layers_used = []
    if delta < 0:
        next_layers, cost, cost_layers_used = _consume_cost_layers_with_breakdown(
            base_layers, -delta, float(target.get("purchase_price", 0) or 0)
        )
    else:
        # Editing an existing added-stock entry keeps its original unit-cost
        # basis. It must not re-value the existing lot from the already-adjusted
        # live inventory, which previously caused repeated edits to inflate or
        # distort inventory value.
        old_delta = float(old.get("delta", 0) or 0)
        if same_product and old_delta > 0:
            old_qty = abs(old_delta)
            unit_cost = max(0.0, float(old.get("loss_cost", 0) or 0) / old_qty) if old_qty > 1e-9 else 0.0
            cost = money_round(delta * unit_cost)
        else:
            cost = max(0.0, float(body.loss_cost or 0))
            unit_cost = cost / delta if cost > 0 else max(0.0, float(target.get("purchase_price", 0) or 0))
            cost = money_round(delta * unit_cost)
        next_layers = _append_cost_layer(base_layers, delta, unit_cost, None)

    next_qty = round(base_qty + delta, 8)
    next_layers = [
        {"quantity": round(float(layer.get("quantity", 0) or 0), 8),
         "unit_cost": round(float(layer.get("unit_cost", 0) or 0), 8),
         "purchase_id": layer.get("purchase_id"),
         "batch_number": layer.get("batch_number", ""),
         "expiry_date": layer.get("expiry_date"), "non_expiring": bool(layer.get("non_expiring", False)),
          **({"cost_unverified": True, "cost_issue": layer.get("cost_issue") or "unverified_cost"} if layer.get("cost_unverified") else {})}
        for layer in next_layers if float(layer.get("quantity", 0) or 0) > 1e-9
    ]

    target_name, net_adjustment, balance_adjustment = _normalize_stock_accounting(
        body.accounting_target,
        body.net_profit_adjustment,
        body.remaining_balance_adjustment,
    )
    gross_adjustment = 0.0
    now = now_iso()

    # Inventory writes happen only after all validation and calculations pass.
    # If either product write fails, restore the original quantities and lots.
    try:
        if not same_product:
            await db.products.update_one(
                {"_id": ObjectId(old_pid)},
                {"$set": {"quantity": restored_old_qty, "cost_layers": restored_old_layers, "updated_at": now}},
            )
        await db.products.update_one(
            {"_id": ObjectId(new_pid)},
            {"$set": {"quantity": next_qty, "cost_layers": next_layers, "updated_at": now}},
        )
        update = {
            "product_id": new_pid,
            "product_name": target.get("name", ""),
            "delta": delta,
            "reason": body.reason.strip(),
            "adjustment_type": body.adjustment_type,
            "date": normalize_transaction_date(body.date, old.get("date") or old.get("created_at")),
            "loss_cost": money_round(cost),
            "cost_layers_used": cost_layers_used,
            "net_profit_adjustment": net_adjustment,
            "remaining_balance_adjustment": balance_adjustment,
            "gross_profit_adjustment": gross_adjustment,
            "accounting_target": target_name,
            "edited_at": now,
            "edited_by": _.get("name", ""),
        }
        # The update retains the original Mongo ID and client_id.
        await db.inventory_adjustments.update_one({"_id": ObjectId(adjustment_id)}, {"$set": update})
    except Exception:
        # Restore product snapshots so a failed edit never leaves a half-applied transfer.
        await db.products.update_one(
            {"_id": ObjectId(old_pid)},
            {"$set": {"quantity": float(old_product.get("quantity", 0) or 0),
                      "cost_layers": old_product.get("cost_layers", []),
                      "updated_at": old_product.get("updated_at", now)}},
        )
        if not same_product:
            await db.products.update_one(
                {"_id": ObjectId(new_pid)},
                {"$set": {"quantity": float(target.get("quantity", 0) or 0),
                          "cost_layers": target.get("cost_layers", []),
                          "updated_at": target.get("updated_at", now)}},
            )
        raise

    # Keep the same database ID and client_id. An edit replaces one record; it
    # never creates a second adjustment/ledger row.
    fresh = await db.inventory_adjustments.find_one({"_id": ObjectId(adjustment_id)})
    return {"ok": True, "adjustment": {
        "id": oid(fresh["_id"]),
        "product_id": fresh["product_id"],
        "product_name": fresh.get("product_name", ""),
        "delta": fresh["delta"],
        "reason": fresh["reason"],
        "adjustment_type": fresh["adjustment_type"],
        "date": fresh["date"],
        "loss_cost": fresh["loss_cost"],
        "cost_layers_used": fresh.get("cost_layers_used", []),
        "net_profit_adjustment": fresh.get("net_profit_adjustment", 0),
        "remaining_balance_adjustment": fresh.get("remaining_balance_adjustment", 0),
        "gross_profit_adjustment": fresh.get("gross_profit_adjustment", 0),
        "accounting_target": fresh.get("accounting_target", "none"),
        "client_id": fresh.get("client_id"),
        "user_name": fresh.get("user_name", ""),
        "created_at": fresh.get("created_at", ""),
            "edited_at": fresh.get("edited_at", ""),
    }}


@api.post("/stock-transfers")
async def create_stock_transfer(body: StockTransferIn, user: Staff):
    if body.client_id:
        existing_transfer = await db.stock_transfers.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_transfer:
            return {"ok": True, "quantity": float(existing_transfer.get("quantity", 0) or 0)}
    if not ObjectId.is_valid(body.from_product_id) or not ObjectId.is_valid(body.to_product_id):
        raise HTTPException(status_code=404, detail="Product not found")
    if body.from_product_id == body.to_product_id:
        raise HTTPException(status_code=400, detail="Source and destination must be different products")
    source = await db.products.find_one({"_id": ObjectId(body.from_product_id), "deleted": {"$ne": True}})
    target = await db.products.find_one({"_id": ObjectId(body.to_product_id), "deleted": {"$ne": True}})
    if not source or not target:
        raise HTTPException(status_code=404, detail="Source or destination product not found")
    qty = float(body.quantity)
    source_layers = await _ensure_cost_layers(source)
    target_layers = await _ensure_cost_layers(target)
    if qty > float(source.get("quantity", 0) or 0) + 1e-9:
        raise HTTPException(status_code=400, detail="Transfer quantity exceeds available stock")
    remaining = qty
    moved_layers = []
    kept_layers = []
    # Iterate by index (not list.index): duplicate lots can have identical
    # values and list.index would then resume from the wrong lot.
    for index, layer in enumerate(source_layers):
        q = max(0.0, float(layer.get("quantity", 0) or 0))
        take = min(q, remaining)
        if take > 1e-9:
            moved_layers.append({**layer, "quantity": take, "purchase_id": None})
            remaining -= take
        left = q - take
        if left > 1e-9:
            kept_layers.append({**layer, "quantity": left})
        if remaining <= 1e-9:
            kept_layers.extend(source_layers[index + 1:])
            break
    if remaining > 1e-9:
        # Stock quantity is authoritative for legacy records with damaged or
        # incomplete lots. Preserve the transfer instead of blocking it, and
        # account for missing units at the product's current recorded cost.
        fallback_cost = max(0.0, float(source.get("purchase_price", 0) or 0))
        moved_layers.append({"quantity": remaining, "unit_cost": fallback_cost, "purchase_id": None})
        remaining = 0.0
    # Ensure the source's remaining layers still reconcile to its remaining
    # stock quantity even when the old record had missing cost-layer units.
    source_remaining_qty = max(0.0, float(source.get("quantity", 0) or 0) - qty)
    layered_remaining = sum(max(0.0, float(x.get("quantity", 0) or 0)) for x in kept_layers)
    if layered_remaining + 1e-9 < source_remaining_qty:
        kept_layers = _append_cost_layer(
            kept_layers, source_remaining_qty - layered_remaining,
            max(0.0, float(source.get("purchase_price", 0) or 0)), None
        )
    elif layered_remaining > source_remaining_qty + 1e-9:
        trimmed = []
        left_to_keep = source_remaining_qty
        for layer in reversed(kept_layers):
            take = min(max(0.0, float(layer.get("quantity", 0) or 0)), left_to_keep)
            if take > 1e-9:
                trimmed.append({**layer, "quantity": take})
                left_to_keep -= take
        kept_layers = list(reversed(trimmed))
    ts = now_iso()
    await db.products.update_one({"_id": ObjectId(source["_id"])}, {"$set": {
        "quantity": round(float(source.get("quantity", 0)) - qty, 8), "cost_layers": kept_layers, "updated_at": ts
    }})
    # Transfer-in covering negative target stock settles pending cost.
    residual_layers = []
    for layer in moved_layers:
        residual = await _allocate_stock_in(
            body.to_product_id, float(layer.get("quantity", 0) or 0),
            float(layer.get("unit_cost", 0) or 0), f"transfer:{body.client_id}" if body.client_id else None,
            layer.get("batch_number", ""), layer.get("expiry_date"), layer.get("non_expiring", False),
        )
        if residual > 1e-9:
            residual_layers.append({**layer, "quantity": residual})
    await db.products.update_one({"_id": ObjectId(target["_id"])}, {"$set": {
        "quantity": round(float(target.get("quantity", 0)) + qty, 8), "cost_layers": [*target_layers, *residual_layers], "updated_at": ts
    }})
    await db.stock_transfers.insert_one({
        "from_product_id": body.from_product_id, "to_product_id": body.to_product_id, "quantity": qty, "client_id": body.client_id,
        "reason": body.reason.strip(), "user_id": oid(user["_id"]), "user_name": user.get("name", ""),
        "created_at": ts, "deleted": False,
    })
    return {"ok": True, "quantity": qty}


# ---------------------------------------------------------------------------
# Parties (suppliers + customers)
# ---------------------------------------------------------------------------
def party_public(d: dict, balance: float = 0.0) -> PartyOut:
    return PartyOut(
        id=oid(d["_id"]), name=d["name"], type=d["type"],
        phone=d.get("phone", ""), address=d.get("address", ""),
        created_at=d.get("created_at", ""), balance=money_round(balance),
    )


async def _party_balances() -> dict:
    """Compute each party balance from its ledger, not cached totals.
    Positive customer balance means the customer owes the store; negative means
    the store owes the customer. Positive adjustments reduce the balance and
    negative admin adjustments increase it. Cash receipts/payments are counted
    once here, separately from the sale total.
    """
    balances: dict = {}
    purchases = dedupe_rows(await db.purchases.find({"deleted": {"$ne": True}}).to_list(None))
    for p in purchases:
        sid = p.get("supplier_id")
        if sid:
            balances[sid] = balances.get(sid, 0.0) + p.get("total", 0)
    # Supplier returns reduce the amount still owed to the supplier.
    purchase_returns = dedupe_rows(await db.purchase_returns.find({"deleted": {"$ne": True}}).to_list(None))
    for r in purchase_returns:
        sid = r.get("supplier_id")
        if sid:
            balances[sid] = balances.get(sid, 0.0) - r.get("refund_total", 0)
    all_sales = dedupe_rows(await db.sales.find({"deleted": {"$ne": True}}).to_list(None))
    for s in all_sales:
        cid = s.get("customer_id")
        if not cid:
            continue
        if s.get("credit"):
            # Credit sales add the gross bill to the signed ledger. This also consumes
            # any existing negative customer credit; using amount_due here would
            # subtract that credit a second time.
            balances[cid] = balances.get(cid, 0.0) + float(s.get("total", 0) or 0)
        else:
            # Cash sales consume stored customer credit without inventing a cash receipt.
            balances[cid] = balances.get(cid, 0.0) + float(s.get("credit_applied", 0) or 0)
    # Customer returns reduce what the customer owes.
    sales_returns = dedupe_rows(await db.returns.find({"deleted": {"$ne": True}}).to_list(None))
    for r in sales_returns:
        cid = r.get("customer_id")
        if cid:
            balances[cid] = balances.get(cid, 0.0) - r.get("refund_total", 0)
    payments = dedupe_payments(await db.payments.find({"deleted": {"$ne": True}}).to_list(None))
    for pay in payments:
        pid = pay.get("party_id")
        if not pid:
            continue
        kind = pay.get("kind")
        # Canonical supplier kinds/aliases exactly as Remaining Balance
        # counts them: an alias payment that cut RB but not the supplier
        # balance left the amount showing as still owed, so the user
        # could pay it a second time and cut RB twice.
        if kind == "receive" or is_supplier_payment(pay):
            # Settling what is owed reduces the outstanding balance.
            settled = float(pay.get("amount", 0) or 0) + float(pay.get("adjustment", 0) or 0)
            balances[pid] = balances.get(pid, 0.0) - settled
        elif kind == "customer_refund" or is_supplier_refund(pay):
            # A cash refund clears the credit/receivable that a return created
            # (which had pushed the balance negative), moving it back toward 0.
            amt = float(pay.get("amount", 0) or 0)
            adjustment = float(pay.get("adjustment", 0) or 0)
            balances[pid] = balances.get(pid, 0.0) + amt - adjustment
    transfers = dedupe_rows(await db.customer_balance_transfers.find({"deleted": {"$ne": True}}).to_list(None))
    return apply_customer_balance_transfers(balances, transfers)


@api.get("/parties", response_model=List[PartyOut])
async def list_parties(_: AnyUser, type: Optional[PartyType] = None):
    q: dict = {"deleted": {"$ne": True}}
    if type:
        q["type"] = type.value
    docs = await db.parties.find(q).sort("name", 1).to_list(None)
    balances = await _party_balances()
    return [party_public(d, balances.get(oid(d["_id"]), 0.0)) for d in docs]


def _party_name_key(value: str) -> str:
    # Stable, human-friendly duplicate key: ignore case, spaces and punctuation.
    return re.sub(r"[^\w]+", "", (value or "").strip().casefold(), flags=re.UNICODE)

def _party_phone_key(value: str) -> str:
    return re.sub(r"\D+", "", value or "")

@api.post("/parties", status_code=201)
async def create_party(body: PartyIn, _: Staff):
    name = body.name.strip()
    phone = body.phone.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Party name is required")

    name_key = _party_name_key(name)
    phone_key = _party_phone_key(phone)

    # Server-side dedupe is mandatory because two phones/devices can sync the
    # same offline-created party. Never match an empty phone.
    existing_rows = await db.parties.find({
        "type": body.type.value,
        "deleted": {"$ne": True},
    }).to_list(None)
    for existing in existing_rows:
        existing_name_key = _party_name_key(str(existing.get("name", "")))
        existing_phone_key = _party_phone_key(str(existing.get("phone", "")))
        if (phone_key and existing_phone_key and phone_key == existing_phone_key) or (
            name_key and existing_name_key and name_key == existing_name_key
        ):
            return {**party_public(existing), "existing": True}

    doc = {
        "name": name,
        "type": body.type.value,
        "phone": phone,
        "address": body.address.strip(),
        "dedupe_name_key": name_key,
        "dedupe_phone_key": phone_key,
        "deleted": False,
        "created_at": now_iso(),
        "updated_at": now_iso(),
    }
    res = await db.parties.insert_one(doc)
    doc["_id"] = res.inserted_id
    return {**party_public(doc), "existing": False}


@api.put("/parties/{party_id}", response_model=PartyOut)
async def update_party(party_id: str, body: PartyIn, _: AdminOnly):
    if not ObjectId.is_valid(party_id):
        raise HTTPException(status_code=404, detail="Party not found")
    existing_party = await db.parties.find_one({"_id": ObjectId(party_id)})
    if existing_party and existing_party.get("type") != body.type.value:
        linked = await db.payments.find_one({"party_id": party_id, "deleted": {"$ne": True}})
        linked_purchase = await db.purchases.find_one({"supplier_id": party_id, "deleted": {"$ne": True}})
        linked_sale = await db.sales.find_one({"customer_id": party_id, "deleted": {"$ne": True}})
        if linked or linked_purchase or linked_sale:
            raise HTTPException(status_code=400, detail="Cannot change party type while payments or bills exist for this party")
    update = body.model_dump()
    update["type"] = body.type.value
    await db.parties.update_one({"_id": ObjectId(party_id)}, {"$set": update})
    doc = await db.parties.find_one({"_id": ObjectId(party_id)})
    return party_public(doc)


@api.delete("/parties/{party_id}")
async def delete_party(party_id: str, _: AdminOnly):
    await db.parties.update_one({"_id": ObjectId(party_id)}, {"$set": {"deleted": True}})
    return {"ok": True}


# ---------------------------------------------------------------------------
# Payments ledger (supplier "pay" / customer "receive")
# ---------------------------------------------------------------------------
def payment_public(d: dict) -> dict:
    return {
        "id": oid(d["_id"]),
        "party_id": d.get("party_id"),
        "party_name": d.get("party_name", ""),
        "party_type": d.get("party_type", ""),
        "kind": d.get("kind"),
        "amount": money_round(float(d.get("amount", 0) or 0)),
        "adjustment": d.get("adjustment", 0),
        "note": d.get("note", ""),
        "user_name": d.get("user_name", ""),
        "created_at": d.get("created_at"),
        "sale_id": d.get("sale_id"),
        "purchase_id": d.get("purchase_id"),
        "bill_ref": d.get("bill_ref", ""),
        "transaction_date": str(d.get("transaction_date") or d.get("created_at") or "")[:10],
        "client_id": d.get("client_id"),
    }


@api.get("/payments")
async def list_payments(_: Staff, party_id: Optional[str] = None):
    q: dict = {"deleted": {"$ne": True}}
    if party_id:
        q["party_id"] = party_id
    docs = await db.payments.find(q).sort("created_at", -1).to_list(None)
    return [payment_public(d) for d in docs]


async def _validate_bill_payment_link(
    body: PaymentIn,
    party: dict,
    exclude_payment_id: Optional[str] = None,
) -> str:
    if body.sale_id and body.purchase_id:
        raise HTTPException(status_code=400, detail="A payment can be allocated to only one bill")
    if not body.sale_id and not body.purchase_id:
        return ""
    if body.amount <= 0 or body.adjustment != 0:
        raise HTTPException(status_code=400, detail="Bill installments must be positive cash payments without an adjustment")

    if body.sale_id:
        if party.get("type") != PartyType.customer.value or body.kind != PaymentKind.receive:
            raise HTTPException(status_code=400, detail="Only customer receipts can be allocated to a sales bill")
        if not ObjectId.is_valid(body.sale_id):
            raise HTTPException(status_code=404, detail="Sales bill not found")
        bill = await db.sales.find_one({"_id": ObjectId(body.sale_id), "deleted": {"$ne": True}})
        if not bill or str(bill.get("customer_id") or "") != str(party["_id"]):
            raise HTTPException(status_code=404, detail="Sales bill does not belong to this customer")
        if not bill.get("credit"):
            raise HTTPException(status_code=400, detail="Only credit sales can receive bill-linked customer installments")
        sale_returns = await db.returns.find({"sale_id": body.sale_id, "deleted": {"$ne": True}}).to_list(None)
        returned_total = sum(float(row.get("refund_total", 0) or 0) for row in sale_returns)
        base_due = max(0.0, float(bill.get("amount_due", bill.get("total", 0)) or 0) - returned_total)
        ref = str(bill.get("invoice_no") or body.sale_id)
        linked = await db.payments.find({"sale_id": body.sale_id, "deleted": {"$ne": True}}).to_list(None)
    else:
        if party.get("type") != PartyType.supplier.value or body.kind != PaymentKind.pay:
            raise HTTPException(status_code=400, detail="Only supplier payments can be allocated to a purchase bill")
        if not ObjectId.is_valid(body.purchase_id):
            raise HTTPException(status_code=404, detail="Purchase bill not found")
        bill = await db.purchases.find_one({"_id": ObjectId(body.purchase_id), "deleted": {"$ne": True}})
        if not bill or str(bill.get("supplier_id") or "") != str(party["_id"]):
            raise HTTPException(status_code=404, detail="Purchase bill does not belong to this supplier")
        refunds = await db.purchase_returns.find({"purchase_id": body.purchase_id, "deleted": {"$ne": True}}).to_list(None)
        base_due = max(0.0, float(bill.get("total", 0) or 0) - sum(float(row.get("refund_total", 0) or 0) for row in refunds))
        ref = str(bill.get("ref_no") or body.purchase_id)
        linked = await db.payments.find({"purchase_id": body.purchase_id, "deleted": {"$ne": True}}).to_list(None)

    already_paid = sum(
        float(row.get("amount", 0) or 0)
        for row in linked
        if not exclude_payment_id or str(row.get("_id")) != exclude_payment_id
    )
    remaining = max(0.0, money_round(base_due - already_paid))
    if body.amount > remaining + 0.004:
        raise HTTPException(status_code=400, detail=f"Only {remaining:.2f} remains on bill {ref}")
    return ref


async def _linked_bill_payments(*, sale_id: Optional[str] = None, purchase_id: Optional[str] = None) -> list:
    """Payments allocated to one bill. Deleting/reassigning that bill while
    these exist strands them: Rs1,000 credit sale + Rs1,000 received, delete
    the sale and the customer balance becomes a phantom -Rs1,000 credit."""
    query: dict = {"deleted": {"$ne": True}}
    if sale_id:
        query["sale_id"] = sale_id
    if purchase_id:
        query["purchase_id"] = purchase_id
    if not sale_id and not purchase_id:
        return []
    return await db.payments.find(query).to_list(None)


def _linked_payments_total(rows: list) -> float:
    return money_round(sum(
        float(row.get("amount", 0) or 0) + float(row.get("adjustment", 0) or 0)
        for row in rows
    ))


@api.post("/payments", status_code=201)
async def create_payment(body: PaymentIn, user: Staff):
    if body.client_id:
        existing_payment = await db.payments.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_payment:
            return payment_public(existing_payment)
    if not ObjectId.is_valid(body.party_id):
        raise HTTPException(status_code=404, detail="Party not found")
    party = await db.parties.find_one({"_id": ObjectId(body.party_id), "deleted": {"$ne": True}})
    if not party:
        raise HTTPException(status_code=404, detail="Party not found")
    # Cash amounts cannot be negative. Signed non-cash adjustments allow an admin
    # to correct a bill without inventing a cash receipt/payment.
    if body.amount < 0:
        raise HTTPException(status_code=400, detail="Cash amount cannot be negative")
    if body.adjustment != 0 and user.get("role") != Role.admin.value:
        raise HTTPException(status_code=403, detail="Only an admin can make non-cash bill adjustments")
    bill_ref = await _validate_bill_payment_link(body, party)
    # supplier -> pay, customer -> receive
    if party["type"] == "supplier" and body.kind not in (PaymentKind.pay, PaymentKind.supplier_refund):
        raise HTTPException(status_code=400, detail="Use 'pay' or 'supplier_refund' for a supplier")
    if party["type"] == "customer" and body.kind not in (PaymentKind.receive, PaymentKind.customer_refund):
        raise HTTPException(status_code=400, detail="Use 'receive' or 'customer_refund' for a customer")
    doc = {
        "party_id": body.party_id,
        "party_name": party["name"],
        "party_type": party["type"],
        "kind": body.kind.value,
        "amount": money_round(body.amount),
        "adjustment": money_round(body.adjustment),
        "note": body.note,
        "sale_id": body.sale_id,
        "purchase_id": body.purchase_id,
        "bill_ref": bill_ref,
        "client_id": body.client_id,
        "user_id": oid(user["_id"]),
        "user_name": user.get("name", user["email"]),
        "deleted": False,
        "transaction_date": normalize_transaction_date(body.transaction_date, now_iso()),
        "created_at": now_iso(),
    }
    res = await db.payments.insert_one(doc)
    doc["_id"] = res.inserted_id
    return payment_public(doc)


@api.delete("/payments/{payment_id}")
async def delete_payment(payment_id: str, _: AdminOnly):
    if not ObjectId.is_valid(payment_id):
        raise HTTPException(status_code=404, detail="Payment not found")
    await db.payments.update_one({"_id": ObjectId(payment_id)}, {"$set": {"deleted": True}})
    return {"ok": True}


@api.put("/payments/{payment_id}")
async def edit_payment(payment_id: str, body: PaymentIn, _: AdminOnly):
    if not ObjectId.is_valid(payment_id): raise HTTPException(status_code=404, detail="Payment not found")
    existing = await db.payments.find_one({"_id": ObjectId(payment_id), "deleted": {"$ne": True}})
    if not existing: raise HTTPException(status_code=404, detail="Payment not found")
    if not ObjectId.is_valid(body.party_id): raise HTTPException(status_code=404, detail="Party not found")
    party = await db.parties.find_one({"_id": ObjectId(body.party_id), "deleted": {"$ne": True}})
    if not party: raise HTTPException(status_code=404, detail="Party not found")
    if body.amount < 0:
        raise HTTPException(status_code=400, detail="Cash amount cannot be negative")
    allowed = ("pay", "supplier_refund") if party["type"] == "supplier" else ("receive", "customer_refund")
    if body.kind.value not in allowed: raise HTTPException(status_code=400, detail=f"Use one of {', '.join(allowed)} for this party")
    bill_ref = await _validate_bill_payment_link(body, party, exclude_payment_id=payment_id)
    update={"party_id":body.party_id,"party_name":party["name"],"party_type":party["type"],"kind":body.kind.value,"amount":money_round(body.amount),"adjustment":money_round(body.adjustment),"note":body.note,"sale_id":body.sale_id,"purchase_id":body.purchase_id,"bill_ref":bill_ref,"transaction_date":normalize_transaction_date(body.transaction_date or existing.get("transaction_date"), existing.get("created_at")),"edited_at":now_iso()}
    await db.payments.update_one({"_id": ObjectId(payment_id)}, {"$set": update})
    return payment_public(await db.payments.find_one({"_id": ObjectId(payment_id)}))


# ---------------------------------------------------------------------------
# Customer balance transfers (non-cash, signed customer ledger movements)
# ---------------------------------------------------------------------------
def customer_balance_transfer_public(doc: dict) -> dict:
    signed_amount = money_round(float(doc.get("balance_amount", 0) or 0))
    return {
        "id": oid(doc["_id"]),
        "from_party_id": doc.get("from_party_id", ""),
        "to_party_id": doc.get("to_party_id", ""),
        "from_party_name": doc.get("from_party_name", ""),
        "to_party_name": doc.get("to_party_name", ""),
        "amount": money_round(abs(signed_amount)),
        "balance_amount": signed_amount,
        "balance_type": "receivable" if signed_amount > 0 else "customer_credit",
        "source_balance_before": doc.get("source_balance_before"),
        "source_balance_after": doc.get("source_balance_after"),
        "destination_balance_before": doc.get("destination_balance_before"),
        "destination_balance_after": doc.get("destination_balance_after"),
        "note": doc.get("note", ""),
        "user_name": doc.get("user_name", ""),
        "created_at": doc.get("created_at", ""),
    }


@api.get("/customer-balance-transfers")
async def list_customer_balance_transfers(_: Staff):
    rows = await db.customer_balance_transfers.find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    return [customer_balance_transfer_public(row) for row in rows]


@api.post("/customer-balance-transfers", status_code=201)
async def create_customer_balance_transfer(body: CustomerBalanceTransferIn, user: AdminOnly):
    if not ObjectId.is_valid(body.from_party_id) or not ObjectId.is_valid(body.to_party_id):
        raise HTTPException(status_code=404, detail="Customer not found")
    # Offline queue replay may retry after the server committed but before the
    # client received the response. Return the original row instead of making
    # a second balance movement.
    if body.client_id:
        existing_transfer = await db.customer_balance_transfers.find_one({"client_id": body.client_id})
        if existing_transfer:
            return customer_balance_transfer_public(existing_transfer)
    if body.from_party_id == body.to_party_id:
        raise HTTPException(status_code=400, detail="Choose two different customers")

    source = await db.parties.find_one({"_id": ObjectId(body.from_party_id), "deleted": {"$ne": True}})
    destination = await db.parties.find_one({"_id": ObjectId(body.to_party_id), "deleted": {"$ne": True}})
    if not source or source.get("type") != PartyType.customer.value:
        raise HTTPException(status_code=404, detail="Source customer not found")
    if not destination or destination.get("type") != PartyType.customer.value:
        raise HTTPException(status_code=404, detail="Destination customer not found")

    current_balances = await _party_balances()
    source_before = money_round(float(current_balances.get(body.from_party_id, 0.0) or 0.0))
    destination_before = money_round(float(current_balances.get(body.to_party_id, 0.0) or 0.0))
    try:
        signed_amount = signed_customer_balance_transfer(source_before, body.amount)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    doc = {
        "from_party_id": body.from_party_id,
        "to_party_id": body.to_party_id,
        "client_id": body.client_id,
        "from_party_name": source.get("name", ""),
        "to_party_name": destination.get("name", ""),
        "amount": money_round(float(body.amount)),
        "balance_amount": signed_amount,
        "balance_type": "receivable" if signed_amount > 0 else "customer_credit",
        "source_balance_before": source_before,
        "source_balance_after": money_round(source_before - signed_amount),
        "destination_balance_before": destination_before,
        "destination_balance_after": money_round(destination_before + signed_amount),
        "note": body.note.strip(),
        "user_name": user.get("name", user["email"]),
        "deleted": False,
        "created_at": now_iso(),
    }
    result = await db.customer_balance_transfers.insert_one(doc)
    doc["_id"] = result.inserted_id
    return customer_balance_transfer_public(doc)


# ---------------------------------------------------------------------------
# Expense budget (single monthly target)
# ---------------------------------------------------------------------------
def opening_budget_public(doc: dict) -> dict:
    return {
        "id": oid(doc["_id"]),
        "amount": money_round(float(doc.get("amount", 0) or 0)),
        "date": doc.get("date", ""),
        "note": doc.get("note", ""),
        "client_id": doc.get("client_id"),
        "created_at": doc.get("created_at", ""),
        "updated_at": doc.get("updated_at", doc.get("created_at", "")),
    }


async def _opening_budget_total() -> float:
    # Ledger is truth once any row exists (even deleted): deleting the
    # last entry must change the amount, never resurrect the legacy
    # singleton. Singleton counts once only with no ledger rows ever.
    rows = await db.opening_budget_transactions.find({}).to_list(None)
    legacy = 0.0
    if not rows:
        budget_doc = await db.budget.find_one({"_id": "singleton"})
        try:
            legacy = float((budget_doc or {}).get("opening_amount", 0) or 0)
        except (TypeError, ValueError):
            legacy = 0.0
    return opening_budget_movement(rows, legacy)["total_active"]


async def _migrate_legacy_opening_budget() -> None:
    """Insert the legacy singleton as one permanent ledger entry before
    the first add/edit, so adding a transaction cannot lose Rs178,100
    (ledger total replacing singleton) and it counts exactly once."""
    if await db.opening_budget_transactions.find({}).to_list(1):
        return
    budget_doc = await db.budget.find_one({"_id": "singleton"})
    try:
        legacy = money_round(float((budget_doc or {}).get("opening_amount", 0) or 0))
    except (TypeError, ValueError):
        legacy = 0.0
    if not legacy:
        return
    legacy_date = str((budget_doc or {}).get("updated_at") or (budget_doc or {}).get("created_at") or "")[:10]
    try:
        datetime.strptime(legacy_date, "%Y-%m-%d")
    except ValueError:
        legacy_date = _store_today()
    await db.opening_budget_transactions.insert_one({
        "amount": legacy,
        "date": legacy_date,
        "note": "Opening budget (migrated)",
        "client_id": "legacy-opening-budget",
        "created_at": now_iso(),
        "updated_at": now_iso(),
    })


async def _save_opening_budget_total() -> float:
    total = await _opening_budget_total()
    await db.budget.update_one(
        {"_id": "singleton"},
        {"$set": {"opening_amount": total}},
        upsert=True,
    )
    return total


@api.get("/opening-budget-transactions")
async def list_opening_budget_transactions(_: Staff):
    rows = await db.opening_budget_transactions.find({"deleted": {"$ne": True}}).sort([("date", -1), ("created_at", -1)]).to_list(None)
    return [opening_budget_public(row) for row in rows]


@api.post("/opening-budget-transactions")
async def create_opening_budget_transaction(body: OpeningBudgetTransactionIn, _: AdminOnly):
    if body.client_id:
        existing = await db.opening_budget_transactions.find_one({"client_id": body.client_id})
        if existing:
            # Replay counts once; replay after delete must not
            # resurrect the deleted entry (amount stays changed).
            return opening_budget_public(existing)
    await _migrate_legacy_opening_budget()
    try:
        parsed_date = datetime.strptime(body.date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(status_code=400, detail="Date must be YYYY-MM-DD")
    now = now_iso()
    doc = {
        "amount": money_round(float(body.amount)),
        "date": parsed_date.strftime("%Y-%m-%d"),
        "note": body.note.strip(),
        "client_id": body.client_id,
        "created_at": now,
        "updated_at": now,
    }
    result = await db.opening_budget_transactions.insert_one(doc)
    doc["_id"] = result.inserted_id
    await _save_opening_budget_total()
    return opening_budget_public(doc)


@api.put("/opening-budget-transactions/{transaction_id}")
async def update_opening_budget_transaction(transaction_id: str, body: OpeningBudgetTransactionIn, _: AdminOnly):
    try:
        parsed_id = ObjectId(transaction_id)
        parsed_date = datetime.strptime(body.date, "%Y-%m-%d")
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid transaction ID or date")
    update = {
        "amount": money_round(float(body.amount)),
        "date": parsed_date.strftime("%Y-%m-%d"),
        "note": body.note.strip(),
        "updated_at": now_iso(),
    }
    result = await db.opening_budget_transactions.update_one({"_id": parsed_id, "deleted": {"$ne": True}}, {"$set": update})
    if not result.matched_count:
        raise HTTPException(status_code=404, detail="Opening budget transaction not found")
    await _save_opening_budget_total()
    doc = await db.opening_budget_transactions.find_one({"_id": parsed_id})
    return opening_budget_public(doc)


@api.delete("/opening-budget-transactions/{transaction_id}")
async def delete_opening_budget_transaction(transaction_id: str, _: AdminOnly):
    try:
        parsed_id = ObjectId(transaction_id)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid transaction ID")
    # Soft-delete tombstone: hard delete let a replayed create with the
    # same client_id resurrect the entry and let startup migration
    # re-insert the legacy singleton. Deleted amount stays removed.
    result = await db.opening_budget_transactions.update_one(
        {"_id": parsed_id, "deleted": {"$ne": True}},
        {"$set": {"deleted": True, "deleted_at": now_iso(), "updated_at": now_iso()}},
    )
    if not result.matched_count:
        raise HTTPException(status_code=404, detail="Opening budget transaction not found")
    await _save_opening_budget_total()
    return {"ok": True}


async def _enforce_opening_budget_cap(new_total: float, exclude_purchase_id: Optional[str] = None) -> None:
    """Opening budget must NEVER block a purchase (user screenshot
    2026-12-23: "Purchase exceeds remaining opening budget of 0.00"
    blocked Cotton 6 @ Rs250 = Rs1,500 completing negative stock).
    Opening budget is the Remaining Balance opening fund counted once
    (Rs178,100); purchases are funded by sales/supplier credit too.
    Kept as a no-op so create/edit/offline paths can never re-block."""
    return None


@api.get("/budget")
async def get_budget(_: Staff, tz_offset_minutes: int = Query(-300, ge=-840, le=840)):
    # Default tz is Asia/Karachi (JS getTimezoneOffset() = -300). The month
    # boundary was UTC, so on the 1st in Pakistan the budget still showed
    # last month until 05:00 local, and future-dated expenses counted too.
    doc = await db.budget.find_one({"_id": "singleton"})
    monthly = doc.get("monthly_amount", 0.0) if doc else 0.0
    opening_transactions = await list_opening_budget_transactions(_)
    opening = await _opening_budget_total()
    start = range_start("month", tz_offset_minutes)
    end = range_end("month", tz_offset_minutes)
    month_expenses = await db.expenses.find({
        "deleted": {"$ne": True},
        **transaction_date_query(start, end, tz_offset_minutes),
    }).to_list(None)
    spent = money_round(sum(e.get("amount", 0) for e in month_expenses))
    purchase_docs = await db.purchases.find({"deleted": {"$ne": True}}).to_list(None)
    purchase_spent = money_round(sum(p.get("total", 0) for p in purchase_docs))
    return {"monthly_amount": money_round(monthly), "opening_amount": opening, "opening_transactions": opening_transactions, "spent_this_month": spent, "purchase_spent": purchase_spent, "purchase_remaining": money_round(max(0.0, opening - purchase_spent))}


@api.put("/budget")
async def set_budget(body: BudgetIn, _: AdminOnly):
    values = {"monthly_amount": money_round(max(0.0, body.monthly_amount))}
    await db.budget.update_one({"_id": "singleton"}, {"$set": values}, upsert=True)
    if body.opening_amount is not None:
        # The Expenses screen edits the opening budget here; this used to be
        # silently dropped. Apply the difference as a dated ledger
        # adjustment (negative when reduced) so the edit is real and
        # auditable in the Opening Budget list, never silently ignored.
        target = money_round(max(0.0, float(body.opening_amount)))
        await _migrate_legacy_opening_budget()
        current = await _opening_budget_total()
        delta = money_round(target - current)
        if abs(delta) >= 0.005:
            now = now_iso()
            await db.opening_budget_transactions.insert_one({
                "amount": delta,
                "date": _store_today(),
                "note": "Opening budget adjustment",
                "client_id": None,
                "created_at": now,
                "updated_at": now,
            })
            await _save_opening_budget_total()
    return await get_budget(_)


# ---------------------------------------------------------------------------
# Sales (cart) + reprint
# ---------------------------------------------------------------------------
def sale_public(d: dict) -> dict:
    return {
        "id": oid(d["_id"]),
        "invoice_no": d.get("invoice_no"),
        "serial_no": d.get("serial_no"),
        "items": d.get("items") or [],
        "customer_id": d.get("customer_id"),
        "customer_name": d.get("customer_name", "Walk-in"),
        "subtotal": d.get("subtotal", 0),
        "discount": d.get("discount", 0),
        "total": d.get("total", 0),
        "credit_applied": d.get("credit_applied", 0),
        "amount_due": d.get("amount_due", d.get("total", 0)),
        "previous_balance": d.get("previous_balance", 0),
        "combined_due": d.get("combined_due", d.get("amount_due", d.get("total", 0))),
        "cogs": d.get("cogs", sum(
            float(it.get("line_cogs", float(it.get("quantity", 0) or 0) * float(it.get("purchase_price", 0) or 0)) or 0)
            for it in d.get("items", [])
        )),
        "profit": d.get("profit") if d.get("profit") is not None else money_round(
            float(d.get("total", 0) or 0) - float(d.get("cogs", sum(
                float(it.get("line_cogs", float(it.get("quantity", 0) or 0) * float(it.get("purchase_price", 0) or 0)) or 0)
                for it in d.get("items", [])
            )) or 0)),
        "note": d.get("note", ""),
        "cashier_id": d.get("cashier_id"),
        "cashier_name": d.get("cashier_name", ""),
        "credit": d.get("credit", False),
        "allow_negative_stock": d.get("allow_negative_stock", False),
        "client_id": d.get("client_id"),
        "created_at": d.get("created_at"),
        "transaction_date": str(d.get("transaction_date") or d.get("created_at") or "")[:10],
    }


@api.get("/sales")
async def list_sales(_: AnyUser):
    docs = await db.sales.find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    return [sale_public(d) for d in docs]


@api.get("/sales/{sale_id}")
async def get_sale(sale_id: str, _: AnyUser):
    if not ObjectId.is_valid(sale_id):
        raise HTTPException(status_code=404, detail="Sale not found")
    doc = await db.sales.find_one({"_id": ObjectId(sale_id), "deleted": {"$ne": True}})
    if not doc:
        raise HTTPException(status_code=404, detail="Sale not found")
    result = sale_public(doc)
    rets = await db.returns.find({"sale_id": sale_id, "deleted": {"$ne": True}}).to_list(None)
    returned: dict = {}
    for r in rets:
        for it in r.get("items", []):
            returned[it["product_id"]] = returned.get(it["product_id"], 0) + it["quantity"]
    result["returned_items"] = returned
    result["returned_total"] = money_round(sum(r.get("refund_total", 0) for r in rets))
    return result


@api.post("/sales", status_code=201)
async def create_sale(body: SaleIn, user: AnyUser):
    # Idempotent replay: if the first POST committed but its response was
    # lost (network drop), the app queues and replays the same body. Return
    # the original sale instead of creating a second sale and deducting
    # stock a second time.
    if body.client_id:
        existing_sale = await db.sales.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_sale:
            return sale_public(existing_sale)
    if not body.items:
        raise HTTPException(status_code=400, detail="Cart is empty")

    # Validate IDs before constructing ObjectIds so a bad/stale cart entry
    # returns a clean 400 instead of crashing the sale request.
    for it in body.items:
        if not ObjectId.is_valid(it.product_id):
            raise HTTPException(status_code=400, detail="Invalid product in cart")
        if it.quantity <= 0:
            raise HTTPException(status_code=400, detail="Quantity must be greater than zero")
        if not float(it.unit_price) >= 0:
            raise HTTPException(status_code=400, detail="Unit price cannot be negative")

    requested = _aggregate_item_quantities(body.items)
    for product_id, requested_qty in requested.items():
        p = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        if not p:
            raise HTTPException(status_code=400, detail="Product not found in cart")
        available = float(p.get("quantity", 0) or 0)
        if requested_qty > available and not body.allow_negative_stock:
            raise HTTPException(status_code=400, detail=f"Only {p.get('quantity', 0)} of {p['name']} in stock")
    items = []
    subtotal = 0.0
    cogs = 0.0
    working_cost_layers = {}
    working_stock_qty = {}
    for it in body.items:
        if not ObjectId.is_valid(it.product_id):
            raise HTTPException(status_code=400, detail="Invalid product in cart")
        p = await db.products.find_one({"_id": ObjectId(it.product_id), "deleted": {"$ne": True}})
        if not p:
            raise HTTPException(status_code=400, detail="Product not found in cart")
        if it.quantity <= 0:
            raise HTTPException(status_code=400, detail=f"Quantity must be > 0 for {p['name']}")
        if not float(it.unit_price) >= 0:
            raise HTTPException(status_code=400, detail=f"Unit price cannot be negative for {p['name']}")
        available = float(p.get("quantity", 0) or 0)
        if it.quantity > available and not body.allow_negative_stock:
            raise HTTPException(status_code=400, detail=f"Only {available:g} of {p['name']} in stock")
        line_total = money_round(it.quantity * it.unit_price)
        layers = working_cost_layers.get(it.product_id)
        if layers is None:
            layers = await _ensure_cost_layers(p)
            working_stock_qty[it.product_id] = available
        stock_before = working_stock_qty[it.product_id]
        # Value every sold unit, including the portion that takes stock below zero,
        # at FIFO cost where available and the product purchase price as fallback.
        # The below-zero portion is pending: its provisional old-price cost
        # is repriced when the completing purchase arrives (cotton +300 -> -300).
        next_layers, line_cogs, cost_layers_used = _consume_cost_layers_with_breakdown(
            layers, float(it.quantity), float(p.get("purchase_price", 0) or 0)
        )
        cost_layers_used = mark_negative_pending(cost_layers_used, stock_before, float(it.quantity), allow_negative_stock=bool(body.allow_negative_stock))
        working_stock_qty[it.product_id] = stock_before - float(it.quantity)
        if any(layer.get("cost_unverified") for layer in cost_layers_used):
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Cannot complete sale for {p['name']}: some stock has no verified "
                    "purchase-lot cost. Reconcile this product's purchase lots first; "
                    "the app will not guess a cost and report an unreliable gross profit."
                ),
            )
        working_cost_layers[it.product_id] = next_layers
        unit_cost = round(line_cogs / it.quantity, 8) if it.quantity > 0 else 0.0
        subtotal += line_total
        cogs += line_cogs
        items.append({
            "product_id": it.product_id,
            "name": p["name"],
            "quantity": it.quantity,
            "unit_price": it.unit_price,
            "purchase_price": unit_cost,
            "line_cogs": money_round(line_cogs),
            "cost_layers_used": cost_layers_used,
            "line_total": line_total,
        })

    discount = capped_discount(subtotal, body.discount)
    total = money_round(max(0.0, subtotal - discount))
    profit = money_round(total - cogs)

    customer_name = "Walk-in"
    if body.customer_id and ObjectId.is_valid(body.customer_id):
        c = await db.parties.find_one({"_id": ObjectId(body.customer_id)})
        if c:
            customer_name = c["name"]
    # Snapshot the customer's existing positive balance before inserting this sale.
    # Showing it on this receipt must not create a second ledger charge.
    current_balances = await _party_balances() if body.customer_id and ObjectId.is_valid(body.customer_id) else {}
    current_balance = float(current_balances.get(body.customer_id, 0.0) or 0.0) if body.customer_id else 0.0
    # Snapshot the signed opening balance only when the user chose to include
    # it on the receipt or apply existing customer credit. This is receipt metadata,
    # not a second ledger entry: the customer ledger already includes old balances.
    credit = bool(body.credit and body.customer_id)
    credit_applied = 0.0
    if body.apply_customer_credit and body.customer_id and current_balance < 0:
        credit_applied = money_round(min(total, max(0.0, -current_balance)))
    if body.include_previous_balance and current_balance > 0:
        previous_balance = money_round(current_balance)
    elif body.apply_customer_credit and current_balance < 0:
        previous_balance = money_round(current_balance)
    else:
        previous_balance = 0.0
    amount_due = money_round(max(0.0, total - credit_applied))
    combined_due = money_round(max(0.0, previous_balance + total)) if previous_balance else amount_due

    seq = await next_seq("sale")
    created_at = now_iso()
    doc = {
        "invoice_no": f"INV-{seq:05d}",
        "serial_no": seq,
        "items": items,
        "customer_id": body.customer_id,
        "customer_name": customer_name,
        "subtotal": money_round(subtotal),
        "discount": discount,
        "total": total,
        "credit_applied": credit_applied,
        "amount_due": amount_due,
        "previous_balance": previous_balance,
        "combined_due": combined_due,
        "cogs": money_round(cogs),
        "profit": profit,
        "note": body.note,
        "cashier_id": oid(user["_id"]),
        "cashier_name": user.get("name", user["email"]),
        "credit": credit,
        "allow_negative_stock": bool(body.allow_negative_stock),
        "client_id": body.client_id,
        "deleted": False,
        "transaction_date": normalize_transaction_date(body.transaction_date, created_at),
        "created_at": created_at,
    }
    res = await db.sales.insert_one(doc)
    doc["_id"] = res.inserted_id

    for product_id, layers in working_cost_layers.items():
        await _save_cost_layers(product_id, layers)

    for it in body.items:
        await db.products.update_one(
            {"_id": ObjectId(it.product_id)},
            {"$inc": {"quantity": -it.quantity}, "$set": {"updated_at": now_iso()}},
        )
    return sale_public(doc)


async def _sale_returned_map(sale_id: str) -> dict:
    rets = await db.returns.find({"sale_id": sale_id, "deleted": {"$ne": True}}).to_list(None)
    returned: dict = {}
    for r in rets:
        for it in r.get("items", []):
            returned[it["product_id"]] = returned.get(it["product_id"], 0) + it["quantity"]
    return returned


@api.delete("/sales/{sale_id}")
async def delete_sale(sale_id: str, _: AdminOnly):
    if not ObjectId.is_valid(sale_id):
        raise HTTPException(status_code=404, detail="Sale not found")
    sale = await db.sales.find_one({"_id": ObjectId(sale_id)})
    if not sale or sale.get("deleted"):
        raise HTTPException(status_code=404, detail="Sale not found")
    linked_payments = await _linked_bill_payments(sale_id=sale_id)
    if linked_payments:
        raise HTTPException(status_code=400, detail=f"Cannot delete sale: {len(linked_payments)} payment(s) totalling Rs {_linked_payments_total(linked_payments):.2f} are linked to this bill. Delete/reverse those payments first, otherwise the customer keeps a phantom credit.")
    returned = await _sale_returned_map(sale_id)
    # Restore only units still out, using their exact original FIFO lots.
    returned_remaining = dict(returned)
    for it in sale.get("items", []):
        product_id = str(it["product_id"])
        item_qty = float(it.get("quantity", 0) or 0)
        skip_returned = min(item_qty, max(0.0, float(returned_remaining.get(product_id, 0) or 0)))
        returned_remaining[product_id] = max(0.0, float(returned_remaining.get(product_id, 0) or 0) - skip_returned)
        restore = item_qty - skip_returned
        if restore > 1e-9:
            prod = await db.products.find_one({"_id": ObjectId(product_id)})
            layers = await _ensure_cost_layers(prod or {})
            original_layers = _sale_item_cost_layers(it)
            restore_layers = _cost_layer_slice(original_layers, skip_returned, restore)
            for lot in restore_layers:
                if is_pending_segment(lot):
                    continue
                layers = _append_cost_layer(
                    layers,
                    float(lot.get("quantity", 0) or 0),
                    float(lot.get("unit_cost", 0) or 0),
                    lot.get("purchase_id"),
                    lot.get("batch_number", ""),
                    lot.get("expiry_date"),
                    lot.get("non_expiring", False),
                    lot.get("cost_unverified", False),
                    lot.get("cost_issue"),
                )
            await db.products.update_one(
                {"_id": ObjectId(product_id)},
                {"$inc": {"quantity": restore}, "$set": {"cost_layers": layers, "updated_at": now_iso()}},
            )
    # Remove the sale and its returns from the books
    await db.returns.update_many({"sale_id": sale_id}, {"$set": {"deleted": True}})
    await db.sales.update_one({"_id": ObjectId(sale_id)}, {"$set": {"deleted": True}})
    return {"ok": True}


async def _customer_balance_before_edit(sale: dict, customer_id: Optional[str]) -> float:
    """Return a customer's balance with the sale being edited removed from the ledger."""
    if not customer_id:
        return 0.0
    balances = await _party_balances()
    balance = float(balances.get(customer_id, 0.0) or 0.0)
    if str(sale.get("customer_id") or "") == str(customer_id):
        if sale.get("credit"):
            balance -= float(sale.get("total", 0) or 0)
        else:
            balance -= float(sale.get("credit_applied", 0) or 0)
    return balance


@api.put("/sales/{sale_id}")
async def edit_sale(sale_id: str, body: SaleIn, user: AnyUser):
    if not ObjectId.is_valid(sale_id):
        raise HTTPException(status_code=404, detail="Sale not found")
    sale = await db.sales.find_one({"_id": ObjectId(sale_id)})
    if not sale or sale.get("deleted"):
        raise HTTPException(status_code=404, detail="Sale not found")
    transaction_date = normalize_transaction_date(body.transaction_date, sale.get("transaction_date") or sale.get("created_at"))
    if user["role"] == Role.cashier.value and sale.get("cashier_id") != oid(user["_id"]):
        raise HTTPException(status_code=403, detail="Cashiers can edit only their own sales")
    if not body.items:
        raise HTTPException(status_code=400, detail="Sale must have at least one item")

    returned = await _sale_returned_map(sale_id)
    if returned:
        raise HTTPException(status_code=400, detail="This sale has returns. Handle returns before editing.")

    # Validate the complete new cart before changing stock. Aggregate quantities
    # so the same product can never be deducted twice past available stock.
    requested: dict[str, float] = {}
    for it in body.items:
        if not ObjectId.is_valid(it.product_id):
            raise HTTPException(status_code=400, detail="Invalid product in cart")
        if it.quantity <= 0:
            raise HTTPException(status_code=400, detail="Quantity must be greater than zero")
        if not float(it.unit_price) >= 0:
            raise HTTPException(status_code=400, detail="Unit price cannot be negative")
        requested[it.product_id] = requested.get(it.product_id, 0) + float(it.quantity)

    old_qty: dict[str, float] = {}
    for it in sale.get("items", []):
        old_qty[it["product_id"]] = old_qty.get(it["product_id"], 0) + float(it.get("quantity", 0))

    for product_id, requested_qty in requested.items():
        p = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        if not p:
            raise HTTPException(status_code=400, detail="Product not found in cart")
        available_after_restore = float(p.get("quantity", 0) or 0) + old_qty.get(product_id, 0)
        # A price/discount-only edit must remain possible for an existing sale
        # that was legitimately recorded below zero stock.
        unchanged_qty = abs(requested_qty - old_qty.get(product_id, 0.0)) <= 1e-9
        if requested_qty > available_after_restore and not body.allow_negative_stock and not unchanged_qty:
            raise HTTPException(status_code=400, detail=f"Only {available_after_restore:g} of {p['name']} available for this sale")

    # If only price, discount, customer, or note changed, do not touch stock
    # layers or recalculate the sale's historic COGS. Otherwise every harmless
    # edit can change FIFO selection and gradually drift the Remaining Balance.
    same_inventory = set(requested) == set(old_qty) and all(
        abs(requested.get(pid, 0.0) - old_qty.get(pid, 0.0)) <= 1e-9
        for pid in set(requested) | set(old_qty)
    )
    if same_inventory:
        old_layers_by_product: dict[str, list] = {}
        for old in sale.get("items", []):
            pid = old["product_id"]
            old_layers_by_product.setdefault(pid, []).extend(_sale_item_cost_layers(old))
        used_quantity_by_product: dict[str, float] = {}
        items = []
        subtotal = 0.0
        for it in body.items:
            p = await db.products.find_one({"_id": ObjectId(it.product_id), "deleted": {"$ne": True}})
            if not p:
                raise HTTPException(status_code=400, detail="Product not found in cart")
            line_total = money_round(float(it.quantity) * float(it.unit_price))
            cost_layers_used = _cost_layer_slice(
                old_layers_by_product.get(it.product_id, []),
                used_quantity_by_product.get(it.product_id, 0.0),
                float(it.quantity),
            )
            line_cogs = money_round(sum(
                float(layer.get("quantity", 0) or 0) * float(layer.get("unit_cost", 0) or 0)
                for layer in cost_layers_used
            ))
            unit_cost = line_cogs / float(it.quantity) if float(it.quantity) > 0 else 0.0
            subtotal += line_total
            items.append({
                "product_id": it.product_id,
                "name": p["name"],
                "quantity": it.quantity,
                "unit_price": it.unit_price,
                "purchase_price": round(unit_cost, 8),
                "line_cogs": line_cogs,
                "cost_layers_used": cost_layers_used,
                "line_total": line_total,
            })
            used_quantity_by_product[it.product_id] = used_quantity_by_product.get(it.product_id, 0.0) + float(it.quantity)
        discount = capped_discount(subtotal, body.discount)
        total = money_round(max(0.0, subtotal - discount))
        credit = bool(body.credit and body.customer_id)
        prior_customer_balance = await _customer_balance_before_edit(sale, body.customer_id)
        _totals = edited_sale_totals(
            items_total=subtotal, discount=discount,
            prior_balance=prior_customer_balance,
            include_previous_balance=body.include_previous_balance,
            apply_customer_credit=body.apply_customer_credit,
            saved_previous_balance=float(sale.get("previous_balance", 0) or 0) or float(body.previous_balance or 0),
            same_customer=str(sale.get("customer_id") or "") == str(body.customer_id or ""),
        )
        total = _totals["total"]; credit_applied = _totals["credit_applied"]
        previous_balance = _totals["previous_balance"]; amount_due = _totals["amount_due"]
        combined_due = _totals["combined_due"]
        linked_payments = await _linked_bill_payments(sale_id=sale_id)
        if linked_payments:
            paid_total = _linked_payments_total(linked_payments)
            if str(body.customer_id or "") != str(sale.get("customer_id") or "") or not credit:
                raise HTTPException(status_code=400, detail=f"Cannot change the customer on a sale with linked payments (Rs {paid_total:.2f} received) or make it a cash sale. Delete/reverse those payments first.")
            if paid_total > amount_due + 0.004:
                raise HTTPException(status_code=400, detail=f"Sale amount due cannot be reduced below the Rs {paid_total:.2f} already received on this bill. Delete/reverse the payment first.")
        old_cogs = sale_cogs(sale)
        customer_name = "Walk-in"
        if body.customer_id and ObjectId.is_valid(body.customer_id):
            customer = await db.parties.find_one({"_id": ObjectId(body.customer_id), "deleted": {"$ne": True}})
            if customer:
                customer_name = customer["name"]
        await db.sales.update_one(
            {"_id": ObjectId(sale_id)},
            {"$set": {
                "items": items,
                "customer_id": body.customer_id,
                "customer_name": customer_name,
                "subtotal": money_round(subtotal),
                "discount": discount,
                "total": total,
                "credit": credit,
                "credit_applied": credit_applied,
                "amount_due": amount_due,
                "previous_balance": previous_balance,
                "combined_due": combined_due,
                "cogs": old_cogs,
                "profit": money_round(total - old_cogs),
                "note": body.note,
                "allow_negative_stock": bool(body.allow_negative_stock),
                "transaction_date": transaction_date,
                "edited_at": now_iso(),
            }},
        )
        return sale_public(await db.sales.find_one({"_id": ObjectId(sale_id)}))

    # Prepare the replacement sale and inventory values in memory. Restore
    # each original FIFO lot from the sale snapshot, then consume the replacement
    # cart in order. This avoids averaged-cost drift and partial stock mutation
    # if any line fails validation.
    product_states: dict[str, dict] = {}
    all_product_ids = set(old_qty) | set(requested)
    for product_id in all_product_ids:
        product = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        if not product:
            raise HTTPException(status_code=400, detail="Product not found in sale")
        current_qty = float(product.get("quantity", 0) or 0)
        layers = await _ensure_cost_layers(product)
        restore_qty = 0.0
        for old_item in sale.get("items", []):
            if str(old_item.get("product_id")) != product_id:
                continue
            old_item_qty = float(old_item.get("quantity", 0) or 0)
            restore_qty += old_item_qty
            original_layers = _sale_item_cost_layers(old_item)
            for lot in original_layers:
                if is_pending_segment(lot):
                    continue
                layers = _append_cost_layer(
                    layers,
                    float(lot.get("quantity", 0) or 0),
                    float(lot.get("unit_cost", 0) or 0),
                    lot.get("purchase_id"),
                    lot.get("batch_number", ""),
                    lot.get("expiry_date"),
                    lot.get("non_expiring", False),
                    lot.get("cost_unverified", False),
                    lot.get("cost_issue"),
                )
        product_states[product_id] = {
            "product": product,
            "quantity": current_qty + restore_qty,
            "layers": layers,
        }

    items = []
    subtotal = 0.0
    cogs = 0.0
    for it in body.items:
        state = product_states.get(it.product_id)
        if not state:
            raise HTTPException(status_code=400, detail="Product not found in sale")
        product = state["product"]
        available = float(state["quantity"])
        if float(it.quantity) > available + 1e-9 and not body.allow_negative_stock:
            raise HTTPException(status_code=400, detail=f"Only {available:g} of {product['name']} in stock")
        line_total = money_round(float(it.quantity) * float(it.unit_price))
        next_layers, line_cogs, cost_layers_used = _consume_cost_layers_with_breakdown(
            state["layers"],
            float(it.quantity),
            float(product.get("purchase_price", 0) or 0),
        )
        cost_layers_used = mark_negative_pending(cost_layers_used, available, float(it.quantity), allow_negative_stock=bool(body.allow_negative_stock))
        # Never commit an edited invoice using a guessed or otherwise
        # unverified purchase cost for positive stock. The below-zero
        # portion is pending and repriced by the completing purchase.
        if any(bool(layer.get("cost_unverified", False)) for layer in cost_layers_used):
            raise HTTPException(
                status_code=400,
                detail=f"Cannot edit this sale: the purchase cost for some {product['name']} stock is unverified. Reconcile its purchase lots before editing the invoice.",
            )
        state["layers"] = next_layers
        state["quantity"] = available - float(it.quantity)
        unit_cost = round(line_cogs / float(it.quantity), 8) if float(it.quantity) > 0 else 0.0
        subtotal += line_total
        cogs += line_cogs
        items.append({
            "product_id": it.product_id,
            "name": product["name"],
            "quantity": it.quantity,
            "unit_price": it.unit_price,
            "purchase_price": unit_cost,
            "line_cogs": money_round(line_cogs),
            "cost_layers_used": cost_layers_used,
            "line_total": line_total,
        })

    discount = capped_discount(subtotal, body.discount)
    total = money_round(max(0.0, subtotal - discount))
    credit = bool(body.credit and body.customer_id)
    prior_customer_balance = await _customer_balance_before_edit(sale, body.customer_id)
    _totals = edited_sale_totals(
        items_total=subtotal, discount=discount,
        prior_balance=prior_customer_balance,
        include_previous_balance=body.include_previous_balance,
        apply_customer_credit=body.apply_customer_credit,
        saved_previous_balance=float(sale.get("previous_balance", 0) or 0) or float(body.previous_balance or 0),
        same_customer=str(sale.get("customer_id") or "") == str(body.customer_id or ""),
    )
    total = _totals["total"]; credit_applied = _totals["credit_applied"]
    previous_balance = _totals["previous_balance"]; amount_due = _totals["amount_due"]
    combined_due = _totals["combined_due"]
    linked_payments = await _linked_bill_payments(sale_id=sale_id)
    if linked_payments:
        paid_total = _linked_payments_total(linked_payments)
        if str(body.customer_id or "") != str(sale.get("customer_id") or "") or not credit:
            raise HTTPException(status_code=400, detail=f"Cannot change the customer on a sale with linked payments (Rs {paid_total:.2f} received) or make it a cash sale. Delete/reverse those payments first.")
        if paid_total > amount_due + 0.004:
            raise HTTPException(status_code=400, detail=f"Sale amount due cannot be reduced below the Rs {paid_total:.2f} already received on this bill. Delete/reverse the payment first.")

    customer_name = "Walk-in"
    if body.customer_id and ObjectId.is_valid(body.customer_id):
        customer = await db.parties.find_one({"_id": ObjectId(body.customer_id), "deleted": {"$ne": True}})
        if customer:
            customer_name = customer["name"]

    # Save the prepared FIFO quantity/value state only after all sale lines pass.
    for product_id, state in product_states.items():
        clean_layers = [
            {"quantity": round(float(layer.get("quantity", 0) or 0), 8),
             "unit_cost": round(float(layer.get("unit_cost", 0) or 0), 8),
             "purchase_id": layer.get("purchase_id"),
             "batch_number": layer.get("batch_number", ""),
             "expiry_date": layer.get("expiry_date"), "non_expiring": bool(layer.get("non_expiring", False)),
              **({"cost_unverified": True, "cost_issue": layer.get("cost_issue") or "unverified_cost"} if layer.get("cost_unverified") else {})}
            for layer in state["layers"] if float(layer.get("quantity", 0) or 0) > 1e-9
        ]
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$set": {
                "quantity": round(float(state["quantity"]), 8),
                "cost_layers": clean_layers,
                "updated_at": now_iso(),
            }},
        )

    await db.sales.update_one(
        {"_id": ObjectId(sale_id)},
        {"$set": {
            "items": items,
            "customer_id": body.customer_id,
            "customer_name": customer_name,
            "subtotal": money_round(subtotal),
            "discount": discount,
            "total": total,
            "credit": credit,
            "credit_applied": credit_applied,
            "amount_due": amount_due,
            "previous_balance": previous_balance,
            "combined_due": combined_due,
            "cogs": money_round(cogs),
            "profit": money_round(total - cogs),
            "note": body.note,
            "allow_negative_stock": bool(body.allow_negative_stock),
            "transaction_date": transaction_date,
            "edited_at": now_iso(),
        }},
    )
    updated = await db.sales.find_one({"_id": ObjectId(sale_id)})
    return sale_public(updated)

# ---------------------------------------------------------------------------
# Purchases (multi-item restock, editable cost)
# ---------------------------------------------------------------------------
def purchase_public(d: dict) -> dict:
    return {
        "id": oid(d["_id"]),
        "ref_no": d.get("ref_no"),
        "items": d.get("items", []),
        "supplier_id": d.get("supplier_id"),
        "supplier_name": d.get("supplier_name", "—"),
        "client_id": d.get("client_id"),
        "total": d.get("total", 0),
        "paid_amount": d.get("paid_amount", 0),
        "note": d.get("note", ""),
        "user_name": d.get("user_name", ""),
        "created_at": d.get("created_at"),
        "transaction_date": str(d.get("transaction_date") or d.get("created_at") or "")[:10],
    }


@api.get("/purchases")
async def list_purchases(_: Staff):
    docs = await db.purchases.find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    return [purchase_public(d) for d in docs]


@api.get("/purchases/{purchase_id}")
async def get_purchase(purchase_id: str, _: Staff):
    if not ObjectId.is_valid(purchase_id):
        raise HTTPException(status_code=404, detail="Purchase not found")
    doc = await db.purchases.find_one({"_id": ObjectId(purchase_id), "deleted": {"$ne": True}})
    if not doc:
        raise HTTPException(status_code=404, detail="Purchase not found")
    result = purchase_public(doc)
    rets = await db.purchase_returns.find({"purchase_id": purchase_id, "deleted": {"$ne": True}}).to_list(None)
    returned: dict = {}
    for r in rets:
        for it in r.get("items", []):
            returned[it["product_id"]] = returned.get(it["product_id"], 0) + it["quantity"]
    result["returned_items"] = returned
    result["returned_total"] = money_round(sum(r.get("refund_total", 0) for r in rets))
    return result


async def _ensure_purchase_paid_payment(purchase_doc: dict, body, user: dict) -> None:
    """Cash paid at purchase creation must cut Remaining Balance once.

    It becomes ONE linked kind="pay" payment (idempotent client_id), never
    the purchase total itself: a credit purchase must not cut RB before
    cash leaves, and a later Pay Supplier must not cut a second time for
    money already paid now.
    """
    paid = money_round(float(getattr(body, "paid_amount", 0) or purchase_doc.get("paid_amount", 0) or 0))
    if paid <= 0:
        return
    total = money_round(float(purchase_doc.get("total", 0) or 0))
    if paid > total + 0.004:
        raise HTTPException(status_code=400, detail=f"Paid amount cannot exceed purchase total Rs {total:.2f}")
    purchase_id = oid(purchase_doc["_id"])
    client_id = f"{body.client_id}:paid" if getattr(body, "client_id", None) else f"purchase:{purchase_id}:paid"
    existing = await db.payments.find_one({"client_id": client_id})
    if existing:
        # A deleted paid-at-purchase payment was deliberately reversed;
        # an offline replay of the purchase must not resurrect it and
        # cut Remaining Balance again.
        if existing.get("deleted") is True:
            return
        # Replay with a corrected paid amount/date updates the one
        # linked payment instead of leaving the old cut in place.
        new_date = normalize_transaction_date(getattr(body, "transaction_date", None) or purchase_doc.get("transaction_date"), purchase_doc.get("created_at"))
        if money_round(float(existing.get("amount", 0) or 0)) != paid or str(existing.get("transaction_date") or "")[:10] != str(new_date)[:10]:
            await db.payments.update_one({"_id": existing["_id"]}, {"$set": {"amount": paid, "transaction_date": new_date}})
        return
    supplier_id = purchase_doc.get("supplier_id")
    supplier = await db.parties.find_one({"_id": ObjectId(supplier_id)}) if supplier_id and ObjectId.is_valid(supplier_id) else None
    await db.payments.insert_one({
        "party_id": supplier_id,
        "party_name": (supplier or {}).get("name", purchase_doc.get("supplier_name", "")),
        "party_type": "supplier",
        "kind": "pay",
        "amount": paid,
        "adjustment": 0,
        "note": "Paid at purchase",
        "sale_id": None,
        "purchase_id": purchase_id,
        "bill_ref": purchase_doc.get("ref_no", ""),
        "client_id": client_id,
        "user_name": user.get("name", user.get("email", "")),
        "deleted": False,
        "transaction_date": normalize_transaction_date(getattr(body, "transaction_date", None) or purchase_doc.get("transaction_date"), purchase_doc.get("created_at")),
        "created_at": now_iso(),
    })


async def _sync_purchase_paid_payment_date(purchase_id: str, transaction_date: str) -> None:
    """Paid-at-purchase cash belongs to the purchase's business date.

    Editing the purchase date without moving its linked payment left the
    Remaining Balance cut in the old period and the purchase in the new.
    Only the automatic paid-at-purchase payment moves; manual Pay
    Supplier payments keep their own business date.
    """
    rows = await db.payments.find({"purchase_id": purchase_id, "deleted": {"$ne": True}}).to_list(None)
    for row in rows:
        cid = str(row.get("client_id") or "")
        if cid.endswith(":paid") or row.get("note") == "Paid at purchase":
            await db.payments.update_one({"_id": row["_id"]}, {"$set": {"transaction_date": transaction_date}})

@api.post("/purchases", status_code=201)
async def create_purchase(body: PurchaseIn, user: Staff):
    if body.client_id:
        existing_purchase = await db.purchases.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_purchase:
            await _ensure_purchase_paid_payment(existing_purchase, body, user)
            return purchase_public(existing_purchase)
    if not body.supplier_id or not ObjectId.is_valid(body.supplier_id):
        raise HTTPException(status_code=400, detail="Supplier is required for every purchase")
    if not body.items:
        raise HTTPException(status_code=400, detail="No products to purchase")
    items = []
    total = 0.0
    for it in body.items:
        if not ObjectId.is_valid(it.product_id):
            raise HTTPException(status_code=400, detail="Invalid product")
        p = await db.products.find_one({"_id": ObjectId(it.product_id), "deleted": {"$ne": True}})
        if not p:
            raise HTTPException(status_code=400, detail="Product not found")
        if it.quantity <= 0:
            raise HTTPException(status_code=400, detail=f"Quantity must be > 0 for {p['name']}")
        if not float(it.unit_cost) >= 0:
            raise HTTPException(status_code=400, detail=f"Unit cost cannot be negative for {p['name']}")
        expiry = str(it.expiry_date or "").strip()
        expiry_required = str(p.get("category") or "").strip() in {
            str(category).strip() for category in (body.expiry_required_categories or []) if str(category).strip()
        }
        if expiry_required and not it.non_expiring:
            try:
                parsed_expiry = datetime.strptime(expiry, "%Y-%m-%d").date()
                if parsed_expiry.isoformat() != expiry:
                    raise ValueError("invalid date")
            except ValueError:
                raise HTTPException(status_code=400, detail=f"Expiry date is required for {p['name']} (YYYY-MM-DD), or mark it as non-expiring")
        elif it.non_expiring and expiry:
            raise HTTPException(status_code=400, detail=f"Non-expiring item {p['name']} must not have an expiry date")
        line_total = money_round(it.quantity * it.unit_cost)
        total += line_total
        items.append({
            "product_id": it.product_id,
            "name": p["name"],
            "quantity": it.quantity,
            "unit_cost": it.unit_cost,
            "line_total": line_total,
            "batch_number": str(it.batch_number or "").strip(),
            "expiry_date": expiry or None,
            "non_expiring": bool(it.non_expiring),
        })

    if money_round(float(body.paid_amount or 0)) > money_round(total) + 0.004:
        raise HTTPException(status_code=400, detail=f"Paid amount cannot exceed purchase total Rs {money_round(total):.2f}")
    await _enforce_opening_budget_cap(total)

    supplier_name = "—"
    if body.supplier_id and ObjectId.is_valid(body.supplier_id):
        s = await db.parties.find_one({"_id": ObjectId(body.supplier_id)})
        if s:
            supplier_name = s["name"]

    seq = await next_seq("purchase")
    created_at = now_iso()
    doc = {
        "ref_no": f"PO-{seq:05d}",
        "items": items,
        "supplier_id": body.supplier_id,
        "supplier_name": supplier_name,
        "total": money_round(total),
        "paid_amount": money_round(float(body.paid_amount or 0)),
        "note": body.note,
        "user_name": user.get("name", user["email"]),
        "client_id": body.client_id,
        "deleted": False,
        "transaction_date": normalize_transaction_date(body.transaction_date, created_at),
        "created_at": created_at,
    }
    res = await db.purchases.insert_one(doc)
    doc["_id"] = res.inserted_id

    for it in body.items:
        product = await db.products.find_one({"_id": ObjectId(it.product_id), "deleted": {"$ne": True}})
        layers = await _ensure_cost_layers(product or {})
        # Completing negative stock reprices the pending sale first;
        # only the residual becomes a stock layer (no phantom lot).
        residual = await _allocate_stock_in(
            it.product_id, float(it.quantity), float(it.unit_cost), oid(doc["_id"]),
            it.batch_number, it.expiry_date, it.non_expiring,
        )
        layers = _append_cost_layer(layers, residual, it.unit_cost, oid(doc["_id"]), it.batch_number, it.expiry_date, it.non_expiring)
        await db.products.update_one(
            {"_id": ObjectId(it.product_id)},
            {"$inc": {"quantity": it.quantity},
             "$set": {"purchase_price": it.unit_cost, "cost_layers": layers, "updated_at": now_iso()}},
        )
    await _ensure_purchase_paid_payment(doc, body, user)
    return purchase_public(doc)


async def _purchase_returned_map(purchase_id: str) -> dict:
    rets = await db.purchase_returns.find(
        {"purchase_id": purchase_id, "deleted": {"$ne": True}}
    ).to_list(None)
    returned: dict = {}
    for r in rets:
        for it in r.get("items", []):
            returned[it["product_id"]] = returned.get(it["product_id"], 0) + it["quantity"]
    return returned


@api.delete("/purchases/{purchase_id}")
async def delete_purchase(purchase_id: str, _: AdminOnly):
    if not ObjectId.is_valid(purchase_id):
        raise HTTPException(status_code=404, detail="Purchase not found")
    purchase = await db.purchases.find_one({"_id": ObjectId(purchase_id)})
    if not purchase or purchase.get("deleted"):
        raise HTTPException(status_code=404, detail="Purchase not found")
    linked_payments = await _linked_bill_payments(purchase_id=purchase_id)
    if linked_payments:
        raise HTTPException(status_code=400, detail=f"Cannot delete purchase: {len(linked_payments)} payment(s) totalling Rs {_linked_payments_total(linked_payments):.2f} are linked to this bill. Delete/reverse those payments first, otherwise the supplier balance keeps a phantom credit.")
    returned = await _purchase_returned_map(purchase_id)  # product_id -> qty returned to supplier
    # Validate stock and this purchase's own remaining lot before changing anything.
    original_by_product: dict[str, float] = {}
    for it in purchase.get("items", []):
        original_by_product[it["product_id"]] = original_by_product.get(it["product_id"], 0.0) + float(it.get("quantity", 0) or 0)
    # Returns are totals per product, so subtract them only after aggregating
    # duplicate purchase lines for that product.
    required_by_product = {
        product_id: max(0.0, original_qty - float(returned.get(product_id, 0) or 0))
        for product_id, original_qty in original_by_product.items()
    }
    for product_id, required in required_by_product.items():
        if required <= 0:
            continue
        prod = await db.products.find_one({"_id": ObjectId(product_id)})
        # Units allocated to pending negative sales are this purchase's
        # units too, even though they are not in stock layers.
        allocated = await _allocated_qty(purchase_id, product_id)
        if not prod or float(prod.get("quantity", 0) or 0) + allocated + 1e-9 < required:
            raise HTTPException(status_code=400, detail="Cannot delete purchase: stock has already been used")
        layers = await _ensure_cost_layers(prod)
        if _purchase_lot_quantity(layers, purchase_id) + allocated + 1e-9 < required:
            raise HTTPException(status_code=400, detail="Cannot delete purchase safely: its original stock lot has been used or cannot be reconciled. Other lots were left untouched.")
    # Reverse each product's purchase lot once. Aggregate duplicate lines first:
    # supplier returns are tracked by product, not by individual duplicate line.
    for product_id, net_in in required_by_product.items():
        if net_in <= 0:
            continue
        prod = await db.products.find_one({"_id": ObjectId(product_id)})
        layers = await _ensure_cost_layers(prod or {})
        lot_qty = _purchase_lot_quantity(layers, purchase_id)
        # Deallocate first: sale profit returns to provisional pending.
        await _deallocate_stock_in(purchase_id, product_id, quantity=max(0.0, net_in - lot_qty))
        layers = _remove_purchase_lot(layers, min(net_in, lot_qty), purchase_id)
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$inc": {"quantity": -net_in}, "$set": {"cost_layers": layers, "updated_at": now_iso()}},
        )
    # Cascade: remove this purchase's supplier returns from the books too.
    await db.purchase_returns.update_many({"purchase_id": purchase_id}, {"$set": {"deleted": True}})
    await db.purchases.update_one({"_id": ObjectId(purchase_id)}, {"$set": {"deleted": True}})
    return {"ok": True}


@api.put("/purchases/{purchase_id}")
async def edit_purchase(purchase_id: str, body: PurchaseIn, _: AdminOnly):
    if not body.supplier_id or not ObjectId.is_valid(body.supplier_id):
        raise HTTPException(status_code=400, detail="Supplier is required for every purchase")
    if not ObjectId.is_valid(purchase_id):
        raise HTTPException(status_code=404, detail="Purchase not found")
    purchase = await db.purchases.find_one({"_id": ObjectId(purchase_id)})
    if not purchase or purchase.get("deleted"):
        raise HTTPException(status_code=404, detail="Purchase not found")
    transaction_date = normalize_transaction_date(body.transaction_date, purchase.get("transaction_date") or purchase.get("created_at"))
    if not body.items:
        raise HTTPException(status_code=400, detail="Purchase must have at least one item")

    returned = await _purchase_returned_map(purchase_id)
    if returned:
        raise HTTPException(status_code=400, detail="This purchase has supplier returns. Handle them before editing.")

    # Original purchase lots may be partly sold already. That must not block
    # an edit that only ADDS products (or increases a line): such an edit is
    # applied as a delta below. Reversing the whole lot is only required
    # when an original line itself is reduced/changed.
    required_by_product: dict[str, float] = {}
    for old in purchase.get("items", []):
        required_by_product[old["product_id"]] = required_by_product.get(old["product_id"], 0.0) + float(old.get("quantity", 0) or 0)
    full_lot_available = True
    for product_id, required in required_by_product.items():
        prod = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        allocated = await _allocated_qty(purchase_id, product_id)
        if not prod or float(prod.get("quantity", 0) or 0) + allocated + 1e-9 < required:
            full_lot_available = False
            break
        layers = await _ensure_cost_layers(prod)
        if _purchase_lot_quantity(layers, purchase_id) + allocated + 1e-9 < required:
            full_lot_available = False
            break

    items = []
    total = 0.0
    for it in body.items:
        if not ObjectId.is_valid(it.product_id):
            raise HTTPException(status_code=400, detail="Invalid product")
        p = await db.products.find_one({"_id": ObjectId(it.product_id), "deleted": {"$ne": True}})
        if not p:
            raise HTTPException(status_code=400, detail="Product not found")
        if it.quantity <= 0:
            raise HTTPException(status_code=400, detail=f"Quantity must be > 0 for {p['name']}")
        if not float(it.unit_cost) >= 0:
            raise HTTPException(status_code=400, detail=f"Unit cost cannot be negative for {p['name']}")
        expiry = str(it.expiry_date or "").strip()
        expiry_required = str(p.get("category") or "").strip() in {
            str(category).strip() for category in (body.expiry_required_categories or []) if str(category).strip()
        }
        if expiry_required and not it.non_expiring:
            try:
                parsed_expiry = datetime.strptime(expiry, "%Y-%m-%d").date()
                if parsed_expiry.isoformat() != expiry:
                    raise ValueError("invalid date")
            except ValueError:
                raise HTTPException(status_code=400, detail=f"Expiry date is required for {p['name']} (YYYY-MM-DD), or mark it as non-expiring")
        elif it.non_expiring and expiry:
            raise HTTPException(status_code=400, detail=f"Non-expiring item {p['name']} must not have an expiry date")
        line_total = money_round(it.quantity * it.unit_cost)
        total += line_total
        items.append({
            "product_id": it.product_id,
            "name": p["name"],
            "quantity": it.quantity,
            "unit_cost": it.unit_cost,
            "line_total": line_total,
            "batch_number": str(it.batch_number or "").strip(),
            "expiry_date": expiry or None,
            "non_expiring": bool(it.non_expiring),
        })

    # Check the budget before stock layers are touched, so rejection is safe.
    await _enforce_opening_budget_cap(total, exclude_purchase_id=purchase_id)

    linked_payments = await _linked_bill_payments(purchase_id=purchase_id)
    if linked_payments:
        paid_total = _linked_payments_total(linked_payments)
        if str(body.supplier_id or "") != str(purchase.get("supplier_id") or ""):
            raise HTTPException(status_code=400, detail=f"Cannot change the supplier on a purchase with linked payments (Rs {paid_total:.2f} paid). Delete/reverse those payments first.")
        if paid_total > money_round(total) + 0.004:
            raise HTTPException(status_code=400, detail=f"Purchase total cannot be reduced below the Rs {paid_total:.2f} already paid on this bill. Delete/reverse the payment first.")

    supplier = await db.parties.find_one({"_id": ObjectId(body.supplier_id), "deleted": {"$ne": True}})
    supplier_name = supplier.get("name", "—") if supplier else "—"

    if not full_lot_available:
        # Delta path: original lines unchanged, only additions/increases.
        try:
            additions = purchase_edit_additions(purchase.get("items", []), items)
        except ValueError:
            raise HTTPException(status_code=400, detail="Cannot edit purchase: stock from this purchase has already been used, so its original items cannot be reduced or changed. Adding other products is allowed. Other lots were left untouched.")
        await db.purchases.update_one(
            {"_id": ObjectId(purchase_id)},
            {"$set": {
                "items": items,
                "supplier_id": body.supplier_id,
                "supplier_name": supplier_name,
                "total": money_round(total),
                "note": body.note,
                "transaction_date": transaction_date,
                "edited_at": now_iso(),
            }},
        )
        for it in additions:
            prod = await db.products.find_one({"_id": ObjectId(it["product_id"]), "deleted": {"$ne": True}})
            if not prod:
                continue
            layers = await _ensure_cost_layers(prod)
            residual = await _allocate_stock_in(it["product_id"], float(it["quantity"]), float(it["unit_cost"]), purchase_id, it.get("batch_number", ""), it.get("expiry_date"), it.get("non_expiring", False))
            layers = _append_cost_layer(layers, residual, it["unit_cost"], purchase_id, it.get("batch_number", ""), it.get("expiry_date"), it.get("non_expiring", False))
            await db.products.update_one(
                {"_id": ObjectId(it["product_id"])},
                {"$inc": {"quantity": it["quantity"]},
                 "$set": {"purchase_price": it["unit_cost"], "cost_layers": layers, "updated_at": now_iso()}},
            )
        await _sync_purchase_paid_payment_date(purchase_id, transaction_date)
        updated = await db.purchases.find_one({"_id": ObjectId(purchase_id)})
        return purchase_public(updated)

    # Reverse each product's original lot once. Duplicate lines for the same
    # product share a purchase_id; removing per line could subtract that lot twice.
    for product_id, old_qty in required_by_product.items():
        prod = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        if not prod:
            continue
        layers = await _ensure_cost_layers(prod)
        lot_qty = _purchase_lot_quantity(layers, purchase_id)
        await _deallocate_stock_in(purchase_id, product_id, quantity=max(0.0, old_qty - lot_qty))
        layers = _remove_purchase_lot(layers, min(old_qty, lot_qty), purchase_id)
        next_qty = float(prod.get("quantity", 0) or 0) - old_qty
        layers = await _ensure_cost_layers({**prod, "quantity": next_qty, "cost_layers": layers})
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$set": {"quantity": round(next_qty, 8), "cost_layers": layers, "updated_at": now_iso()}},
        )

    await db.purchases.update_one(
        {"_id": ObjectId(purchase_id)},
        {"$set": {
            "items": items,
            "supplier_id": body.supplier_id,
            "supplier_name": supplier_name,
            "total": money_round(total),
            "note": body.note,
            "transaction_date": transaction_date,
            "edited_at": now_iso(),
        }},
    )

    # Apply the replacement lines as the edited purchase's cost lots.
    for it in body.items:
        product_id = it.product_id
        prod = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        if not prod:
            continue
        layers = await _ensure_cost_layers(prod)
        residual = await _allocate_stock_in(product_id, float(it.quantity), float(it.unit_cost), purchase_id, it.batch_number, it.expiry_date, it.non_expiring)
        layers = _append_cost_layer(layers, residual, it.unit_cost, purchase_id, it.batch_number, it.expiry_date, it.non_expiring)
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$inc": {"quantity": it.quantity},
             "$set": {"purchase_price": it.unit_cost, "cost_layers": layers, "updated_at": now_iso()}},
        )
    await _sync_purchase_paid_payment_date(purchase_id, transaction_date)
    updated = await db.purchases.find_one({"_id": ObjectId(purchase_id)})
    return purchase_public(updated)

# ---------------------------------------------------------------------------
# Expenses (two buckets)
# ---------------------------------------------------------------------------
def expense_public(d: dict) -> dict:
    return {
        "id": oid(d["_id"]),
        "title": d.get("title"),
        "category": d.get("category", "Other"),
        "bucket": d.get("bucket", "operating"),
        "amount": money_round(float(d.get("amount", 0) or 0)),
        "note": d.get("note", ""),
        "user_name": d.get("user_name", ""),
        "client_id": d.get("client_id"),
        "created_at": d.get("created_at"),
        "transaction_date": (
            _row_business_day(d, -300, "transaction_date").isoformat()
            if _row_business_day(d, -300, "transaction_date") else ""
        ),
        "deleted": d.get("deleted") is True,
    }


@api.get("/expenses")
async def list_expenses(_: Staff, bucket: Optional[ExpenseBucket] = None):
    q: dict = {"deleted": {"$ne": True}}
    if bucket:
        q["bucket"] = bucket.value
    docs = dedupe_rows(await db.expenses.find(q).to_list(None))
    docs.sort(
        key=lambda d: (
            _row_business_day(d, -300, "transaction_date").isoformat()
            if _row_business_day(d, -300, "transaction_date") else "",
            str(d.get("created_at") or ""),
            str(d.get("_id") or ""),
        ),
        reverse=True,
    )
    return [expense_public(d) for d in docs]


@api.post("/expenses", status_code=201)
async def create_expense(body: ExpenseIn, user: Staff):
    if body.client_id:
        existing_expense = await db.expenses.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_expense:
            return expense_public(existing_expense)
    doc = body.model_dump()
    doc["bucket"] = body.bucket.value
    doc["amount"] = money_round(body.amount)
    created_at = now_iso()
    doc["transaction_date"] = normalize_transaction_date(body.transaction_date, created_at)
    doc.update({"deleted": False, "user_name": user.get("name", user["email"]), "created_at": created_at})
    res = await db.expenses.insert_one(doc)
    doc["_id"] = res.inserted_id
    return expense_public(doc)


@api.delete("/expenses/{expense_id}")
async def delete_expense(expense_id: str, _: AdminOnly):
    await db.expenses.update_one({"_id": ObjectId(expense_id)}, {"$set": {"deleted": True}})
    return {"ok": True}


@api.put("/expenses/{expense_id}")
async def edit_expense(expense_id: str, body: ExpenseIn, _: AdminOnly):
    if not ObjectId.is_valid(expense_id): raise HTTPException(status_code=404, detail="Expense not found")
    existing = await db.expenses.find_one({"_id": ObjectId(expense_id), "deleted": {"$ne": True}})
    if not existing: raise HTTPException(status_code=404, detail="Expense not found")
    update = body.model_dump(); update["bucket"] = body.bucket.value; update["amount"] = money_round(body.amount)
    if not update.get("client_id"):
        update.pop("client_id", None)  # an edit must not erase the idempotency id
    update["transaction_date"] = normalize_transaction_date(body.transaction_date, existing.get("transaction_date") or existing.get("created_at"))
    update["edited_at"] = now_iso()
    await db.expenses.update_one({"_id": ObjectId(expense_id)}, {"$set": update})
    return expense_public(await db.expenses.find_one({"_id": ObjectId(expense_id)}))


# ---------------------------------------------------------------------------
# Returns / refunds
# ---------------------------------------------------------------------------
def return_public(d: dict) -> dict:
    return {
        "id": oid(d["_id"]),
        "ref_no": d.get("ref_no"),
        "sale_id": d.get("sale_id"),
        "customer_id": d.get("customer_id"),
        "invoice_no": d.get("invoice_no"),
        "customer_name": d.get("customer_name", "Walk-in"),
        "items": d.get("items", []),
        "refund_total": d.get("refund_total", 0),
        "refund_cogs": d.get("refund_cogs", 0),
        "refund_profit": d.get("refund_profit", 0),
        "reason": d.get("reason", ""),
        "user_name": d.get("user_name", ""),
        "created_at": d.get("created_at"),
    }


@api.get("/returns")
async def list_returns(_: Staff):
    docs = await db.returns.find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    return [return_public(d) for d in docs]


@api.post("/returns", status_code=201)
async def create_return(body: ReturnIn, user: Staff):
    if body.client_id:
        existing_return = await db.returns.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_return:
            return return_public(existing_return)
    if not ObjectId.is_valid(body.sale_id):
        raise HTTPException(status_code=404, detail="Sale not found")
    sale = await db.sales.find_one({"_id": ObjectId(body.sale_id), "deleted": {"$ne": True}})
    if not sale:
        raise HTTPException(status_code=404, detail="Sale not found")

    # How much was already returned per product on this sale
    prev = await db.returns.find({"sale_id": body.sale_id, "deleted": {"$ne": True}}).to_list(None)
    already: dict = {}
    for r in prev:
        for it in r.get("items", []):
            already[str(it["product_id"])] = already.get(str(it["product_id"]), 0) + float(it["quantity"])

    # Duplicate lines for one product at different prices are separate
    # price lots, consumed in bill order as returns accumulate: lines
    # 5 @ Rs100 + 5 @ Rs200, 4 already back, returning 3 more refunds
    # 1x100 + 2x200 = Rs500 gross (first-price-only gave 300, last 600).
    sale_lines_by_product: dict = {}
    sold_qty: dict = {}
    for sale_line in sale.get("items", []):
        pid = str(sale_line["product_id"])
        sale_lines_by_product.setdefault(pid, []).append(sale_line)
        sold_qty[pid] = sold_qty.get(pid, 0.0) + float(sale_line.get("quantity", 0) or 0)

    requested = _aggregate_item_quantities(body.items)
    for product_id, requested_qty in requested.items():
        if product_id not in sold_qty:
            raise HTTPException(status_code=400, detail="Item was not part of this sale")
        remaining = sold_qty[product_id] - already.get(product_id, 0)
        if requested_qty > remaining + 1e-9:
            name = sale_lines_by_product[product_id][0].get("name", "Item")
            raise HTTPException(status_code=400, detail=f"Only {remaining} of {name} can be returned")

    prior_refund_total = money_round(sum(float(r.get("refund_total", 0) or 0) for r in prev))
    completes_bill = all(
        abs((already.get(pid, 0.0) + requested.get(pid, 0.0)) - qty) <= 1e-9
        for pid, qty in sold_qty.items()
    )
    pending_items = []
    gross_total = 0.0
    refund_cogs = 0.0
    running = dict(already)
    for it in body.items:
        if it.quantity <= 0:
            continue
        pid = str(it.product_id)
        lines = sale_lines_by_product.get(pid)
        if not lines:
            raise HTTPException(status_code=400, detail="Item was not part of this sale")
        try:
            segments = price_lot_segments(
                lines, already_returned_qty=running.get(pid, 0.0), return_qty=float(it.quantity),
            )
        except ValueError:
            remaining = sold_qty[pid] - running.get(pid, 0.0)
            raise HTTPException(status_code=400, detail=f"Only {remaining} of {lines[0].get('name', 'Item')} can be returned")
        original_layers = []
        for line in lines:
            original_layers.extend(_sale_item_cost_layers(line))
        segment_offset = running.get(pid, 0.0)
        for segment in segments:
            segment_qty = float(segment["quantity"])
            return_layers = _cost_layer_slice(original_layers, segment_offset, segment_qty)
            segment_offset += segment_qty
            line_cogs = money_round(sum(
                float(layer.get("quantity", 0) or 0) * float(layer.get("unit_cost", 0) or 0)
                for layer in return_layers
            ))
            gross_total += float(segment["gross_line_total"])
            refund_cogs += line_cogs
            pending_items.append({
                "product_id": pid,
                "name": segment.get("name", "Item"),
                "quantity": segment_qty,
                "unit_price": float(segment["unit_price"]),
                "purchase_price": line_cogs / segment_qty if segment_qty > 0 else 0.0,
                "cost_layers_used": return_layers,
                "gross_line_total": float(segment["gross_line_total"]),
            })
        running[pid] = running.get(pid, 0.0) + float(it.quantity)

    if not pending_items:
        raise HTTPException(status_code=400, detail="Select at least one item to return")

    # Refund is net of the bill discount, spread proportionally: a Rs1,000
    # bill with Rs100 discount was paid at Rs900, so a full return refunds
    # Rs900 and a half return Rs450 -- never more than was paid.
    bill_subtotal = float(sale.get("subtotal", 0) or 0) or sum(
        float(line.get("quantity", 0) or 0) * float(line.get("unit_price", 0) or 0)
        for line in sale.get("items", [])
    )
    refund_total = discounted_return_refund(
        gross_refund=money_round(gross_total),
        subtotal=bill_subtotal,
        total=float(sale.get("total", 0) or 0),
        prior_refund_total=prior_refund_total,
        completes_bill=completes_bill,
    )
    net_parts = allocate_net_refund([item["gross_line_total"] for item in pending_items], refund_total)
    items = [{**item, "line_total": net} for item, net in zip(pending_items, net_parts)]

    seq = await next_seq("return")
    doc = {
        "ref_no": f"RET-{seq:05d}",
        "sale_id": body.sale_id,
        "invoice_no": sale.get("invoice_no"),
        "customer_id": sale.get("customer_id"),
        "customer_name": sale.get("customer_name", "Walk-in"),
        "items": items,
        "refund_total": money_round(refund_total),
        "refund_cogs": money_round(refund_cogs),
        "refund_profit": money_round(refund_total - refund_cogs),
        "reason": body.reason,
        "user_name": user.get("name", user["email"]),
        "client_id": body.client_id,
        "deleted": False,
        "created_at": now_iso(),
    }
    res = await db.returns.insert_one(doc)
    doc["_id"] = res.inserted_id

    # Restore stock at the exact cost used by the original sale.
    for it in items:
        prod = await db.products.find_one({"_id": ObjectId(it["product_id"])})
        layers = await _ensure_cost_layers(prod or {})
        original_layers = _sale_item_cost_layers(it)
        for lot in original_layers:
            if is_pending_segment(lot):
                continue  # pending units cancel exposure, never a stock layer
            layers = _append_cost_layer(layers, float(lot.get("quantity", 0) or 0), float(lot.get("unit_cost", 0) or 0), lot.get("purchase_id"), lot.get("batch_number", ""), lot.get("expiry_date"), lot.get("non_expiring", False), lot.get("cost_unverified", False), lot.get("cost_issue"))
        await db.products.update_one(
            {"_id": ObjectId(it["product_id"])},
            {"$inc": {"quantity": it["quantity"]}, "$set": {"cost_layers": layers, "updated_at": now_iso()}},
        )
    return return_public(doc)


# ---------------------------------------------------------------------------
# Purchase returns (return stock to supplier)
# ---------------------------------------------------------------------------
def purchase_return_public(d: dict) -> dict:
    return {
        "id": oid(d["_id"]),
        "ref_no": d.get("ref_no"),
        "purchase_id": d.get("purchase_id"),
        "supplier_id": d.get("supplier_id"),
        "po_ref": d.get("po_ref"),
        "supplier_name": d.get("supplier_name", "—"),
        "items": d.get("items", []),
        "refund_total": d.get("refund_total", 0),
        "reason": d.get("reason", ""),
        "user_name": d.get("user_name", ""),
        "created_at": d.get("created_at"),
    }


@api.get("/purchase-returns")
async def list_purchase_returns(_: Staff):
    docs = await db.purchase_returns.find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    return [purchase_return_public(d) for d in docs]


@api.post("/purchase-returns", status_code=201)
async def create_purchase_return(body: PurchaseReturnIn, user: Staff):
    if body.client_id:
        existing_pret = await db.purchase_returns.find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_pret:
            return purchase_return_public(existing_pret)
    if not ObjectId.is_valid(body.purchase_id):
        raise HTTPException(status_code=404, detail="Purchase not found")
    purchase = await db.purchases.find_one({"_id": ObjectId(body.purchase_id), "deleted": {"$ne": True}})
    if not purchase:
        raise HTTPException(status_code=404, detail="Purchase not found")

    prev = await db.purchase_returns.find({"purchase_id": body.purchase_id, "deleted": {"$ne": True}}).to_list(None)
    already: dict = {}
    for r in prev:
        for it in r.get("items", []):
            already[str(it["product_id"])] = already.get(str(it["product_id"]), 0) + float(it["quantity"])

    # Duplicate purchase lines at different costs are separate price lots,
    # consumed in bill order: lines 5 @ Rs80 + 5 @ Rs120 with the first lot
    # already returned, returning 2 more credits 2x120 = Rs240, not 2x80.
    po_lines_by_product: dict = {}
    purchased_qty: dict = {}
    for po_line in purchase.get("items", []):
        pid = str(po_line["product_id"])
        po_lines_by_product.setdefault(pid, []).append(po_line)
        purchased_qty[pid] = purchased_qty.get(pid, 0.0) + float(po_line.get("quantity", 0) or 0)

    requested = _aggregate_item_quantities(body.items)
    # Allocate every requested line to price lots first, so stock/lot checks
    # see the exact cost lots that will be removed.
    allocations = []  # (product_id, segment)
    running = {str(k): float(v) for k, v in already.items()}
    for it in body.items:
        if it.quantity <= 0:
            continue
        pid = str(it.product_id)
        lines = po_lines_by_product.get(pid)
        if not lines:
            raise HTTPException(status_code=400, detail="Item was not part of this purchase")
        try:
            segments = price_lot_segments(
                lines, already_returned_qty=running.get(pid, 0.0),
                return_qty=float(it.quantity), price_key="unit_cost",
            )
        except ValueError:
            remaining = purchased_qty[pid] - running.get(pid, 0.0)
            raise HTTPException(status_code=400, detail=f"Only {remaining} of {lines[0].get('name', 'Item')} can be returned")
        allocations.extend((pid, segment) for segment in segments)
        running[pid] = running.get(pid, 0.0) + float(it.quantity)

    for product_id, requested_qty in requested.items():
        lines = po_lines_by_product.get(str(product_id))
        if not lines:
            raise HTTPException(status_code=400, detail="Item was not part of this purchase")
        prod = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        in_stock = float(prod.get("quantity", 0)) if prod else 0
        allocated_total = await _allocated_qty(body.purchase_id, str(product_id))
        if requested_qty > in_stock + allocated_total + 1e-9:
            raise HTTPException(status_code=400, detail=f"Only {in_stock + allocated_total:g} of {lines[0].get('name', 'Item')} in stock to return")
        layers = await _ensure_cost_layers(prod or {})
        needed_by_cost: dict = {}
        for pid, segment in allocations:
            if pid == str(product_id):
                cost = float(segment["unit_cost"])
                needed_by_cost[cost] = needed_by_cost.get(cost, 0.0) + float(segment["quantity"])
        for cost, needed in needed_by_cost.items():
            lot_available = _purchase_lot_quantity_at_cost(layers, body.purchase_id, cost)
            allocated_at_cost = await _allocated_qty(body.purchase_id, str(product_id), cost)
            if needed > lot_available + allocated_at_cost + 1e-9:
                raise HTTPException(status_code=400, detail=f"Only {lot_available + allocated_at_cost:g} units from this purchase lot remain available to return")

    items = []
    refund_total = 0.0
    for pid, segment in allocations:
        segment_qty = float(segment["quantity"])
        unit_cost = float(segment["unit_cost"])
        line_total = float(segment["gross_line_total"])
        refund_total += line_total
        items.append({
            "product_id": pid,
            "name": segment.get("name", "Item"),
            "quantity": segment_qty,
            "unit_cost": unit_cost,
            "purchase_id": body.purchase_id,
            "batch_number": segment.get("batch_number", ""),
            "expiry_date": segment.get("expiry_date"),
            "non_expiring": bool(segment.get("non_expiring", False)),
            "cost_layers_used": [{
                "quantity": segment_qty,
                "unit_cost": unit_cost,
                "purchase_id": body.purchase_id,
                "batch_number": segment.get("batch_number", ""),
                "expiry_date": segment.get("expiry_date"),
                "non_expiring": bool(segment.get("non_expiring", False)),
            }],
            "line_total": line_total,
        })

    if not items:
        raise HTTPException(status_code=400, detail="Select at least one item to return")

    seq = await next_seq("purchase_return")
    doc = {
        "ref_no": f"PRET-{seq:05d}",
        "purchase_id": body.purchase_id,
        "po_ref": purchase.get("ref_no"),
        "supplier_id": purchase.get("supplier_id"),
        "supplier_name": purchase.get("supplier_name", "—"),
        "items": items,
        "refund_total": money_round(refund_total),
        "reason": body.reason,
        "user_name": user.get("name", user["email"]),
        "client_id": body.client_id,
        "deleted": False,
        "created_at": now_iso(),
    }
    res = await db.purchase_returns.insert_one(doc)
    doc["_id"] = res.inserted_id

    # Remove the exact purchase lot; units allocated to negative sales
    # deallocate back to pending instead (profit provisional again).
    for it in items:
        prod = await db.products.find_one({"_id": ObjectId(it["product_id"])})
        layers = await _ensure_cost_layers(prod or {})
        lot_qty = _purchase_lot_quantity_at_cost(layers, body.purchase_id, float(it["unit_cost"]))
        deallocated = await _deallocate_stock_in(
            body.purchase_id, str(it["product_id"]),
            quantity=max(0.0, float(it["quantity"]) - lot_qty), unit_cost=float(it["unit_cost"]),
        )
        it["deallocated_negative_qty"] = deallocated
        layers = _remove_purchase_cost_lot(
            layers, min(float(it["quantity"]), lot_qty), body.purchase_id, float(it["unit_cost"])
        )
        await db.products.update_one(
            {"_id": ObjectId(it["product_id"])},
            {"$inc": {"quantity": -it["quantity"]}, "$set": {"cost_layers": layers, "updated_at": now_iso()}},
        )
    await db.purchase_returns.update_one({"_id": doc["_id"]}, {"$set": {"items": items}})
    doc["items"] = items
    return purchase_return_public(doc)


@api.put("/returns/{return_id}", status_code=200)
async def edit_return(return_id: str, body: ReturnIn, _: AdminOnly):
    if not ObjectId.is_valid(return_id):
        raise HTTPException(status_code=404, detail="Return not found")
    row = await db.returns.find_one({"_id": ObjectId(return_id), "deleted": {"$ne": True}})
    if not row:
        raise HTTPException(status_code=404, detail="Return not found")
    if not ObjectId.is_valid(body.sale_id) or body.sale_id != row.get("sale_id"):
        raise HTTPException(status_code=400, detail="Return sale cannot be changed")
    sale = await db.sales.find_one({"_id": ObjectId(body.sale_id), "deleted": {"$ne": True}})
    if not sale:
        raise HTTPException(status_code=404, detail="Sale not found")

    prev = await db.returns.find({
        "sale_id": body.sale_id,
        "deleted": {"$ne": True},
        "_id": {"$ne": ObjectId(return_id)},
    }).to_list(None)
    # Pricing lots: this return keeps its original position. Only returns
    # created BEFORE it consume earlier price lots; later returns must not
    # re-price it (no-op edit of first of two returns 3+3 on 5@100+5@200
    # used to change refund 300 -> 400, phantom -Rs60 Remaining Balance).
    # The quantity cap still counts every other return.
    def _return_order(r: dict):
        return (str(r.get("created_at") or ""), str(r.get("_id") or ""))
    already: dict[str, float] = {}
    already_all: dict[str, float] = {}
    for previous_return in prev:
        for previous_item in previous_return.get("items", []):
            pid = str(previous_item["product_id"])
            qty_prev = float(previous_item.get("quantity", 0) or 0)
            already_all[pid] = already_all.get(pid, 0.0) + qty_prev
            if _return_order(previous_return) < _return_order(row):
                already[pid] = already.get(pid, 0.0) + qty_prev

    # Reverse the current return in memory (quantity and exact lot composition).
    current_item_qty: dict[str, float] = {}
    product_states: dict[str, dict] = {}
    # Duplicate lines at different prices are price lots in bill order
    # (see create_return); keep every line and its FIFO lots.
    sale_lines_by_product: dict = {}
    sold_qty: dict = {}
    for _line in sale.get("items", []):
        _pid = str(_line["product_id"])
        sale_lines_by_product.setdefault(_pid, []).append(_line)
        sold_qty[_pid] = sold_qty.get(_pid, 0.0) + float(_line.get("quantity", 0) or 0)
    requested = _aggregate_item_quantities(body.items)
    product_ids = set(str(item.get("product_id")) for item in row.get("items", [])) | set(requested)
    for product_id in product_ids:
        product = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        if not product:
            raise HTTPException(status_code=400, detail="Product for this return was not found")
        layers = await _ensure_cost_layers(product)
        removed_qty = 0.0
        for old_item in row.get("items", []):
            if str(old_item.get("product_id")) != product_id:
                continue
            old_qty = float(old_item.get("quantity", 0) or 0)
            used_layers = old_item.get("cost_layers_used") or [{
                "quantity": old_qty,
                "unit_cost": float(old_item.get("purchase_price", 0) or 0),
                "purchase_id": None,
            }]
            layers = _remove_cost_layer_composition(layers, used_layers)
            removed_qty += old_qty
        product_states[product_id] = {
            "product": product,
            "quantity": float(product.get("quantity", 0) or 0) - removed_qty,
            "layers": layers,
        }

    pending_items = []
    gross_total = 0.0
    refund_cogs = 0.0
    returned_in_this_edit: dict[str, float] = {}
    for it in body.items:
        qty = float(it.quantity)
        if qty <= 0:
            continue
        product_id = str(it.product_id)
        lines = sale_lines_by_product.get(product_id)
        if not lines:
            raise HTTPException(status_code=400, detail="Item was not part of this sale")
        already_qty = already.get(product_id, 0.0) + returned_in_this_edit.get(product_id, 0.0)
        if already_all.get(product_id, 0.0) + returned_in_this_edit.get(product_id, 0.0) + qty > sold_qty[product_id] + 1e-9:
            remaining = sold_qty[product_id] - already_all.get(product_id, 0.0) - returned_in_this_edit.get(product_id, 0.0)
            raise HTTPException(status_code=400, detail=f"Only {remaining:g} of {lines[0].get('name', 'Item')} can be returned")
        try:
            segments = price_lot_segments(
                lines, already_returned_qty=already_qty, return_qty=qty,
            )
        except ValueError:
            remaining = sold_qty[product_id] - already_all.get(product_id, 0.0) - returned_in_this_edit.get(product_id, 0.0)
            raise HTTPException(status_code=400, detail=f"Only {remaining:g} of {lines[0].get('name', 'Item')} can be returned")
        original_layers = []
        for line in lines:
            original_layers.extend(_sale_item_cost_layers(line))
        state = product_states[product_id]
        segment_offset = already_qty
        for segment in segments:
            segment_qty = float(segment["quantity"])
            return_layers = _cost_layer_slice(original_layers, segment_offset, segment_qty)
            segment_offset += segment_qty
            line_cogs = money_round(sum(
                float(layer.get("quantity", 0) or 0) * float(layer.get("unit_cost", 0) or 0)
                for layer in return_layers
            ))
            gross_total += float(segment["gross_line_total"])
            refund_cogs += line_cogs
            for lot in return_layers:
                if is_pending_segment(lot):
                    continue
                state["layers"] = _append_cost_layer(
                    state["layers"],
                    float(lot.get("quantity", 0) or 0),
                    float(lot.get("unit_cost", 0) or 0),
                    lot.get("purchase_id"),
                    lot.get("batch_number", ""),
                    lot.get("expiry_date"),
                    lot.get("non_expiring", False),
                    lot.get("cost_unverified", False),
                    lot.get("cost_issue"),
                )
            pending_items.append({
                "product_id": product_id,
                "name": segment.get("name", "Item"),
                "quantity": segment_qty,
                "unit_price": float(segment["unit_price"]),
                "purchase_price": line_cogs / segment_qty if segment_qty > 0 else 0.0,
                "cost_layers_used": return_layers,
                "gross_line_total": float(segment["gross_line_total"]),
            })
        returned_in_this_edit[product_id] = returned_in_this_edit.get(product_id, 0.0) + qty
        state["quantity"] += qty

    if not pending_items:
        raise HTTPException(status_code=400, detail="Select at least one item to return")

    # Net of bill discount, same rule as create_return. Other returns on
    # this bill count as prior refunds; this edit replaces its own.
    prior_refund_total = money_round(sum(float(r.get("refund_total", 0) or 0) for r in prev))
    completes_bill = all(
        abs((already_all.get(pid, 0.0) + returned_in_this_edit.get(pid, 0.0)) - qty) <= 1e-9
        for pid, qty in sold_qty.items()
    )
    bill_subtotal = float(sale.get("subtotal", 0) or 0) or sum(
        float(line.get("quantity", 0) or 0) * float(line.get("unit_price", 0) or 0)
        for line in sale.get("items", [])
    )
    refund_total = discounted_return_refund(
        gross_refund=money_round(gross_total),
        subtotal=bill_subtotal,
        total=float(sale.get("total", 0) or 0),
        prior_refund_total=prior_refund_total,
        completes_bill=completes_bill,
    )
    net_parts = allocate_net_refund([item["gross_line_total"] for item in pending_items], refund_total)
    items = [{**item, "line_total": net} for item, net in zip(pending_items, net_parts)]

    await db.returns.update_one(
        {"_id": ObjectId(return_id)},
        {"$set": {
            "items": items,
            "refund_total": money_round(refund_total),
            "refund_cogs": money_round(refund_cogs),
            "refund_profit": money_round(refund_total - refund_cogs),
            "reason": body.reason,
            "edited_at": now_iso(),
        }},
    )
    for product_id, state in product_states.items():
        clean_layers = [
            {"quantity": round(float(layer.get("quantity", 0) or 0), 8),
             "unit_cost": round(float(layer.get("unit_cost", 0) or 0), 8),
             "purchase_id": layer.get("purchase_id"),
             "batch_number": layer.get("batch_number", ""),
             "expiry_date": layer.get("expiry_date"), "non_expiring": bool(layer.get("non_expiring", False)),
              **({"cost_unverified": True, "cost_issue": layer.get("cost_issue") or "unverified_cost"} if layer.get("cost_unverified") else {})}
            for layer in state["layers"] if float(layer.get("quantity", 0) or 0) > 1e-9
        ]
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$set": {
                "quantity": round(float(state["quantity"]), 8),
                "cost_layers": clean_layers,
                "updated_at": now_iso(),
            }},
        )
    return return_public(await db.returns.find_one({"_id": ObjectId(return_id)}))


@api.delete("/returns/{return_id}")
async def delete_return(return_id: str, _: AdminOnly):
    if not ObjectId.is_valid(return_id):
        raise HTTPException(status_code=404, detail="Return not found")
    row = await db.returns.find_one({"_id": ObjectId(return_id), "deleted": {"$ne": True}})
    if not row:
        raise HTTPException(status_code=404, detail="Return not found")
    product_states: dict[str, dict] = {}
    for it in row.get("items", []):
        product_id = str(it.get("product_id") or "")
        if not ObjectId.is_valid(product_id):
            continue
        product = product_states.get(product_id)
        if product is None:
            stored = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
            if not stored:
                continue
            product = {
                "document": stored,
                "quantity": float(stored.get("quantity", 0) or 0),
                "layers": await _ensure_cost_layers(stored),
            }
            product_states[product_id] = product
        qty = float(it.get("quantity", 0) or 0)
        used_layers = it.get("cost_layers_used") or [{
            "quantity": qty,
            "unit_cost": float(it.get("purchase_price", 0) or 0),
            "purchase_id": None,
        }]
        product["quantity"] -= qty
        product["layers"] = _remove_cost_layer_composition(product["layers"], used_layers)

    await db.returns.update_one(
        {"_id": ObjectId(return_id)},
        {"$set": {"deleted": True, "deleted_at": now_iso()}},
    )
    for product_id, state in product_states.items():
        clean_layers = [
            {"quantity": round(float(layer.get("quantity", 0) or 0), 8),
             "unit_cost": round(float(layer.get("unit_cost", 0) or 0), 8),
             "purchase_id": layer.get("purchase_id"),
             "batch_number": layer.get("batch_number", ""),
             "expiry_date": layer.get("expiry_date"), "non_expiring": bool(layer.get("non_expiring", False)),
              **({"cost_unverified": True, "cost_issue": layer.get("cost_issue") or "unverified_cost"} if layer.get("cost_unverified") else {})}
            for layer in state["layers"] if float(layer.get("quantity", 0) or 0) > 1e-9
        ]
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$set": {
                "quantity": round(float(state["quantity"]), 8),
                "cost_layers": clean_layers,
                "updated_at": now_iso(),
            }},
        )
    return {"ok": True}

@api.put("/purchase-returns/{return_id}", status_code=200)
async def edit_purchase_return(return_id: str, body: PurchaseReturnIn, _: AdminOnly):
    if not ObjectId.is_valid(return_id):
        raise HTTPException(status_code=404, detail="Purchase return not found")
    row = await db.purchase_returns.find_one({"_id": ObjectId(return_id), "deleted": {"$ne": True}})
    if not row:
        raise HTTPException(status_code=404, detail="Purchase return not found")
    if body.purchase_id != row.get("purchase_id"):
        raise HTTPException(status_code=400, detail="Purchase cannot be changed")
    purchase = await db.purchases.find_one({"_id": ObjectId(body.purchase_id), "deleted": {"$ne": True}})
    if not purchase:
        raise HTTPException(status_code=404, detail="Purchase not found")

    prev = await db.purchase_returns.find({
        "purchase_id": body.purchase_id,
        "deleted": {"$ne": True},
        "_id": {"$ne": ObjectId(return_id)},
    }).to_list(None)
    # Same original-position rule as edit_return: only earlier purchase
    # returns consume earlier cost lots; cap counts every other return.
    def _return_order(r: dict):
        return (str(r.get("created_at") or ""), str(r.get("_id") or ""))
    already: dict[str, float] = {}
    already_all: dict[str, float] = {}
    for previous_return in prev:
        for previous_item in previous_return.get("items", []):
            pid = str(previous_item["product_id"])
            qty_prev = float(previous_item.get("quantity", 0) or 0)
            already_all[pid] = already_all.get(pid, 0.0) + qty_prev
            if _return_order(previous_return) < _return_order(row):
                already[pid] = already.get(pid, 0.0) + qty_prev

    # Duplicate lines at different costs are price lots in bill order
    # (see create_purchase_return).
    po_lines_by_product: dict = {}
    purchased_qty: dict = {}
    for _line in purchase.get("items", []):
        _pid = str(_line["product_id"])
        po_lines_by_product.setdefault(_pid, []).append(_line)
        purchased_qty[_pid] = purchased_qty.get(_pid, 0.0) + float(_line.get("quantity", 0) or 0)
    requested = _aggregate_item_quantities(body.items)
    product_ids = set(str(item.get("product_id")) for item in row.get("items", [])) | set(requested)
    product_states: dict[str, dict] = {}
    for product_id in product_ids:
        product = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
        if not product:
            raise HTTPException(status_code=400, detail="Product for this purchase return was not found")
        layers = await _ensure_cost_layers(product)
        restored_qty = 0.0
        for old_item in row.get("items", []):
            if str(old_item.get("product_id")) != product_id:
                continue
            old_qty = float(old_item.get("quantity", 0) or 0)
            old_layers = old_item.get("cost_layers_used") or [{
                "quantity": old_qty,
                "unit_cost": float(old_item.get("unit_cost", 0) or 0),
                "purchase_id": body.purchase_id,
            }]
            for lot in old_layers:
                layers = _append_cost_layer(
                    layers,
                    float(lot.get("quantity", 0) or 0),
                    float(lot.get("unit_cost", 0) or 0),
                    lot.get("purchase_id") or body.purchase_id,
                    lot.get("batch_number", ""),
                    lot.get("expiry_date"),
                    lot.get("non_expiring", False),
                    lot.get("cost_unverified", False),
                    lot.get("cost_issue"),
                )
            restored_qty += old_qty
        product_states[product_id] = {
            "quantity": float(product.get("quantity", 0) or 0) + restored_qty,
            "layers": layers,
        }

    items = []
    total = 0.0
    returned_in_this_edit: dict[str, float] = {}
    for it in body.items:
        qty = float(it.quantity)
        if qty <= 0:
            continue
        product_id = str(it.product_id)
        lines = po_lines_by_product.get(product_id)
        if not lines:
            raise HTTPException(status_code=400, detail="Item was not part of this purchase")
        already_qty = already.get(product_id, 0.0) + returned_in_this_edit.get(product_id, 0.0)
        if already_all.get(product_id, 0.0) + returned_in_this_edit.get(product_id, 0.0) + qty > purchased_qty[product_id] + 1e-9:
            remaining = purchased_qty[product_id] - already_all.get(product_id, 0.0) - returned_in_this_edit.get(product_id, 0.0)
            raise HTTPException(status_code=400, detail=f"Only {remaining:g} of {lines[0].get('name', 'Item')} can be returned")
        try:
            segments = price_lot_segments(
                lines, already_returned_qty=already_qty, return_qty=qty,
                price_key="unit_cost",
            )
        except ValueError:
            remaining = purchased_qty[product_id] - already_all.get(product_id, 0.0) - returned_in_this_edit.get(product_id, 0.0)
            raise HTTPException(status_code=400, detail=f"Only {remaining:g} of {lines[0].get('name', 'Item')} can be returned")
        state = product_states[product_id]
        allocated_now = await _allocated_qty(body.purchase_id, product_id)
        old_dealloc_total = sum(float(x.get("deallocated_negative_qty", 0) or 0) for x in row.get("items", []) if str(x.get("product_id")) == product_id)
        if qty > float(state["quantity"]) + allocated_now + old_dealloc_total + 1e-9:
            raise HTTPException(status_code=400, detail=f"Only {float(state['quantity']) + allocated_now + old_dealloc_total:g} of {lines[0].get('name', 'Item')} in stock to return")
        for segment in segments:
            segment_qty = float(segment["quantity"])
            unit_cost = float(segment["unit_cost"])
            lot_available = _purchase_lot_quantity_at_cost(state["layers"], body.purchase_id, unit_cost)
            allocated_at_cost = await _allocated_qty(body.purchase_id, product_id, unit_cost)
            old_dealloc_at_cost = sum(float(x.get("deallocated_negative_qty", 0) or 0) for x in row.get("items", []) if str(x.get("product_id")) == product_id and abs(float(x.get("unit_cost", 0) or 0) - unit_cost) <= 1e-6)
            if segment_qty > lot_available + allocated_at_cost + 1e-9:
                raise HTTPException(status_code=400, detail=f"Only {lot_available + allocated_at_cost:g} units from this purchase lot remain available to return")
            # Phantom layer in state includes old deallocated units;
            # segment portion beyond real lot+old-dealloc is deallocated.
            segment_dealloc = max(0.0, segment_qty - max(0.0, lot_available - old_dealloc_at_cost))
            segment_dealloc = min(segment_qty, segment_dealloc)
            state["layers"] = _remove_purchase_cost_lot(state["layers"], segment_qty, body.purchase_id, unit_cost)
            state["quantity"] = float(state["quantity"]) - segment_qty
            line_total = float(segment["gross_line_total"])
            total += line_total
            items.append({
                "product_id": product_id,
                "name": segment.get("name", "Item"),
                "quantity": segment_qty,
                "unit_cost": unit_cost,
                "purchase_id": body.purchase_id,
                "batch_number": segment.get("batch_number", ""),
                "expiry_date": segment.get("expiry_date"),
                "non_expiring": bool(segment.get("non_expiring", False)),
                "cost_layers_used": [{
                    "quantity": segment_qty,
                    "unit_cost": unit_cost,
                    "purchase_id": body.purchase_id,
                    "batch_number": segment.get("batch_number", ""),
                    "expiry_date": segment.get("expiry_date"),
                    "non_expiring": bool(segment.get("non_expiring", False)),
                }],
                "line_total": line_total,
                "deallocated_negative_qty": segment_dealloc,
            })
        returned_in_this_edit[product_id] = returned_in_this_edit.get(product_id, 0.0) + qty

    if not items:
        raise HTTPException(status_code=400, detail="Select at least one item to return")

    # Reconcile allocation delta and phantom layers before writing.
    for product_id, state in product_states.items():
        old_dealloc = sum(float(x.get("deallocated_negative_qty", 0) or 0) for x in row.get("items", []) if str(x.get("product_id")) == product_id)
        new_dealloc = sum(float(x.get("deallocated_negative_qty", 0) or 0) for x in items if str(x.get("product_id")) == product_id)
        delta = new_dealloc - old_dealloc
        if delta > 1e-9:
            # More units deallocated: remove phantom layer portion.
            try:
                state["layers"] = _remove_purchase_lot(state["layers"], delta, body.purchase_id)
            except HTTPException:
                pass
            await _deallocate_stock_in(body.purchase_id, product_id, quantity=delta)
        elif delta < -1e-9:
            await _allocate_stock_in(product_id, -delta, float(next((x.get("unit_cost", 0) for x in row.get("items", []) if str(x.get("product_id")) == product_id), 0) or 0), body.purchase_id)

    await db.purchase_returns.update_one(
        {"_id": ObjectId(return_id)},
        {"$set": {
            "items": items,
            "refund_total": money_round(total),
            "reason": body.reason,
            "edited_at": now_iso(),
        }},
    )
    for product_id, state in product_states.items():
        clean_layers = [
            {"quantity": round(float(layer.get("quantity", 0) or 0), 8),
             "unit_cost": round(float(layer.get("unit_cost", 0) or 0), 8),
             "purchase_id": layer.get("purchase_id"),
             "batch_number": layer.get("batch_number", ""),
             "expiry_date": layer.get("expiry_date"), "non_expiring": bool(layer.get("non_expiring", False)),
              **({"cost_unverified": True, "cost_issue": layer.get("cost_issue") or "unverified_cost"} if layer.get("cost_unverified") else {})}
            for layer in state["layers"] if float(layer.get("quantity", 0) or 0) > 1e-9
        ]
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$set": {
                "quantity": round(float(state["quantity"]), 8),
                "cost_layers": clean_layers,
                "updated_at": now_iso(),
            }},
        )
    return purchase_return_public(await db.purchase_returns.find_one({"_id": ObjectId(return_id)}))


@api.delete("/purchase-returns/{return_id}")
async def delete_purchase_return(return_id: str, _: AdminOnly):
    if not ObjectId.is_valid(return_id):
        raise HTTPException(status_code=404, detail="Purchase return not found")
    row = await db.purchase_returns.find_one({"_id": ObjectId(return_id), "deleted": {"$ne": True}})
    if not row:
        raise HTTPException(status_code=404, detail="Purchase return not found")
    product_states: dict[str, dict] = {}
    for it in row.get("items", []):
        product_id = str(it.get("product_id") or "")
        if not ObjectId.is_valid(product_id):
            continue
        state = product_states.get(product_id)
        if state is None:
            product = await db.products.find_one({"_id": ObjectId(product_id), "deleted": {"$ne": True}})
            if not product:
                continue
            state = {
                "quantity": float(product.get("quantity", 0) or 0),
                "layers": await _ensure_cost_layers(product),
            }
            product_states[product_id] = state
        qty = float(it.get("quantity", 0) or 0)
        purchase_id = str(it.get("purchase_id") or row.get("purchase_id") or "")
        lots = it.get("cost_layers_used") or [{
            "quantity": qty,
            "unit_cost": float(it.get("unit_cost", 0) or 0),
            "purchase_id": purchase_id,
        }]
        dealloc_qty = float(it.get("deallocated_negative_qty", 0) or 0)
        residual_qty = max(0.0, qty - dealloc_qty)
        for lot in lots:
            lot_qty = min(float(lot.get("quantity", 0) or 0), residual_qty)
            residual_qty -= lot_qty
            if lot_qty <= 1e-9:
                continue
            state["layers"] = _append_cost_layer(
                state["layers"],
                lot_qty,
                float(lot.get("unit_cost", 0) or 0),
                lot.get("purchase_id") or purchase_id,
                lot.get("batch_number", ""),
                lot.get("expiry_date"),
                lot.get("non_expiring", False),
            )
        state["quantity"] += qty
        state.setdefault("reallocate", []).append((dealloc_qty, float(it.get("unit_cost", 0) or 0), purchase_id))

    await db.purchase_returns.update_one(
        {"_id": ObjectId(return_id)},
        {"$set": {"deleted": True, "deleted_at": now_iso()}},
    )
    for product_id, state in product_states.items():
        for dealloc_qty, unit_cost, purchase_id in state.get("reallocate", []):
            if dealloc_qty > 1e-9:
                await _allocate_stock_in(product_id, dealloc_qty, unit_cost, purchase_id)
    for product_id, state in product_states.items():
        clean_layers = [
            {"quantity": round(float(layer.get("quantity", 0) or 0), 8),
             "unit_cost": round(float(layer.get("unit_cost", 0) or 0), 8),
             "purchase_id": layer.get("purchase_id"),
             "batch_number": layer.get("batch_number", ""),
             "expiry_date": layer.get("expiry_date"), "non_expiring": bool(layer.get("non_expiring", False)),
              **({"cost_unverified": True, "cost_issue": layer.get("cost_issue") or "unverified_cost"} if layer.get("cost_unverified") else {})}
            for layer in state["layers"] if float(layer.get("quantity", 0) or 0) > 1e-9
        ]
        await db.products.update_one(
            {"_id": ObjectId(product_id)},
            {"$set": {
                "quantity": round(float(state["quantity"]), 8),
                "cost_layers": clean_layers,
                "updated_at": now_iso(),
            }},
        )
    return {"ok": True}

# ---------------------------------------------------------------------------
# Reports
# ---------------------------------------------------------------------------
@api.get("/reports/inventory-usage")
async def report_inventory_usage(
    _: AnyUser,
    range: str = "month",
    tz_offset_minutes: int = Query(0, ge=-840, le=840),
):
    """Return product usage for the selected local calendar range.

    Usage is net sold quantity: sales add units and customer sale-returns subtract
    returned units. The calculation stays server-side so the mobile Stock screen
    does not load the entire sales history just to render usage analytics.
    """
    _validate_report_range(range)
    try:
        start = range_start(range, tz_offset_minutes)
    except (ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD.")
    end = None
    try:
        if range.startswith("date:"):
            value = range.split(":", 1)[1]
            local_day = datetime.fromisoformat(value).replace(tzinfo=timezone.utc)
            start = local_day + timedelta(minutes=tz_offset_minutes)
            end = start + timedelta(days=1)
        elif range.startswith("date-range:"):
            parts = range.split(":")
            if len(parts) != 3:
                raise ValueError
            from_value, to_value = parts[1].strip(), parts[2].strip()
            local_from = datetime.fromisoformat(from_value).replace(tzinfo=timezone.utc) if from_value else None
            local_to = datetime.fromisoformat(to_value).replace(tzinfo=timezone.utc) if to_value else None
            if local_from and local_to and local_to < local_from:
                raise ValueError
            start = local_from + timedelta(minutes=tz_offset_minutes) if local_from else None
            end = (local_to + timedelta(days=1) + timedelta(minutes=tz_offset_minutes)) if local_to else None
    except (ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD.")
    if end is None:
        end = range_end(range, tz_offset_minutes)
    # Dedupe globally before period classification; invalid business dates
    # fall back to created_at instead of sorting into the wrong month.
    all_sales = dedupe_rows(await db.sales.find({"deleted": {"$ne": True}}).to_list(None))
    all_returns = dedupe_rows(await db.returns.find({"deleted": {"$ne": True}}).to_list(None))
    sales = [r for r in all_sales if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]
    returns = [r for r in all_returns if _row_in_period(r, start, end, tz_offset_minutes, "created_at")]
    products = dedupe_rows(await db.products.find({"deleted": {"$ne": True}}).to_list(None))
    all_lost_adjustments = dedupe_adjustments(await db.inventory_adjustments.find({"adjustment_type": {"$in": ["lost_product", "profit_product"]}, "deleted": {"$ne": True}}).to_list(None))

    usage: dict[str, dict[str, Any]] = {}
    for product in products:
        pid = str(product.get("_id"))
        usage[pid] = {"product_id": pid, "name": product.get("name", ""), "quantity": 0}

    for sale in sales:
        for item in sale.get("items", []) or []:
            pid = str(item.get("product_id") or "")
            if not pid:
                continue
            row = usage.setdefault(pid, {"product_id": pid, "name": item.get("name", ""), "quantity": 0})
            row["quantity"] += max(0, float(item.get("quantity", 0) or 0))
            if not row["name"]:
                row["name"] = item.get("name", "")

    for ret in returns:
        for item in ret.get("items", []) or []:
            pid = str(item.get("product_id") or "")
            if not pid:
                continue
            row = usage.setdefault(pid, {"product_id": pid, "name": item.get("name", ""), "quantity": 0})
            row["quantity"] -= max(0, float(item.get("quantity", 0) or 0))
            if not row["name"]:
                row["name"] = item.get("name", "")

    rows = []
    for row in usage.values():
        row["quantity"] = max(0.0, round(float(row["quantity"]), 8))
        rows.append(row)
    active = [row for row in rows if row["quantity"] > 0]
    average = (sum(row["quantity"] for row in active) / len(active)) if active else 0
    rows.sort(key=lambda x: (-x["quantity"], str(x["name"]).lower()))
    for index, row in enumerate(rows):
        qty = row["quantity"]
        row["rank"] = index + 1
        row["level"] = (
            "Low" if qty <= 0 else
            "High" if average > 0 and qty >= average * 1.5 else
            "Low" if average > 0 and qty <= average * 0.5 else
            "Medium"
        )
    return rows


@api.get("/reports/summary")
async def report_summary(_: Staff, range: str = "today", tz_offset_minutes: int = Query(0, ge=-840, le=840), date: Optional[str] = None):
    # Unknown ranges used to fall through to all-time silently (and
    # range=day got lifetime opening budget); invalid month/year 500'd
    # in range_start before the try block. Validate up front.
    if range.startswith("date:") and not date:
        date = range.split(":", 1)[1]
        range = "today"
    if range not in ("today", "day", "week", "month", "year", "all") and not range.startswith(("month:", "year:", "date-range:")):
        raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD or YYYY-MM.")
    try:
        start = range_start(range, tz_offset_minutes)
    except (ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD or YYYY-MM.")
    end = None
    try:
        if date:
            local_day = datetime.fromisoformat(date).replace(tzinfo=timezone.utc)
            start = local_day + timedelta(minutes=tz_offset_minutes)
            end = start + timedelta(days=1)
        elif range.startswith("month:"):
            value = range.split(":", 1)[1]
            local_month = datetime.strptime(value, "%Y-%m").replace(tzinfo=timezone.utc)
            start = local_month + timedelta(minutes=tz_offset_minutes)
            if local_month.month == 12:
                next_month = datetime(local_month.year + 1, 1, 1, tzinfo=timezone.utc)
            else:
                next_month = datetime(local_month.year, local_month.month + 1, 1, tzinfo=timezone.utc)
            end = next_month + timedelta(minutes=tz_offset_minutes)
        elif range.startswith("year:"):
            value = range.split(":", 1)[1]
            local_year = datetime.strptime(value, "%Y").replace(tzinfo=timezone.utc)
            start = local_year + timedelta(minutes=tz_offset_minutes)
            end = datetime(local_year.year + 1, 1, 1, tzinfo=timezone.utc) + timedelta(minutes=tz_offset_minutes)
        elif range.startswith("date-range:"):
            parts = range.split(":")
            if len(parts) != 3:
                raise ValueError
            from_value, to_value = parts[1].strip(), parts[2].strip()
            # Convert the user's local calendar dates to UTC boundaries.
            # getTimezoneOffset() is minutes to ADD to local time to obtain UTC.
            local_from = datetime.fromisoformat(from_value).replace(tzinfo=timezone.utc) if from_value else None
            local_to = datetime.fromisoformat(to_value).replace(tzinfo=timezone.utc) if to_value else None
            if local_from and local_to and local_to < local_from:
                raise ValueError
            start = local_from + timedelta(minutes=tz_offset_minutes) if local_from else None
            end = (local_to + timedelta(days=1) + timedelta(minutes=tz_offset_minutes)) if local_to else None
    except (ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD or YYYY-MM.")
    if end is None:
        end = range_end(range, tz_offset_minutes)
    # Fetch each collection once and dedupe globally BEFORE period/carry
    # classification. Deduping inside each bucket let one replayed sale,
    # return, expense or adjustment count in opening carry and again in
    # the selected period (duplicate Dec/Jan sale closing Rs180,100 instead
    # of Rs179,100). Deterministic earliest copy wins, matching offline;
    # adjustments use newest edited copy on both sides.
    all_sales = dedupe_rows(await db.sales.find({"deleted": {"$ne": True}}).to_list(None))
    all_expenses = dedupe_rows(await db.expenses.find({"deleted": {"$ne": True}}).to_list(None))
    all_purchases = dedupe_rows(await db.purchases.find({"deleted": {"$ne": True}}).to_list(None))
    all_returns = dedupe_rows(await db.returns.find({"deleted": {"$ne": True}}).to_list(None))
    all_purchase_returns = dedupe_rows(await db.purchase_returns.find({"deleted": {"$ne": True}}).to_list(None))
    all_payments = dedupe_payments(await db.payments.find({"deleted": {"$ne": True}}).to_list(None))
    products = dedupe_rows(await db.products.find({"deleted": {"$ne": True}}).to_list(None))
    # Every adjustment type: finance effect comes only from the explicit
    # accounting_target (finance_math), matching the offline report.
    all_adjustments = dedupe_adjustments(await db.inventory_adjustments.find({"deleted": {"$ne": True}}).to_list(None))

    # Sales/purchases/expenses/payments use business date; returns use
    # created_at. Invalid business dates fall back to created_at.
    sales = [r for r in all_sales if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]
    expenses = [r for r in all_expenses if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]
    purchases = [r for r in all_purchases if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]
    returns = [r for r in all_returns if _row_in_period(r, start, end, tz_offset_minutes, "created_at")]
    purchase_returns = [r for r in all_purchase_returns if _row_in_period(r, start, end, tz_offset_minutes, "created_at")]
    payments = [r for r in all_payments if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]

    # Gross Revenue is before invoice discounts (subtotal); Revenue is the
    # actual billed sale total after invoice discounts and before returns.
    def _num(value) -> float:
        try:
            return float(value or 0)
        except (TypeError, ValueError):
            return 0.0
    gross_revenue = money_round(sum(_num(s.get("subtotal", _num(s.get("total", 0)) + max(0.0, _num(s.get("discount", 0))))) for s in sales))
    sales_revenue = money_round(sum(_num(s.get("total", 0)) for s in sales))
    returns_total = money_round(sum(_num(r.get("refund_total", 0)) for r in returns))
    returns_cogs = money_round(sum(_num(r.get("refund_cogs", 0)) for r in returns))
    revenue = money_round(sales_revenue - returns_total)  # net sales after discounts and returns
    # Gross Profit must match the profit recorded by Sell for every invoice.
    # This preserves sale-level discounts and the exact purchase-cost layer used
    # when the sale was created/edited. Returns reverse the original sale profit.
    stored_sale_profit = money_round(sum(sale_profit(s) for s in sales))
    stored_return_profit = money_round(sum(return_profit(r) for r in returns))
    gross_profit = money_round(stored_sale_profit - stored_return_profit)

    cogs_goods = money_round(sum(_num(s.get("cogs", 0)) for s in sales) - returns_cogs)
    units_sold = (
        sum(sum(float(i.get("quantity", 0) or 0) for i in s.get("items", []) or []) for s in sales)
        - sum(sum(float(i.get("quantity", 0) or 0) for i in r.get("items", []) or []) for r in returns)
    )
    transactions = len(sales)

    cogs_expenses = money_round(sum(_num(e.get("amount", 0)) for e in expenses if e.get("bucket") == "cogs"))
    operating_expenses = money_round(sum(_num(e.get("amount", 0)) for e in expenses if e.get("bucket") == "operating"))
    personal_expenses = money_round(sum(_num(e.get("amount", 0)) for e in expenses if e.get("bucket") == "personal"))
    # Keep every profit component explicit before calculating Remaining Balance.
    cogs_total = money_round(cogs_goods + cogs_expenses)
    total_expenses = money_round(cogs_expenses + operating_expenses + personal_expenses)

    supplier_payments = money_round(sum(_num(p.get("amount", 0)) for p in payments if is_supplier_payment(p)))
    customer_receipts = money_round(sum(_num(p.get("amount", 0)) for p in payments if p.get("kind") == "receive"))
    supplier_refunds = money_round(sum(_num(p.get("amount", 0)) for p in payments if is_supplier_refund(p)))
    customer_refunds = money_round(sum(_num(p.get("amount", 0)) for p in payments if p.get("kind") == "customer_refund"))

    # Required store formula:
    # Remaining Balance = Net Sales - Gross Profit - Supplier Payments
    #                   - Operational Expenses - COGS Expenses
    #                   + Supplier Refunds + Opening Purchase Budget
    #                   + Monthly Expenses Budget.
    # Budgets are configured store-level values and are added exactly once
    # to the reported balance, including selected periods and All-Time.
    budget_doc = await db.budget.find_one({"_id": "singleton"})
    # All rows incl. deleted tombstones: presence of any ledger row
    # means legacy singleton must not count again (delete stays deleted).
    opening_rows = await db.opening_budget_transactions.find({}).to_list(None)
    # Use the user's local calendar dates for budget entries (the ledger stores
    # YYYY-MM-DD dates, not timestamps) so the amount is credited to its actual day.
    opening_period_start = None
    opening_period_end = None
    if date:
        opening_period_start = datetime.strptime(date, "%Y-%m-%d").date()
        opening_period_end = opening_period_start + timedelta(days=1)
    elif range.startswith("date-range:"):
        parts = range.split(":")
        if len(parts) == 3:
            opening_from, opening_to = parts[1].strip(), parts[2].strip()
            opening_period_start = datetime.strptime(opening_from, "%Y-%m-%d").date() if opening_from else None
            opening_period_end = datetime.strptime(opening_to, "%Y-%m-%d").date() + timedelta(days=1) if opening_to else None
    elif range.startswith("month:"):
        opening_period_start = datetime.strptime(range.split(":", 1)[1], "%Y-%m").date().replace(day=1)
        opening_period_end = (opening_period_start.replace(year=opening_period_start.year + 1, month=1) if opening_period_start.month == 12 else opening_period_start.replace(month=opening_period_start.month + 1))
    elif range.startswith("year:"):
        opening_period_start = datetime.strptime(range.split(":", 1)[1], "%Y").date()
        opening_period_end = opening_period_start.replace(year=opening_period_start.year + 1)
    elif range in ("today", "day", "week", "month", "year"):
        local_today = (datetime.now(timezone.utc) - timedelta(minutes=tz_offset_minutes)).date()
        if range in ("today", "day"):
            opening_period_start = local_today
            opening_period_end = local_today + timedelta(days=1)
        elif range == "week":
            opening_period_start = local_today - timedelta(days=local_today.weekday())
            opening_period_end = opening_period_start + timedelta(days=7)
        elif range == "month":
            opening_period_start = local_today.replace(day=1)
            opening_period_end = (opening_period_start.replace(year=opening_period_start.year + 1, month=1) if opening_period_start.month == 12 else opening_period_start.replace(month=opening_period_start.month + 1))
        else:
            opening_period_start = local_today.replace(month=1, day=1)
            opening_period_end = opening_period_start.replace(year=opening_period_start.year + 1)
    lost_products_cost = 0.0
    profit_products_value = 0.0
    for loss_row in all_adjustments:
        if loss_row.get("adjustment_type") not in ("lost_product", "profit_product"):
            continue
        entry_date = local_business_date(loss_row.get("date"), loss_row.get("created_at"), tz_offset_minutes)
        if entry_date is None:
            continue
        if opening_period_start is not None and entry_date < opening_period_start:
            continue
        if opening_period_end is not None and entry_date >= opening_period_end:
            continue
        if loss_row.get("adjustment_type") == "profit_product":
            profit_products_value += max(0.0, float(loss_row.get("loss_cost", 0) or 0))
        else:
            lost_products_cost += max(0.0, float(loss_row.get("loss_cost", 0) or 0))
    lost_products_cost = money_round(lost_products_cost)
    profit_products_value = money_round(profit_products_value)
    def _adjustment_in_period(row: dict) -> bool:
        entry = local_business_date(row.get("date"), row.get("created_at"), tz_offset_minutes)
        if entry is None:
            # No usable date: all-time only, like other dateless rows.
            return opening_period_start is None and opening_period_end is None
        return ((opening_period_start is None or entry >= opening_period_start)
                and (opening_period_end is None or entry < opening_period_end))

    adjustments_in_period = [row for row in all_adjustments if _adjustment_in_period(row)]

    # Partner allocations dated in the selected period cut that period's
    # Gross/Net Profit (user, 2026-12-19); all-time includes every active
    # allocation. Dateless rows belong to all-time only, like adjustments.
    all_partner_transactions = dedupe_rows(await db.partner_transactions.find(
        {"kind": "profit_allocation", "deleted": {"$ne": True}}
    ).to_list(None))
    def _allocation_in_period(row: dict) -> bool:
        entry = local_business_date(row.get("transaction_date"), row.get("created_at"), tz_offset_minutes)
        if entry is None:
            return opening_period_start is None and opening_period_end is None
        return ((opening_period_start is None or entry >= opening_period_start)
                and (opening_period_end is None or entry < opening_period_end))
    partner_allocations_in_period = [
        row for row in all_partner_transactions if _allocation_in_period(row)
    ]

    # Stock-only adjustments (accounting_target="none" or "inventory_only")
    # change quantities and FIFO inventory valuation, but do not affect P&L
    # or Remaining Balance. Financial routing is applied only when explicitly selected.
    automatic_lost_stock_rows = []
    automatic_profit_stock_rows = []
    automatic_lost_stock_deduction = money_round(sum(
        max(0.0, float(row.get("loss_cost", 0) or 0)) for row in automatic_lost_stock_rows
    ))
    automatic_profit_stock_addition = money_round(sum(
        max(0.0, float(row.get("loss_cost", 0) or 0)) for row in automatic_profit_stock_rows
    ))
    total_expenses = money_round(
        cogs_expenses + operating_expenses + personal_expenses + automatic_lost_stock_deduction)

    def stock_adjustment_detail(row: dict, direction: str) -> dict:
        product_id = str(row.get("product_id") or "")
        product_name = next(
            (p.get("name", "") for p in products if oid(p.get("_id")) == product_id), ""
        ) or row.get("product_name", "Product")
        amount = money_round(max(0.0, float(row.get("loss_cost", 0) or 0)))
        return {
            "product_id": product_id,
            "product_name": product_name,
            "date": _adjustment_date_str(row),
            "quantity": abs(float(row.get("delta", 0) or 0)),
            "reason": row.get("reason", ""),
            "purchase_cost": amount,
            "net_profit_change": -amount if direction == "loss" else amount,
        }

    automatic_lost_stock_details = [
        stock_adjustment_detail(row, "loss") for row in automatic_lost_stock_rows
    ]
    automatic_profit_stock_details = [
        stock_adjustment_detail(row, "gain") for row in automatic_profit_stock_rows
    ]
    # Stock adjustments affect account totals only when explicitly selected by
    # the admin. Older entries without these fields safely default to zero.
    # Route each ledger amount through only its named destination. Do not trust
    # the unused amount column on old/corrupted rows: this prevents a Net Profit
    # only record from changing Remaining Balance (and vice versa).
    net_profit_adjustment = money_round(sum(
        float(row.get("net_profit_adjustment", 0) or 0)
        for row in adjustments_in_period
        if row.get("accounting_target", "none") in ("net_profit", "both", "split_50_50")
    ))
    remaining_balance_adjustment = money_round(sum(
        float(row.get("remaining_balance_adjustment", 0) or 0)
        for row in adjustments_in_period
        if row.get("accounting_target", "none") in ("remaining_balance", "both", "split_50_50")
    ))

    # Selected lost-stock transfers reduce Gross Profit and, through the
    # existing Remaining Balance formula (Net Sales - Gross Profit), add the
    # exact same amount to Remaining Balance. Never add it a second time via
    # remaining_balance_adjustment.
    gross_profit_before_lost_stock = gross_profit
    lost_stock_transfers = []
    lost_stock_gross_profit_transfer = 0.0

    # Opening budget counts only once and remains permanent (user,
    # 2026-12-20): In only in its transaction period, carry in every
    # later period, delete/add/edit move it exactly once, legacy
    # singleton only when no ledger row ever existed.
    _opening_movement = opening_budget_movement(
        [{**row, "_entry_date": local_business_date(row.get("date"), row.get("created_at"), tz_offset_minutes)} for row in opening_rows],
        _num((budget_doc or {}).get("opening_amount", 0)),
        opening_period_start,
        opening_period_end,
    )
    opening_purchase_budget = _opening_movement["in_period"]
    # Monthly expense budget removed from Remaining Balance (user,
    # 2026-12-19); stored monthly_amount is ignored, not deleted.
    monthly_expenses_budget = 0.0

    # Single tested calculation source for all server-side finance totals.
    finance_totals = calculate_finance_totals(
        sales=sales,
        returns=returns,
        expenses=expenses,
        payments=payments,
        stock_adjustments=adjustments_in_period,
        opening_purchase_budget=opening_purchase_budget,
        monthly_expenses_budget=monthly_expenses_budget,
        partner_allocations=partner_allocations_in_period,
    )
    gross_revenue = finance_totals["gross_revenue"]
    sales_revenue = finance_totals["sales_revenue"]
    discount_total = finance_totals["discount_total"]
    returns_total = finance_totals["returns_total"]
    returns_cogs = finance_totals["returns_cogs"]
    revenue = finance_totals["revenue"]
    gross_profit = finance_totals["gross_profit"]
    gross_profit_before_lost_stock = finance_totals["gross_profit_before_partner_allocation"]
    cogs_goods = finance_totals["cogs_goods"]
    cogs_expenses = finance_totals["cogs_expenses"]
    operating_expenses = finance_totals["operating_expenses"]
    personal_expenses = finance_totals["personal_expenses"]
    cogs_total = money_round(cogs_goods + cogs_expenses)
    total_expenses = finance_totals["total_expenses"]
    supplier_payments = finance_totals["supplier_payments"]
    customer_receipts = finance_totals["customer_receipts"]
    supplier_refunds = finance_totals["supplier_refunds"]
    customer_refunds = finance_totals["customer_refunds"]
    net_profit_adjustment = finance_totals["net_profit_adjustment"]
    remaining_balance_adjustment = finance_totals["remaining_balance_adjustment"]
    net_profit = finance_totals["net_profit"]
    remaining_balance = finance_totals["remaining_balance"]

    # Operating expenses reduce Net Profit, not Remaining Balance.
    # Remaining Balance is a cash/budget calculation. Lost-stock transfers
    # may reduce reported Gross Profit, but must not manufacture cash by
    # increasing Remaining Balance. Use pre-transfer gross profit here.
    remaining_balance = finance_totals["remaining_balance"]

    # Selected-date Remaining Balance (user 2026-12-20): closing balance
    # = opening carry (all income in/out before the selected period)
    # + income in - income out inside the selected period. Previously
    # a period report was only that period's flow and opening budget
    # counted only in its entry month, so Month/Day Remaining Balance
    # lost the whole opening fund and prior balance.
    def _row_date(row, *keys):
        for key in keys:
            if row.get(key):
                return local_business_date(row.get(key) if key != "created_at" else None, row.get("created_at"), tz_offset_minutes)
        return local_business_date(None, row.get("created_at"), tz_offset_minutes)
    def _before(row, *keys):
        if opening_period_start is None:
            return False
        d = _row_date(row, *keys)
        return d is None or d < opening_period_start
    rb_opening_carry = 0.0
    if opening_period_start is not None:
        opening_before = _opening_movement["carry_before"]
        carry_totals = calculate_finance_totals(
            sales=[r for r in all_sales if _before(r, "transaction_date")],
            returns=[r for r in all_returns if _before(r, "created_at")],
            expenses=[r for r in all_expenses if _before(r, "transaction_date")],
            payments=[r for r in all_payments if _before(r, "transaction_date")],
            stock_adjustments=[r for r in all_adjustments if _before(r, "date")],
            opening_purchase_budget=money_round(opening_before),
        )
        rb_opening_carry = carry_totals["remaining_balance"]
    remaining_balance = money_round(rb_opening_carry + finance_totals["remaining_balance"])
    income_in = finance_totals["income_in"]
    income_out = finance_totals["income_out"]

    # Date-by-date and monthly comparison for the selected period.
    # In = (Total Sell - Gross Profit before partner allocation) +
    # supplier refunds + opening entries + positive RB adjustment
    # (user correction 2026-12-20; NOT direct revenue).
    # Out = supplier payments + COGS expenses + negative adjustment.
    _daily = {}
    def _add_day(d, inn=0.0, out=0.0):
        key = d.isoformat() if d is not None else "No date"
        row = _daily.setdefault(key, {"date": key, "income_in": 0.0, "income_out": 0.0})
        row["income_in"] += inn
        row["income_out"] += out
    for r in dedupe_rows(sales):
        _add_day(_row_date(r, "transaction_date"), inn=_num(r.get("total", 0)) - sale_profit(r))
    for r in dedupe_rows(returns):
        _add_day(_row_date(r, "created_at"), inn=-(_num(r.get("refund_total", 0)) - return_profit(r)))
    for r in payments:
        if is_supplier_payment(r):
            _add_day(_row_date(r, "transaction_date"), out=_num(r.get("amount", 0)))
        elif is_supplier_refund(r):
            _add_day(_row_date(r, "transaction_date"), inn=_num(r.get("amount", 0)))
    for r in dedupe_rows(expenses):
        if r.get("bucket") == "cogs":
            _add_day(_row_date(r, "transaction_date"), out=_num(r.get("amount", 0)))
    # Daily/monthly: opening In only on transaction date; later months
    # carry it in closing, never In again. Legacy/dateless: No date.
    for opening_row in _opening_movement["in_period_rows"]:
        _add_day(opening_row.get("_entry_date"), inn=_num(opening_row.get("amount", 0)))
    if _opening_movement["legacy_counted"] and _opening_movement["in_period"]:
        _add_day(None, inn=_opening_movement["in_period"])
    for r in dedupe_rows(adjustments_in_period):
        if str(r.get("accounting_target") or "none") in ("remaining_balance", "both", "split_50_50", "net_profit_to_remaining_balance"):
            adj = _num(r.get("remaining_balance_adjustment", 0))
            _add_day(_row_date(r, "date"), inn=max(0.0, adj), out=max(0.0, -adj))
    rb_daily = []
    _running = rb_opening_carry
    for key in sorted(_daily, key=lambda k: (k != "No date", k)):
        row = _daily[key]
        net = money_round(row["income_in"] - row["income_out"])
        _running = money_round(_running + net)
        rb_daily.append({"date": key, "income_in": money_round(row["income_in"]), "income_out": money_round(row["income_out"]), "net": net, "closing_balance": _running})
    _monthly = {}
    for row in rb_daily:
        mk = row["date"][:7] if row["date"] != "No date" else "No date"
        m = _monthly.setdefault(mk, {"month": mk, "income_in": 0.0, "income_out": 0.0, "net": 0.0, "closing_balance": row["closing_balance"]})
        m["income_in"] += row["income_in"]; m["income_out"] += row["income_out"]; m["net"] += row["net"]; m["closing_balance"] = row["closing_balance"]
    rb_monthly = [{"month": m["month"], "income_in": money_round(m["income_in"]), "income_out": money_round(m["income_out"]), "net": money_round(m["net"]), "closing_balance": m["closing_balance"]} for m in (_monthly[k] for k in sorted(_monthly, key=lambda k: (k != "No date", k)))]

    purchase_total = money_round(sum(_num(p.get("total", 0)) for p in dedupe_rows(purchases)))
    purchase_returns_total = money_round(sum(_num(r.get("refund_total", 0)) for r in dedupe_rows(purchase_returns)))
    purchase_net = money_round(purchase_total - purchase_returns_total)

    # Values returned by the report must always be explicitly derived here.
    # Previously these names were returned without being defined, causing the
    # summary endpoint to fail and the mobile app to silently use local/cache data.
    # Cash actually collected at sale: amount due after stored credit
    # applied; credit sales collect nothing until a receipt is recorded.
    cash_sales = money_round(sum(
        max(0.0, float(s.get("amount_due", float(s.get("total", 0) or 0) - float(s.get("credit_applied", 0) or 0)) or 0))
        for s in sales if not s.get("credit", False)))
    cash_sale_returns = returns_total
    purchase_return_refunds = purchase_returns_total
    net_profit = finance_totals["net_profit"]
    opening_cash = opening_purchase_budget

    low_stock = [product_public(p).model_dump() for p in products
                 if p.get("quantity", 0) <= p.get("low_stock_threshold", 5)]
    def _inventory_value(product: dict) -> float:
        # Stock quantity is authoritative for units on hand; FIFO layers
        # only set weighted-average unit cost (mirrors offline localReport).
        # Summing layer quantities understated value when layers drifted
        # from stock (stock 10, layers 5 @ Rs100 showed Rs500, not Rs1,000).
        on_hand = max(0.0, float(product.get("quantity", 0) or 0))
        if not on_hand:
            return 0.0
        layers = [layer for layer in (product.get("cost_layers") or [])
                  if float(layer.get("quantity", 0) or 0) > 0
                  and float(layer.get("unit_cost", 0) or 0) >= 0]
        layer_qty = sum(float(layer.get("quantity", 0) or 0) for layer in layers)
        if layer_qty > 0:
            unit_cost = sum(float(layer.get("quantity", 0) or 0) * float(layer.get("unit_cost", 0) or 0)
                            for layer in layers) / layer_qty
        else:
            unit_cost = float(product.get("purchase_price", 0) or 0)
        return on_hand * max(0.0, unit_cost)

    inventory_value = money_round(sum(_inventory_value(p) for p in products))
    zero_cost = zero_cost_audit(sales, products)
    return {
        "range": range,
        "revenue": revenue,
        "gross_revenue": gross_revenue,
        "discount_total": discount_total,
        "returns_total": returns_total,
        "returns_count": len(returns),
        "cogs_goods": cogs_goods,
        "cogs_expenses": cogs_expenses,
        "cogs_total": cogs_total,
        "personal_expenses": personal_expenses,
        "gross_profit": gross_profit,
        "gross_profit_before_partner_allocation": finance_totals["gross_profit_before_partner_allocation"],
        "net_profit_before_partner_allocation": finance_totals["net_profit_before_partner_allocation"],
        "partner_allocation_gross_profit": finance_totals["partner_allocation_gross_profit"],
        "partner_allocation_net_profit": finance_totals["partner_allocation_net_profit"],
        "partner_allocation_other": finance_totals["partner_allocation_other"],
        "partner_allocation_total": finance_totals["partner_allocation_total"],
        "gross_profit_before_lost_stock": gross_profit_before_lost_stock,
        "lost_stock_gross_profit_transfer": lost_stock_gross_profit_transfer,
        "lost_stock_remaining_balance_addition": lost_stock_gross_profit_transfer,
        "lost_stock_transfers": lost_stock_transfers,
        "operating_expenses": operating_expenses,
        "lost_products_cost": lost_products_cost,
        "profit_products_value": profit_products_value,
        "lost_products_net_profit_deduction": automatic_lost_stock_deduction,
        "profit_products_net_profit_addition": automatic_profit_stock_addition,
        "lost_products_net_profit_details": automatic_lost_stock_details,
        "profit_products_net_profit_details": automatic_profit_stock_details,
        "net_profit_adjustment": net_profit_adjustment,
        "remaining_balance_adjustment": remaining_balance_adjustment,
        "total_expenses": total_expenses,
        "supplier_payments": supplier_payments,
        "customer_receipts": customer_receipts,
        "supplier_refunds": supplier_refunds,
        "customer_refunds": customer_refunds,
        "cash_sales": cash_sales,
        "cash_sale_returns": money_round(cash_sale_returns),
        "opening_cash": money_round(opening_cash),
        "opening_purchase_budget": opening_purchase_budget,
        "monthly_expenses_budget": monthly_expenses_budget,
        "purchase_return_refunds": purchase_return_refunds,
        "net_profit": net_profit,
        "remaining_balance": remaining_balance,
        "remaining_balance_opening_carry": rb_opening_carry,
        "income_in": income_in,
        "income_out": income_out,
        "sales_income": finance_totals["sales_income"],
        "total_sell": finance_totals["total_sell"],
        "total_sell_minus_gross_profit_before_partner_allocation": finance_totals["total_sell_minus_gross_profit_before_partner_allocation"],
        "rb_daily": rb_daily,
        "rb_monthly": rb_monthly,
        "units_sold": units_sold,
        "transactions": transactions,
        "purchase_total": purchase_net,
        "purchase_gross": purchase_total,
        "purchase_returns_total": purchase_returns_total,
        "inventory_value": inventory_value,
        **zero_cost,
        "product_count": len(products),
        "low_stock": low_stock,
    }


@api.get("/reports/customers")
async def report_customers(_: Staff, range: str = "all", tz_offset_minutes: int = Query(0, ge=-840, le=840)):
    _validate_report_range(range)
    try:
        start = range_start(range, tz_offset_minutes)
        end = range_end(range, tz_offset_minutes)
    except (ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD or YYYY-MM.")
    # Dedupe globally before period classification. A return-only customer
    # in the period still appears (sale Nov Rs1,000, return Dec Rs300:
    # December row total -Rs300, matching December report revenue).
    all_sales = dedupe_rows(await db.sales.find({"deleted": {"$ne": True}}).to_list(None))
    all_returns = dedupe_rows(await db.returns.find({"deleted": {"$ne": True}}).to_list(None))
    sales = [r for r in all_sales if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]
    returns = [r for r in all_returns if _row_in_period(r, start, end, tz_offset_minutes, "created_at")]
    agg: dict = {}
    for sale in sales:
        key = sale.get("customer_id") or "walkin"
        row = agg.setdefault(key, {"customer_id": sale.get("customer_id"),
                                   "name": sale.get("customer_name") or "Walk-in",
                                   "orders": 0, "total": 0.0, "units": 0.0})
        row["orders"] += 1
        row["total"] += float(sale.get("total", 0) or 0)
        row["units"] += sum(float(i.get("quantity", 0) or 0) for i in sale.get("items", []) or [])
    for ret in returns:
        key = ret.get("customer_id") or "walkin"
        row = agg.setdefault(key, {"customer_id": ret.get("customer_id"),
                                   "name": ret.get("customer_name") or "Walk-in",
                                   "orders": 0, "total": 0.0, "units": 0.0})
        row["total"] -= float(ret.get("refund_total", 0) or 0)
        row["units"] -= sum(float(i.get("quantity", 0) or 0) for i in ret.get("items", []) or [])
    rows = sorted(agg.values(), key=lambda r: r["total"], reverse=True)
    for row in rows:
        row["total"] = money_round(row["total"])
        row["units"] = round(float(row["units"]), 8)
    return rows


@api.get("/reports/day-close")
async def report_day_close(user: AnyUser, range: str = "today", tz_offset_minutes: int = Query(0, ge=-840, le=840)):
    _validate_report_range(range)
    try:
        start = range_start(range, tz_offset_minutes)
        end = range_end(range, tz_offset_minutes)
    except (ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid date range. Use YYYY-MM-DD or YYYY-MM.")
    # Dedupe globally before classification. Payments use business date
    # (a receipt dated yesterday but entered today belongs yesterday, as in
    # Remaining Balance); sales use business date, returns created_at.
    all_sales = dedupe_rows(await db.sales.find({"deleted": {"$ne": True}}).to_list(None))
    all_payments = dedupe_rows(await db.payments.find({"deleted": {"$ne": True}}).to_list(None))
    all_returns = dedupe_rows(await db.returns.find({"deleted": {"$ne": True}}).to_list(None))
    sales = [r for r in all_sales if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]
    payments = [r for r in all_payments if _row_in_period(r, start, end, tz_offset_minutes, "transaction_date")]
    returns = [r for r in all_returns if _row_in_period(r, start, end, tz_offset_minutes, "created_at")]

    def summarize(sale_rows, payment_rows, return_rows):
        gross = money_round(sum(float(s.get("total", 0) or 0) for s in sale_rows))
        discount = money_round(sum(
            max(0.0, float(s.get("subtotal", float(s.get("total", 0) or 0) + float(s.get("discount", 0) or 0)) or 0)
                - float(s.get("total", 0) or 0))
            for s in sale_rows))
        units = (
            sum(sum(float(i.get("quantity", 0) or 0) for i in s.get("items", []) or []) for s in sale_rows)
            - sum(sum(float(i.get("quantity", 0) or 0) for i in r.get("items", []) or []) for r in return_rows)
        )
        # Net collected = cash actually collected: cash sales (amount due
        # after stored credit applied; credit sales excluded) + customer
        # receipts - customer refunds. Adjustments are non-cash. A sale
        # return leaves the till only when recorded as a customer refund.
        cash_sales = money_round(sum(
            max(0.0, float(s.get("amount_due", float(s.get("total", 0) or 0) - float(s.get("credit_applied", 0) or 0)) or 0))
            for s in sale_rows if not s.get("credit")))
        receipts = money_round(sum(float(p.get("amount", 0) or 0) for p in payment_rows if p.get("kind") == "receive"))
        refunds = money_round(sum(float(p.get("amount", 0) or 0) for p in payment_rows if p.get("kind") == "customer_refund"))
        return {
            "transactions": len(sale_rows), "units": round(float(units), 8), "gross_sales": gross,
            "discount": discount, "cash_sales": cash_sales, "receipts": receipts,
            "refunds": refunds, "net_collected": money_round(cash_sales + receipts - refunds),
        }

    my_id = oid(user["_id"])
    my_name = user.get("name", user["email"])
    def _mine(row, id_keys):
        row_id = next((str(row.get(k)) for k in id_keys if row.get(k)), "")
        if row_id:
            return row_id == my_id
        return str(row.get("user_name") or row.get("cashier_name") or "") == my_name
    me = {"user_name": my_name, "range": range, **summarize(
        [s for s in sales if _mine(s, ("cashier_id", "user_id"))],
        [p for p in payments if _mine(p, ("user_id",))],
        [r for r in returns if _mine(r, ("user_id",))],
    )}

    by_user = None
    if user["role"] in ("admin", "partner"):
        # Group by stable user id when present; name is only the legacy
        # fallback, so two cashiers sharing a name never double-count.
        groups: dict = {}
        def _group(row, id_keys, name_keys):
            row_id = next((str(row.get(k)) for k in id_keys if row.get(k)), "")
            name = next((str(row.get(k)) for k in name_keys if row.get(k)), "Unknown")
            key = f"id:{row_id}" if row_id else f"name:{name}"
            return groups.setdefault(key, {"user_name": name, "sales": [], "payments": [], "returns": []})
        for sale in sales:
            _group(sale, ("cashier_id", "user_id"), ("cashier_name", "user_name"))["sales"].append(sale)
        for payment in payments:
            if payment.get("kind") in ("receive", "customer_refund"):
                _group(payment, ("user_id",), ("user_name",))["payments"].append(payment)
        for ret in returns:
            _group(ret, ("user_id",), ("user_name",))["returns"].append(ret)
        by_user = [
            {"user_name": g["user_name"], **summarize(g["sales"], g["payments"], g["returns"])}
            for g in sorted(groups.values(), key=lambda g: -sum(float(r.get("total", 0) or 0) for r in g["sales"]))
        ]

    return {"me": me, "by_user": by_user}

# ---------------------------------------------------------------------------
# Store settings (name + logo) — GET is public for the login screen
# ---------------------------------------------------------------------------
async def _settings_doc() -> dict:
    doc = await db.settings.find_one({"_id": "singleton"})
    return doc or {}


@api.get("/settings")
async def get_settings():
    doc = await _settings_doc()
    return {
        "store_name": doc.get("store_name", "Surgical Store"),
        "has_logo": bool(doc.get("logo_data") or doc.get("logo_path")),
        "logo_version": doc.get("logo_version", 0),
        "search_to_add_enabled": doc.get("search_to_add_enabled", True),
        "product_categories": doc.get("product_categories", []),
    }


@api.put("/settings")
async def update_settings(body: SettingsIn, _: AdminOnly):
    updates = {}
    if body.store_name is not None:
        updates["store_name"] = body.store_name.strip()
    if body.search_to_add_enabled is not None:
        updates["search_to_add_enabled"] = body.search_to_add_enabled
    if body.product_categories is not None:
        categories = []
        seen = set()
        for value in body.product_categories:
            name = str(value or "").strip()
            key = name.casefold()
            if name and key not in seen:
                if len(name) > 60:
                    raise HTTPException(status_code=400, detail="Category names must be 60 characters or fewer")
                seen.add(key)
                categories.append(name)
        updates["product_categories"] = categories
    if not updates:
        raise HTTPException(status_code=400, detail="No settings were provided")
    await db.settings.update_one(
        {"_id": "singleton"},
        {"$set": updates},
        upsert=True,
    )
    return await get_settings()


@api.post("/settings/logo")
async def upload_logo(_: AdminOnly, file: UploadFile = File(...)):
    # Store the logo in MongoDB so the app does not depend on external object storage.
    data = await file.read()
    if len(data) > 3 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Logo must be under 3 MB")
    ctype = file.content_type or "image/png"
    if ctype not in {"image/png", "image/jpeg", "image/jpg", "image/webp"}:
        raise HTTPException(status_code=400, detail="Unsupported logo format")
    doc = await _settings_doc()
    version = doc.get("logo_version", 0) + 1
    await db.settings.update_one(
        {"_id": "singleton"},
        {"$set": {"logo_data": Binary(data), "logo_content_type": ctype,
                  "logo_version": version, "logo_path": "__mongodb__"}},
        upsert=True,
    )
    return {"ok": True, "logo_version": version}

@api.get("/settings/logo")
async def get_logo():
    doc = await _settings_doc()
    data = doc.get("logo_data")
    if data is None:
        raise HTTPException(status_code=404, detail="No logo set")
    return Response(content=bytes(data), media_type=doc.get("logo_content_type", "image/png"),
                    headers={"Cache-Control": "no-cache"})

@api.get("/")
async def root():
    return {"app": "Surgical Store Manager", "status": "ok"}



# ---------------------------------------------------------------------------
# Partner accounts and profit allocations
# ---------------------------------------------------------------------------
class PartnerIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    phone: str = Field(default="", max_length=40)
    address: str = Field(default="", max_length=300)
    note: str = Field(default="", max_length=500)
    opening_balance: float = Field(default=0, allow_inf_nan=False)
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: replay must not create the partner/opening twice


class PartnerTransactionIn(BaseModel):
    partner_id: str
    kind: str = Field(pattern="^(cash_in|cash_out|profit_allocation|profit_payment)$")
    # cash_in/cash_out: gross_profit|other. profit_allocation:
    # net_profit|gross_profit_allocation|other (legacy clients sent
    # gross_profit for allocations, meaning Net; normalized below).
    source: str = Field(default="other", pattern="^(gross_profit|gross_profit_allocation|net_profit|other)$")
    amount: float = Field(gt=0, allow_inf_nan=False)
    transaction_date: Optional[str] = None
    note: str = Field(default="", max_length=500)
    client_id: Optional[str] = Field(default=None, max_length=160)  # idempotency: replay must not move partner money twice


def _partner_public(row: dict, balance: float = 0.0) -> dict:
    return {
        "id": oid(row["_id"]), "name": row.get("name", ""),
        "phone": row.get("phone", ""), "address": row.get("address", ""),
        "note": row.get("note", ""), "created_at": row.get("created_at"),
        "client_id": row.get("client_id"),
        "balance": money_round(float(balance)),
    }


def _partner_tx_public(row: dict) -> dict:
    return {
        "id": oid(row["_id"]), "partner_id": str(row.get("partner_id", "") or ""),
        "partner_name": row.get("partner_name", ""), "kind": row.get("kind", ""),
        "source": row.get("source", "other"),
        "amount": money_round(float(row.get("amount", 0) or 0)),
        "transaction_date": str(row.get("transaction_date") or row.get("created_at") or "")[:10],
        "note": row.get("note", ""), "user_name": row.get("user_name", ""),
        "client_id": row.get("client_id"),
        "created_at": row.get("created_at"),
    }


async def _gross_profit_lifetime() -> float:
    sales = dedupe_rows(await db["sales"].find({"deleted": {"$ne": True}}).to_list(None))
    returns = dedupe_rows(await db["returns"].find({"deleted": {"$ne": True}}).to_list(None))
    sold_profit = sum(sale_profit(row) for row in sales)
    returned_profit = sum(return_profit(row) for row in returns)
    return money_round(sold_profit - returned_profit)


async def _partner_totals(partner_id: Optional[str] = None) -> dict:
    query = {"deleted": {"$ne": True}}
    if partner_id:
        # Older records may have stored partner_id as a BSON ObjectId while
        # newer records store it as a string. Include both representations so
        # balances and the detailed ledger use the same complete history.
        if ObjectId.is_valid(partner_id):
            query["$or"] = [{"partner_id": partner_id}, {"partner_id": ObjectId(partner_id)}]
        else:
            query["partner_id"] = partner_id
    rows = dedupe_rows(await db["partner_transactions"].find(query).to_list(None))
    totals = {"cash_in": 0.0, "cash_out": 0.0, "profit_allocation": 0.0, "profit_payment": 0.0}
    for row in rows:
        kind = row.get("kind")
        if kind in totals:
            totals[kind] += float(row.get("amount", 0) or 0)
    totals["balance"] = money_round(totals["cash_in"] + totals["profit_allocation"] - totals["cash_out"] - totals["profit_payment"])
    return totals


@api.get("/partners")
async def list_partners(_: AdminOnly):
    partners = await db["partners"].find({"deleted": {"$ne": True}}).sort("created_at", -1).to_list(None)
    result = []
    for partner in partners:
        totals = await _partner_totals(oid(partner["_id"]))
        result.append(_partner_public(partner, totals["balance"]))
    return result


@api.post("/partners", status_code=201)
async def create_partner(body: PartnerIn, user: AdminOnly):
    if body.client_id:
        existing_partner = await db["partners"].find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_partner:
            totals = await _partner_totals(oid(existing_partner["_id"]))
            return _partner_public(existing_partner, totals["balance"])
    doc = body.model_dump()
    doc.update({"deleted": False, "created_at": now_iso(), "created_by": user.get("name", user.get("email", ""))})
    result = await db["partners"].insert_one(doc)
    doc["_id"] = result.inserted_id
    opening = money_round(float(body.opening_balance or 0))
    if opening:
        tx = {
            "partner_id": oid(doc["_id"]), "partner_name": doc["name"],
            "kind": "cash_in" if opening > 0 else "cash_out", "amount": abs(opening),
            "client_id": f"{body.client_id}-opening" if body.client_id else None,
            "transaction_date": _store_today(),
            "note": "Opening balance", "user_name": user.get("name", user.get("email", "")),
            "created_at": now_iso(), "deleted": False,
        }
        await db["partner_transactions"].insert_one(tx)
    return _partner_public(doc, opening)


@api.put("/partners/{partner_id}")
async def update_partner(partner_id: str, body: PartnerIn, _: AdminOnly):
    if not ObjectId.is_valid(partner_id):
        raise HTTPException(status_code=404, detail="Partner not found")
    existing = await db["partners"].find_one({"_id": ObjectId(partner_id), "deleted": {"$ne": True}})
    if not existing:
        raise HTTPException(status_code=404, detail="Partner not found")
    partner_update = body.model_dump()
    if not partner_update.get("client_id"):
        partner_update.pop("client_id", None)
    # opening_balance is a create-time ledger entry, not an editable field:
    # changing it here silently did nothing to the balance. Keep the stored
    # value; balance changes go through partner transactions.
    partner_update.pop("opening_balance", None)
    await db["partners"].update_one({"_id": ObjectId(partner_id)}, {"$set": {**partner_update, "edited_at": now_iso()}})
    updated = await db["partners"].find_one({"_id": ObjectId(partner_id)})
    totals = await _partner_totals(partner_id)
    return _partner_public(updated, totals["balance"])


async def _profit_lifetime_before_partner_allocation() -> dict:
    # Use the same tested finance calculation as the Reports screen, before
    # partner allocation, so the allocation pool is never double-cut:
    # available = profit before allocation - allocations already recorded.
    sales = await db.sales.find({"deleted": {"$ne": True}}).to_list(None)
    returns = await db.returns.find({"deleted": {"$ne": True}}).to_list(None)
    expenses = await db.expenses.find({"deleted": {"$ne": True}}).to_list(None)
    stock_adjustments = await db.inventory_adjustments.find({
        "deleted": {"$ne": True},
    }).to_list(None)
    return calculate_finance_totals(
        sales=sales,
        returns=returns,
        expenses=expenses,
        payments=[],
        stock_adjustments=stock_adjustments,
    )


async def _net_profit_lifetime() -> float:
    """Net Profit before partner allocation (the allocation pool)."""
    totals = await _profit_lifetime_before_partner_allocation()
    return money_round(float(totals["net_profit_before_partner_allocation"]))


def _normalize_partner_tx_source(kind: str, source: str) -> str:
    if kind == "profit_allocation":
        if source == "gross_profit_allocation":
            return "gross_profit_allocation"
        if source == "other":
            return "other"
        # net_profit, and legacy gross_profit from old clients, mean Net.
        return "net_profit"
    if kind in ("cash_in", "cash_out"):
        return "gross_profit" if source == "gross_profit" else "other"
    return "other"


async def _check_partner_allocation_cap(body, exclude_transaction_id=None) -> None:
    """Total profit-cutting allocations cannot exceed Net Profit before
    allocation (existing cap, preserved). Gross-source allocations are also
    capped by Gross Profit before allocation. Other-source cuts neither
    profit and is not capped by the profit pool."""
    source = partner_allocation_source(
        {"kind": body.kind, "source": _normalize_partner_tx_source(body.kind, body.source)}
    )
    if source in (None, "other"):
        return
    totals = await _profit_lifetime_before_partner_allocation()
    rows = await db["partner_transactions"].find(
        {"kind": "profit_allocation", "deleted": {"$ne": True}}
    ).to_list(None)
    if exclude_transaction_id:
        rows = [row for row in rows if oid(row["_id"]) != exclude_transaction_id]
    allocated = partner_allocation_totals(rows)
    available_net = money_round(
        float(totals["net_profit_before_partner_allocation"])
        - allocated["gross"] - allocated["net"]
    )
    if money_round(body.amount) > available_net + 0.005:
        raise HTTPException(
            status_code=400,
            detail=f"Allocation exceeds available net profit ({available_net:.2f}).",
        )
    if source == "gross":
        available_gross = money_round(
            float(totals["gross_profit_before_partner_allocation"]) - allocated["gross"]
        )
        if money_round(body.amount) > available_gross + 0.005:
            raise HTTPException(
                status_code=400,
                detail=f"Allocation exceeds available gross profit ({available_gross:.2f}).",
            )


@api.get("/partners/summary")
async def partner_summary(_: AdminOnly):
    # Headline Gross/Net are AFTER allocation (they move when an allocation
    # is recorded); available is before-allocation profit minus allocations
    # already recorded, so nothing is subtracted twice.
    totals = await _profit_lifetime_before_partner_allocation()
    txs = await db["partner_transactions"].find({"deleted": {"$ne": True}}).to_list(None)
    allocated = partner_allocation_totals(txs)
    gross_before = float(totals["gross_profit_before_partner_allocation"])
    net_before = float(totals["net_profit_before_partner_allocation"])
    partners = await list_partners(_)
    return {
        "gross_profit": money_round(gross_before - allocated["gross"]),
        "gross_profit_before_partner_allocation": money_round(gross_before),
        "net_profit": money_round(net_before - allocated["gross"] - allocated["net"]),
        "net_profit_before_partner_allocation": money_round(net_before),
        "allocated_profit": money_round(allocated["gross"] + allocated["net"] + allocated["other"]),
        "allocated_gross_profit": allocated["gross"],
        "allocated_net_profit": allocated["net"],
        "allocated_other": allocated["other"],
        "available_net_profit": money_round(net_before - allocated["gross"] - allocated["net"]),
        "available_gross_profit": money_round(min(
            gross_before - allocated["gross"],
            net_before - allocated["gross"] - allocated["net"],
        )),
        "partners": partners,
    }


@api.get("/partner-transactions")
async def list_partner_transactions(_: AdminOnly, partner_id: Optional[str] = None):
    query = {"deleted": {"$ne": True}}
    if partner_id:
        # Match legacy ObjectId references as well as current string references.
        if ObjectId.is_valid(partner_id):
            query["$or"] = [{"partner_id": partner_id}, {"partner_id": ObjectId(partner_id)}]
        else:
            query["partner_id"] = partner_id
    rows = dedupe_rows(await db["partner_transactions"].find(query).to_list(None))
    rows.sort(key=lambda r: (str(r.get("transaction_date") or ""), str(r.get("created_at") or ""), str(r.get("_id") or "")), reverse=True)
    return [_partner_tx_public(row) for row in rows]


@api.post("/partner-transactions", status_code=201)
async def create_partner_transaction(body: PartnerTransactionIn, user: AdminOnly):
    if body.client_id:
        existing_tx = await db["partner_transactions"].find_one({"client_id": body.client_id, "deleted": {"$ne": True}})
        if existing_tx:
            return _partner_tx_public(existing_tx)
    if not ObjectId.is_valid(body.partner_id):
        raise HTTPException(status_code=404, detail="Partner not found")
    partner = await db["partners"].find_one({"_id": ObjectId(body.partner_id), "deleted": {"$ne": True}})
    if not partner:
        raise HTTPException(status_code=404, detail="Partner not found")
    await _check_partner_allocation_cap(body)
    if body.kind == "profit_payment":
        partner_query = {"$or": [{"partner_id": body.partner_id}, {"partner_id": ObjectId(body.partner_id)}], "deleted": {"$ne": True}}
        rows = dedupe_rows(await db["partner_transactions"].find(partner_query).to_list(None))
        allocated = sum(float(row.get("amount", 0) or 0) for row in rows if row.get("kind") == "profit_allocation")
        paid = sum(float(row.get("amount", 0) or 0) for row in rows if row.get("kind") == "profit_payment")
        if money_round(body.amount) > allocated - paid + 0.005:
            raise HTTPException(status_code=400, detail=f"Payment exceeds unpaid allocated profit ({max(0, allocated-paid):.2f}).")
    created_at = now_iso()
    doc = body.model_dump()
    doc["amount"] = money_round(body.amount)
    doc["source"] = _normalize_partner_tx_source(body.kind, body.source)
    doc["transaction_date"] = normalize_transaction_date(body.transaction_date, created_at)
    doc.update({
        "partner_name": partner.get("name", ""), "user_name": user.get("name", user.get("email", "")),
        "created_at": created_at, "deleted": False,
    })
    result = await db["partner_transactions"].insert_one(doc)
    doc["_id"] = result.inserted_id
    return _partner_tx_public(doc)


@api.put("/partner-transactions/{transaction_id}")
async def update_partner_transaction(transaction_id: str, body: PartnerTransactionIn, user: AdminOnly):
    if not ObjectId.is_valid(transaction_id):
        raise HTTPException(status_code=404, detail="Transaction not found")
    existing = await db["partner_transactions"].find_one({"_id": ObjectId(transaction_id), "deleted": {"$ne": True}})
    if not existing:
        raise HTTPException(status_code=404, detail="Transaction not found")
    if body.partner_id != str(existing.get("partner_id", "")):
        raise HTTPException(status_code=400, detail="A ledger entry cannot be moved to another partner account.")
    if not ObjectId.is_valid(body.partner_id):
        raise HTTPException(status_code=404, detail="Partner not found")
    partner = await db["partners"].find_one({"_id": ObjectId(body.partner_id), "deleted": {"$ne": True}})
    if not partner:
        raise HTTPException(status_code=404, detail="Partner not found")
    await _check_partner_allocation_cap(body, exclude_transaction_id=transaction_id)
    if body.kind == "profit_payment":
        partner_query = {"$or": [{"partner_id": body.partner_id}, {"partner_id": ObjectId(body.partner_id)}], "deleted": {"$ne": True}}
        rows = dedupe_rows(await db["partner_transactions"].find(partner_query).to_list(None))
        allocated = sum(float(row.get("amount", 0) or 0) for row in rows if row.get("kind") == "profit_allocation" and oid(row["_id"]) != transaction_id)
        paid_other = sum(float(row.get("amount", 0) or 0) for row in rows if row.get("kind") == "profit_payment" and oid(row["_id"]) != transaction_id)
        if money_round(body.amount) > allocated - paid_other + 0.005:
            raise HTTPException(status_code=400, detail=f"Payment exceeds unpaid allocated profit ({max(0, allocated-paid_other):.2f}).")
    if existing.get("kind") == "profit_allocation" or body.kind == "profit_allocation":
        # Allocated Rs1,000 and Rs800 already paid out: editing the
        # allocation down to Rs500 left Rs300 paid against nothing.
        partner_query = {"$or": [{"partner_id": body.partner_id}, {"partner_id": ObjectId(body.partner_id)}], "deleted": {"$ne": True}}
        rows = dedupe_rows(await db["partner_transactions"].find(partner_query).to_list(None))
        allocated_after = sum(float(row.get("amount", 0) or 0) for row in rows if row.get("kind") == "profit_allocation" and oid(row["_id"]) != transaction_id)
        if body.kind == "profit_allocation":
            allocated_after += money_round(body.amount)
        paid_total = sum(float(row.get("amount", 0) or 0) for row in rows if row.get("kind") == "profit_payment" and oid(row["_id"]) != transaction_id)
        if allocated_after + 0.005 < paid_total:
            raise HTTPException(status_code=400, detail=f"Allocation cannot be reduced below the Rs {paid_total:.2f} already paid to this partner. Reverse the profit payment first.")
    update = body.model_dump()
    update["amount"] = money_round(body.amount)
    update["source"] = _normalize_partner_tx_source(body.kind, body.source)
    if not update.get("client_id"):
        update.pop("client_id", None)
    update["partner_name"] = partner.get("name", "")
    update["transaction_date"] = normalize_transaction_date(body.transaction_date, existing.get("transaction_date") or existing.get("created_at"))
    update["user_name"] = user.get("name", user.get("email", ""))
    update["edited_at"] = now_iso()
    await db["partner_transactions"].update_one({"_id": ObjectId(transaction_id)}, {"$set": update})
    return _partner_tx_public(await db["partner_transactions"].find_one({"_id": ObjectId(transaction_id)}))


@api.delete("/partner-transactions/{transaction_id}")
async def delete_partner_transaction(transaction_id: str, _: AdminOnly):
    if not ObjectId.is_valid(transaction_id):
        raise HTTPException(status_code=404, detail="Transaction not found")
    row = await db["partner_transactions"].find_one({"_id": ObjectId(transaction_id), "deleted": {"$ne": True}})
    if not row:
        raise HTTPException(status_code=404, detail="Transaction not found")
    if row.get("kind") == "profit_allocation":
        partner_id = str(row.get("partner_id", "") or "")
        partner_query = {"$or": [{"partner_id": partner_id}]}
        if ObjectId.is_valid(partner_id):
            partner_query["$or"].append({"partner_id": ObjectId(partner_id)})
        partner_query["deleted"] = {"$ne": True}
        rows = dedupe_rows(await db["partner_transactions"].find(partner_query).to_list(None))
        allocated_after = sum(float(item.get("amount", 0) or 0) for item in rows if item.get("kind") == "profit_allocation" and oid(item["_id"]) != transaction_id)
        paid = sum(float(item.get("amount", 0) or 0) for item in rows if item.get("kind") == "profit_payment")
        # Deleting this allocation used to silently soft-delete the newest
        # profit payments that became unsupported -- paid money vanished
        # from the ledger. Block instead; reverse payments explicitly.
        if allocated_after + 0.005 < paid:
            raise HTTPException(status_code=400, detail=f"Allocation cannot be deleted: Rs {paid:.2f} has already been paid against this partner's allocations. Reverse the profit payment first.")
    await db["partner_transactions"].update_one({"_id": ObjectId(transaction_id)}, {"$set": {"deleted": True, "edited_at": now_iso()}})
    return {"ok": True}


@api.delete("/partners/{partner_id}")
async def delete_partner(partner_id: str, _: AdminOnly):
    if not ObjectId.is_valid(partner_id):
        raise HTTPException(status_code=404, detail="Partner not found")
    partner = await db["partners"].find_one({"_id": ObjectId(partner_id), "deleted": {"$ne": True}})
    if not partner:
        raise HTTPException(status_code=404, detail="Partner not found")
    # Remove the partner and hide all of that partner's ledger entries together.
    # Soft deletion preserves the audit trail while excluding its allocations
    # from the active business allocation total and partner balances.
    await db["partner_transactions"].update_many(
        {"$or": [{"partner_id": partner_id}, {"partner_id": ObjectId(partner_id)}], "deleted": {"$ne": True}},
        {"$set": {"deleted": True, "edited_at": now_iso()}},
    )
    await db["partners"].update_one({"_id": ObjectId(partner_id)}, {"$set": {"deleted": True, "edited_at": now_iso()}})
    return {"ok": True}

app.include_router(api)
app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
