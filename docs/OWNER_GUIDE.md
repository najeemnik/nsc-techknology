# Business Owner Guide — NiK Smart Count

Day-to-day operation of the store system. Roles: **owner** (everything),
**manager** (operations + accounting reads/writes), **staff** (selling and
lookups — no costs, profits, journal, or settings).

## First day

1. Sign in at `/` with the owner account; change the password immediately.
2. **Settings → General**: business name, address, currency (functional
   currency is fixed after first posting), fiscal year start, time zone.
3. **Settings → Design**: colors, radius, font, sidebar style, default theme,
   animation preference — the app restyles live.
4. **Accounting → Chart**: defaults are installed automatically (chart of
   accounts, default cash register "Cash on Hand", expense categories,
   fiscal periods). Post **opening balances** before any other transaction.
5. Create **categories/brands/warehouses**, then your **products** (SKU,
   prices, valuation method FIFO/wavg/specific, min stock, serial tracking).

## Selling (POS flow)

1. **Sales → New sale**: scan/type product, choose quantity & price,
   payment mode: cash / partial / installment / credit.
2. Credit sales need a **customer**; the due date follows customer terms.
3. Stock, journal (AR/revenue/COGS), and register update atomically — a
   failed line rolls the whole sale back.
4. Duplicate retries are safe: send the same `clientRef` and the original
   sale is returned instead of double-posting (used by the offline sync too).
5. **Returns**: credit note (restores sellable stock, reduces AR) or cash
   refund (pays from register); defective disposition never re-enters stock.

## Purchasing & suppliers

- **Purchases → New**: cash (register) or credit (accounts payable), optional
  due date, serials for serialized products.
- **Purchase returns** post debit notes; supplier statement shows open bills.

## Inventory

- Stock page: per-product quantities by warehouse/ownership (owned, consigned,
  repair, borrowed…), serials, movements history.
- **Transfers** between warehouses; **counts** with variance adjustments.
- Low-stock items raise notifications (threshold = `min_stock`).

## Customers & money in

- Customer statement: invoices, payments, open items, aging.
- **Receive payment** (cash/advance) with optional allocation to specific
  invoices; advances post to customer advances (2150), not revenue.

## Quick trading (multi-shop)

- Register shops, then **buy_resell / sell / custody** trades per shop.
  Inter-shop exchanges and custody (borrow/return) never create fictitious
  revenue; margins, receivables and payables appear in shop statements.
- **>100 transactions/day** is covered by an automated performance test.

## Repairs & warranties

- Repair jobs: intake → diagnosis quote → approval → delivery; parts and
  labor recorded; status notifications.
- Warranty registration with serials; expiry alerts; warranty cards print
  as PDF documents.

## Payroll

- Employees, salary structures, monthly due payments; reminders fire before
  the due date; marking paid posts expense + cash.

## Accounting (owner view)

- **Dashboard**: today's sales/purchases/profit, receivables/payables, cash,
  inventory value, low stock, overdue.
- **Journal**: review every posted entry (auto entries from modules are
  tagged with their source). Manual entries are validated (balanced, open
  period, two lines minimum).
- **Registers**: daily closing with counted cash and variance; reconciliation
  against statements.
- **Expenses**: pending → approve → pay (capex vs opex classified).
- **Drawings / capital / profit distribution** are separate from operating
  results — withdrawals never distort profit.
- **Periods**: close sequentially; closed periods refuse new postings
  (409 `period_closed`) and posted rows are trigger-locked forever.
- Full detail: `docs/ACCOUNTING_WORKFLOW.md`.

## Documents (invoices & PDFs)

- **Invoices**: templates per document type (sales, purchase, quotation,
  credit/debit notes, warranty card, repair receipt, statement); paper size
  (incl. thermal), font (auto/Vazirmatn/helvetica), QR/barcode, footer.
- Generate/reprint from each record; auto-print only if enabled in print
  preferences. Documents are stored in the database (tenant-scoped, IDOR-safe).

## Reports & export

- ~30 reports (sales, profit, profit-by-product/category, AR/AP aging,
  inventory valuation/movement, best-selling, slow-moving, GL, trial
  balance, cash flow, trading, warranty, fx, …) with date/filters.
- Export **xlsx / csv / pdf**; print via the dedicated print window.

## Notifications & automation

- Owner panel → Automation: schedule and thresholds for customer debt
  reminders (incl. Thursday summary), supplier reminders, inter-store
  settlements, low stock, rent, salary, and the daily backup.
- Owner can time-travel a run (`POST /api/automation/run`) to test schedules.
- Announcements from Office 4 and all alerts appear in the in-app feed;
  PWA push works when VAPID keys are configured.

## Offline / PWA

- Install from the browser (manifest + service worker). Sales created
  offline queue locally and sync when connectivity returns — conflicts
  resolve by server authority with idempotency keys.

## Backups (owner responsibility)

- Owner panel → **Backups**: create now, view history, verify integrity,
  run restore drills, configure schedule/retention. See
  `docs/BACKUP_AND_RECOVERY.md` — do this from day one.
