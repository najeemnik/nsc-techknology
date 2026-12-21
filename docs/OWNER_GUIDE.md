# Business Owner Guide — NiK Smart Count

Day-to-day operation of the store system. Roles: **owner** (everything),
**manager** (operations + accounting reads/writes), **staff** (selling and
lookups — no costs, profits, journal, or settings).

## Where things are (actual UI)

The owner panel at `/` has five tabs:

| Tab | What you do there |
| --- | --- |
| **Overview** | tenant info, active sessions, offline/sync status, **notifications feed** (alerts, reminders, announcements, mark-all-read) |
| **Dashboard** | 12 KPI cards (today's sales/purchases/profit, net profit, cash, inventory, receivables/payables, capital, drawings, overdue), pending/upcoming cards (repairs, inter-store, salaries, rent), interactive charts with daily/weekly/monthly/yearly + custom date range, low-stock table, and **quick actions**: sale, purchase, return, expense, quick-trade inline forms writing to the real APIs |
| **Reports** | 26 reports with date/customer/supplier/warehouse/category/product/currency/account filters, live table + totals, **xlsx / csv / pdf** export and print |
| **Invoices** | document list by type with download/reprint, designer (paper size incl. thermal, primary color, font auto/Vazirmatn/helvetica, QR/barcode/signature toggles, footer, save-as-default), live PDF preview |
| **About** | developer information (fixed facts) |

Office 4 (`/office4`, platform administrator) owns **business settings**:
general settings (business name, currency, fiscal year, security policies,
notification preferences), design/themes, module grants, businesses, users,
announcements. There is no separate owner-side Settings menu — ask your
platform administrator for those changes.

## First day

1. Sign in at `/` with the owner account; change the password immediately
   (or ask the platform admin to issue a reset).
2. Confirm the **functional currency, fiscal year and time zone** are set
   (Office 4 → General) **before** the first posting — the functional
   currency is fixed once entries exist.
3. Products, categories, brands and warehouses are created through the API
   (`docs/API.md` — `/api/inventory/...`); defaults (chart of accounts, cash
   register "Cash on Hand", expense categories, fiscal periods) are installed
   automatically on first use.
4. Post **opening balances** (`POST /api/accounting/opening`) before any
   other transaction — opening entries may only be first.

## Selling (POS flow)

1. **Dashboard → Quick sale**: pick product, quantity and price; payment
   mode cash / partial / installment / credit (credit requires a customer).
2. Stock, journal (AR/revenue/COGS) and the cash register update atomically —
   a failed line rolls the whole sale back.
3. Duplicate retries are safe: the same `clientRef` returns the original
   sale instead of double-posting (the offline sync relies on this).
4. **Quick return** posts a credit note (restores sellable stock, reduces
   AR); caps, cash refunds, exchanges and warranty returns are available via
   `POST /api/returns/sales` (defective disposition never re-enters stock).

## Purchasing, inventory, customers (API-driven)

Quick purchase (product + supplier + cost) posts cash/credit purchases from
the Dashboard. Everything else in these areas is served by the tested REST
API and documented in `docs/API.md`:

- **Inventory**: products (SKU, prices, FIFO/wavg/specific valuation, min
  stock, serials), warehouses, stock by ownership (owned/consigned/repair/
  borrowed), transfers, counts with variance, movement history. Low stock
  raises notifications (`min_stock` threshold).
- **Suppliers/customers**: master data, statements, payments with invoice
  allocation, advances (2150 — never revenue).
- **Purchase returns** post debit notes.

## Quick trading (multi-shop)

Dashboard → **Quick trade**: buy_resell / sell / custody per registered shop
(shops are created via `POST /api/trading/shops`). Inter-shop exchanges and
custody never create fictitious revenue; margins, receivables and payables
appear in shop statements. **>100 transactions/day** and concurrent sales are
covered by automated performance tests.

## Repairs, warranties, payroll (API-driven)

Repair jobs (intake → quote → approval → delivery), warranty registration
with serials and expiry alerts, and payroll (employees, due salaries, payment
postings) are fully implemented and tested at the API level
(`docs/API.md`); their operational screens are not part of the current panel
scope. Dashboard cards surface pending repairs and upcoming salaries.

## Accounting

- **Dashboard** shows today's figures, balances, overdue and low stock.
- Journal review, register closings, expense approval/payment, drawings,
  capital, and sequential period closing are ledger operations over the API
  (`/api/accounting/...`) — every posting is balanced, exact-decimal,
  trigger-locked once posted, and refused inside closed periods (409).
- Withdrawals (drawings) never touch the income statement.
- Full detail: `docs/ACCOUNTING_WORKFLOW.md`.

## Documents (invoices & PDFs)

Use the **Invoices** tab: templates per document type (sales, purchase,
quotation, credit/debit notes, warranty card, repair receipt, statement),
paper size incl. thermal rolls, auto/Vazirmatn/helvetica fonts, QR/barcode,
footer text, save-as-default, live preview. Generate/reprint happens from
each record (quick-sale flow honors `autoPrint`); documents are stored in the
database, tenant-scoped.

## Reports & export

The **Reports** tab offers all 26 reports (sales, profit,
profit-by-product/category, AR/AP aging, inventory valuation/movement,
best-selling, slow-moving, GL, trial balance, cash flow, trading, warranty,
fx, …) with filters, **xlsx / csv / pdf** export, and a print window.

## Notifications & automation

- All alerts (customer debt reminders incl. Thursday summary, supplier and
  inter-store reminders, low stock, rent, salary, backup failures, security
  signals) arrive in the **Overview → notifications feed** and, when VAPID
  keys are configured, as PWA push.
- Automation schedules/thresholds and manual time-travel runs are configured
  through the API (`GET/POST /api/automation/...`, owner-only) — see
  `docs/API.md`. Defaults are active out of the box.

## Offline / PWA

Install from the browser (manifest + service worker). Sales created offline
queue locally (Overview → sync card) and sync when connectivity returns —
conflicts resolve by server authority with idempotency keys; drafts are never
shown as confirmed.

## Backups (owner responsibility)

Backups are managed through the **owner-only API** (no panel screen):
create now, view history, verify integrity, run restore drills, configure
schedule/retention — `POST/GET /api/owner/backups`, `.../verify`,
`.../restore`, `PUT .../config` with curl examples in
`docs/BACKUP_AND_RECOVERY.md`. Do this from day one.
