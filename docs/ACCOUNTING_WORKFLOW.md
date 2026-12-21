# Accounting Workflow — Double-Entry Core

NiK Smart Count is double-entry at its core: every business transaction posts
a balanced journal entry through the accounting engine. The trial balance,
balance sheet, income statement, cash flow, AR/AP statements and the general
ledger are all derived from `journal_entries` + `journal_lines` — never from
a second, parallel bookkeeping system.

## Principles

1. **Debits = credits** on every entry (validated before insert).
2. **Exact decimals** (scale-6, no floats) end to end.
3. **Immutability**: database triggers block `UPDATE`/`DELETE` of posted
   journal rows; corrections are made with **contra/reversal entries** —
   originals remain forever, balances net to zero.
4. **Open periods only**: postings are rejected inside closed periods
   (409 `period_closed`); periods close **sequentially** with an automatic
   closing entry moving P&L to retained earnings (3300).
5. **Tenant isolation**: every query is tenant-scoped; partners, registers,
   accounts and documents never cross tenants.

## Account map (defaults, code — name)

| Code | Meaning | Typical postings |
| --- | --- | --- |
| 1010 | Cash (register account) | cash sales, purchases, payments, drawings |
| 1100 | Accounts receivable | credit sales (Dr), payments & credit notes (Cr) |
| 1150 | Supplier advances | prepayments to suppliers |
| 1200 | Inventory | purchases (Dr), COGS (Cr), returns |
| 1310 | *(not used — inventory is 1200)* | — |
| 2010/2100 | Accounts payable | credit purchases (Cr), supplier payments (Dr) |
| 2150 | Customer advances / deposits | unapplied customer money |
| 2170 | Inter-shop payable (trading) | quick-trade purchases |
| 3100 | Owner capital | opening balances, contributions |
| 3300 | Retained earnings | period closing |
| 4100/4200 | Revenue / service revenue | sales, trades (Cr) |
| 5100 | Cost of goods sold | COGS on sale/return/trade |
| 6xxx | Operating expense categories | approved expenses |

Registers (cash desks) each map to a GL cash account; transfers move money
between registers without changing total cash.

## Standard flows

### Cash sale
`Dr 1010 cash · Cr 4100 revenue` + `Dr 5100 COGS · Cr 1200 inventory`

### Credit sale
`Dr 1100 AR · Cr 4100 revenue` (+ COGS leg). Due date = customer terms.
Outstanding = `total − paid` (the same figure customer statements show).

### Customer payment
`Dr 1010 cash · Cr 1100 AR` (allocates FIFO to open invoices, or records an
advance to 2150 when unallocated). Duplicate `client_ref` posts once.

### Purchase
Cash: `Dr 1200 inventory · Cr 1010 cash` · Credit: `Dr 1200 · Cr 2100 AP`.
Historical FX: foreign-currency documents store their own rate at posting
time; later rate changes never rewrite history.

### Returns
Sales return (credit note): `Dr 4100 · Cr 1100 AR` + stock back
`Dr 1200 · Cr 5100` (COGS reversal); cash refunds credit the register.
Purchase return (debit note): `Dr 2100 · Cr 1200`.

### Expenses
`pending → approve` posts `Dr 6xxx expense · Cr 2100 AP`; `pay` posts
`Dr 2100 · Cr 1010`. Capex-classified categories post to assets/investing
instead of operating expense.

### Owner drawings & capital
Drawings: `Dr 3xxx drawings · Cr 1010` — **never** touches the income
statement. Capital contributions and profit distribution post against partner
capital accounts; profit distribution: `Dr 4xxx/3300 · Cr partner capital`.

### Quick trading
buy_resell: `Dr 1200 acq + Dr 5100 COGS · Cr 4100 revenue · Cr 1010/2170`
— shop statements keep receivable/payable separate from cash; **custody**
trades are history-only (no fictitious revenue); commission sales recognize
only the commission, not the gross principal (principal vs agent).

## Reconciliation (built in)

`GET /api/accounting/statement-reconciliation` asserts machine-checkably:

- trial balance: total debits = total credits,
- balance sheet: assets = liabilities + equity (+ current result),
- cash flow: opening + net change = closing.

Additional invariants enforced by the test suite after **every** workflow
step (`server/tests/release.test.ts`):

- GL 1100 (AR) = AR open-items statement total; GL 2100 (AP) = AP open total,
- GL 1200 (inventory) = Σ remaining stock layers × unit cost,
- income statement identity: net = revenue − expenses, and
  **gross profit (revenue − COGS) ≠ net profit** whenever operating
  expenses exist,
- failed transactions leave **zero** rows behind (full rollback),
- closed periods reject sales, purchases and manual journal entries.

## Fiscal periods & closing

1. Periods are created automatically for the fiscal year on first posting
   (`fiscalYearStart` in Office 4 → General settings).
2. Close in order: `POST /api/accounting/periods/:code/close` posts the
   closing entry (P&L → 3300) and locks the period.
3. Re-close → 409 `period_closed`; any later posting into it → 409.
4. Reversals of closed-period entries are handled through the same
   controlled paths — rows are never edited.

## Reports derived from the ledger

Trial balance, income statement, balance sheet, cash flow, general ledger,
AR/AP aging, expenses, capital/drawings, partner statement, plus operational
reports (sales, profit, inventory valuation, trading, warranty, fx) — all
tenant-scoped and exportable (xlsx/csv/pdf).
