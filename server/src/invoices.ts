import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import bwip from 'bwip-js';
import { type Db } from './db.js';
import { decSub, type Dec } from './decimal.js';
import { AccountingError, getFunctionalCurrency } from './accounting.js';
import {
  createPdf,
  drawTable,
  hexOr,
  isRtl,
  resolvePaper,
  rtlFontAvailable,
  type PaperSize,
  type PdfLocale,
  type TableColumn,
} from './pdf.js';
import { openItems } from './statements.js';
import { getDesign, getGeneral, getSetting } from './settings.js';

/**
 * Invoices & PDF documents: designer configuration, secure DB-backed PDF
 * persistence (original bytes frozen with a template snapshot), automatic
 * generation for completed sales, and reprint/download of historical docs.
 */

export type DocType =
  | 'sales_invoice'
  | 'purchase_invoice'
  | 'quotation'
  | 'credit_note'
  | 'debit_note'
  | 'warranty_card'
  | 'repair_receipt'
  | 'statement';

export const DOC_TYPES: DocType[] = [
  'sales_invoice', 'purchase_invoice', 'quotation', 'credit_note',
  'debit_note', 'warranty_card', 'repair_receipt', 'statement',
];

export type InvoiceFont = 'auto' | 'vazirmatn' | 'helvetica';

export interface InvoiceConfig {
  businessName: string;
  fontFamily: InvoiceFont;
  address: string;
  phone: string;
  email: string;
  logoDataUrl: string | null; // base64 data URL (png/jpeg), ≤ 120 KB
  headerText: string;
  footerText: string;
  primaryColor: string;
  accentColor: string;
  columns: string[]; // line-column keys to show
  showQr: boolean;
  showBarcode: boolean;
  showSignature: boolean;
  signatureLabel: string;
  notes: string;
  paperSize: PaperSize;
  paperCustom: { widthMm: number; heightMm: number };
  marginsMm: { top: number; right: number; bottom: number; left: number };
  qrContent: string; // '' = auto
  barcodeContent: string; // '' = auto (document number)
}

export const DEFAULT_INVOICE_CONFIG: InvoiceConfig = {
  businessName: '',
  fontFamily: 'auto',
  address: '',
  phone: '',
  email: '',
  logoDataUrl: null,
  headerText: '',
  footerText: 'Thank you for your business',
  primaryColor: '#2e7d5b',
  accentColor: '#f0b429',
  columns: ['no', 'description', 'qty', 'unitPrice', 'discount', 'total'],
  showQr: true,
  showBarcode: false,
  showSignature: true,
  signatureLabel: 'Authorized signature',
  notes: '',
  paperSize: 'A4',
  paperCustom: { widthMm: 210, heightMm: 297 },
  marginsMm: { top: 14, right: 14, bottom: 14, left: 14 },
  qrContent: '',
  barcodeContent: '',
};

const MM = 72 / 25.4;

export function sanitizeConfig(raw: unknown, db: Db, tenantId: number): InvoiceConfig {
  const cfg: InvoiceConfig = { ...DEFAULT_INVOICE_CONFIG, paperCustom: { ...DEFAULT_INVOICE_CONFIG.paperCustom }, marginsMm: { ...DEFAULT_INVOICE_CONFIG.marginsMm } };
  // issuer defaults: tenant name + design logo (contact fields come from the template)
  const tenant = db.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId) as { name: string } | undefined;
  cfg.businessName = tenant?.name ?? 'My Business';
  cfg.logoDataUrl = getDesign(db).businessLogo;
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    const str = (v: unknown, max: number): string | undefined =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
    cfg.businessName = str(o.businessName, 120) ?? cfg.businessName;
    cfg.address = str(o.address, 240) ?? cfg.address;
    cfg.phone = str(o.phone, 60) ?? cfg.phone;
    cfg.email = str(o.email, 120) ?? cfg.email;
    if (o.fontFamily === 'auto' || o.fontFamily === 'vazirmatn' || o.fontFamily === 'helvetica') {
      cfg.fontFamily = o.fontFamily;
    }
    cfg.headerText = str(o.headerText, 240) ?? '';
    cfg.footerText = str(o.footerText, 240) ?? cfg.footerText;
    cfg.notes = str(o.notes, 500) ?? '';
    cfg.signatureLabel = str(o.signatureLabel, 80) ?? cfg.signatureLabel;
    if (typeof o.logoDataUrl === 'string' && o.logoDataUrl.startsWith('data:image') && o.logoDataUrl.length <= 160_000) {
      cfg.logoDataUrl = o.logoDataUrl;
    } else if (o.logoDataUrl === null) cfg.logoDataUrl = null;
    if (typeof o.primaryColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(o.primaryColor)) cfg.primaryColor = o.primaryColor;
    if (typeof o.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(o.accentColor)) cfg.accentColor = o.accentColor;
    if (Array.isArray(o.columns)) {
      const allowed = ['no', 'description', 'qty', 'unitPrice', 'discount', 'total'];
      const cols = o.columns.filter((c): c is string => typeof c === 'string' && allowed.includes(c));
      if (cols.length > 0) cfg.columns = [...new Set(cols)];
    }
    if (typeof o.showQr === 'boolean') cfg.showQr = o.showQr;
    if (typeof o.showBarcode === 'boolean') cfg.showBarcode = o.showBarcode;
    if (typeof o.showSignature === 'boolean') cfg.showSignature = o.showSignature;
    if (typeof o.paperSize === 'string' && ['A4', 'A3', 'A5', '80mm', '58mm', 'custom'].includes(o.paperSize)) {
      cfg.paperSize = o.paperSize as PaperSize;
    }
    if (o.paperCustom && typeof o.paperCustom === 'object') {
      const pc = o.paperCustom as Record<string, unknown>;
      const w = Number(pc.widthMm);
      const h = Number(pc.heightMm);
      if (Number.isFinite(w) && w > 40 && w <= 2000) cfg.paperCustom.widthMm = w;
      if (Number.isFinite(h) && h > 40 && h <= 4000) cfg.paperCustom.heightMm = h;
    }
    if (o.marginsMm && typeof o.marginsMm === 'object') {
      const m = o.marginsMm as Record<string, unknown>;
      for (const k of ['top', 'right', 'bottom', 'left'] as const) {
        const v = Number(m[k]);
        if (Number.isFinite(v) && v >= 0 && v <= 60) cfg.marginsMm[k] = v;
      }
    }
    if (typeof o.qrContent === 'string') cfg.qrContent = o.qrContent.slice(0, 200);
    if (typeof o.barcodeContent === 'string') cfg.barcodeContent = o.barcodeContent.slice(0, 60);
  }
  return cfg;
}

export interface TemplateRow {
  id: number;
  name: string;
  isDefault: number;
  config: string;
}

export function listTemplates(db: Db, tenantId: number): TemplateRow[] {
  return db
    .prepare('SELECT id, name, is_default, config FROM invoice_templates WHERE tenant_id = ? ORDER BY is_default DESC, name')
    .all(tenantId) as unknown as TemplateRow[];
}

/** Effective config for a tenant: default template, else design defaults. */
export function getActiveConfig(db: Db, tenantId: number): InvoiceConfig {
  const row = db
    .prepare(
      `SELECT id, name, is_default, config FROM invoice_templates
        WHERE tenant_id = ? ORDER BY is_default DESC, id LIMIT 1`,
    )
    .get(tenantId) as TemplateRow | undefined;
  if (!row) return sanitizeConfig(null, db, tenantId);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(row.config);
  } catch {
    parsed = null;
  }
  return sanitizeConfig(parsed, db, tenantId);
}

export function saveTemplate(
  db: Db,
  tenantId: number,
  userId: number,
  input: { name: string; isDefault?: boolean; config: unknown },
): TemplateRow {
  const name = (input.name ?? '').trim().slice(0, 60);
  if (!name) throw new AccountingError('invalid_name', 400);
  const config = sanitizeConfig(input.config, db, tenantId);
  const json = JSON.stringify(config);
  if (input.isDefault) {
    db.prepare('UPDATE invoice_templates SET is_default = 0 WHERE tenant_id = ?').run(tenantId);
  }
  const existing = db
    .prepare('SELECT id FROM invoice_templates WHERE tenant_id = ? AND name = ?')
    .get(tenantId, name) as { id: number } | undefined;
  if (existing) {
    db.prepare('UPDATE invoice_templates SET config = ?, is_default = ?, updated_at = datetime(\'now\') WHERE id = ?')
      .run(json, input.isDefault ? 1 : 0, existing.id);
    return { id: existing.id, name, isDefault: input.isDefault ? 1 : 0, config: json };
  }
  const info = db
    .prepare('INSERT INTO invoice_templates (tenant_id, name, is_default, config, created_by) VALUES (?,?,?,?,?)')
    .run(tenantId, name, input.isDefault ? 1 : 0, json, userId);
  return { id: Number(info.lastInsertRowid), name, isDefault: input.isDefault ? 1 : 0, config: json };
}

/* --------------------------- Document builders --------------------------- */

interface InvoiceLine {
  no: number;
  description: string;
  qty: number;
  unitPrice: string;
  discount: string;
  total: string;
}

interface InvoiceTotals {
  subtotal?: string;
  discount?: string;
  total: string;
  paid?: string;
  due?: string;
}

interface InvoiceData {
  title: Record<PdfLocale, string>;
  number: string;
  date: string;
  dueDate?: string;
  party: { name: string; lines: string[] };
  issuerLines: string[];
  lines: InvoiceLine[];
  totals: { label: Record<PdfLocale, string>; value: string }[];
  currency: string;
  locale: PdfLocale;
  qr: string;
  barcode: string;
  extra?: { label: string; value: string }[];
}

const DOC_TITLES: Record<DocType, Record<PdfLocale, string>> = {
  sales_invoice: { en: 'SALES INVOICE', fa: 'فاکتور فروش', ps: 'د فروخت فاکتور' },
  purchase_invoice: { en: 'PURCHASE INVOICE', fa: 'فاکتور خرید', ps: 'د خرید فاکتور' },
  quotation: { en: 'QUOTATION', fa: 'پیش‌فاکتور', ps: 'مقدماتي فاکتور' },
  credit_note: { en: 'CREDIT NOTE', fa: 'یادداشت اعتباری', ps: 'د باوره یادښت' },
  debit_note: { en: 'DEBIT NOTE', fa: 'یادداشت بدهی', ps: 'د قرضه یادښت' },
  warranty_card: { en: 'WARRANTY CARD', fa: 'کارت گارانتی', ps: 'د ضمانت کارت' },
  repair_receipt: { en: 'REPAIR RECEIPT', fa: 'رسید تعمیر', ps: 'د ترمیم رسید' },
  statement: { en: 'ACCOUNT STATEMENT', fa: 'صورت حساب', ps: 'د حساب بیان' },
};

const TOTAL_LABELS = {
  subtotal: { en: 'Subtotal', fa: 'جمع جزء', ps: 'ټولګی' },
  discount: { en: 'Discount', fa: 'تخفیف', ps: 'راټې' },
  total: { en: 'Total', fa: 'مجموع', ps: 'ټول' },
  paid: { en: 'Paid', fa: 'پرداخت شده', ps: 'ورکړل شوی' },
  due: { en: 'Due', fa: 'باقیمانده', ps: 'پاتې' },
  serviceCost: { en: 'Service cost', fa: 'هزینه خدمات', ps: 'د خدمت لګښت' },
  estimate: { en: 'Estimate', fa: 'برآورد', ps: 'اټکل' },
  amount: { en: 'Amount', fa: 'مبلغ', ps: 'مبلغ' },
  totalOpen: { en: 'Total open', fa: 'مجموع باز', ps: 'ټول پاتې' },
};

function tableColumnsFor(config: InvoiceConfig, kind: 'lines' | 'statement' | 'repair'): TableColumn[] {
  const map: Record<string, TableColumn> = {
    no: { key: 'no', label: '#', width: 26, align: 'center' },
    description: { key: 'description', label: 'Description' },
    qty: { key: 'qty', label: 'Qty', width: 46, align: 'right' },
    unitPrice: { key: 'unitPrice', label: 'Price', width: 78, align: 'right' },
    discount: { key: 'discount', label: 'Disc', width: 60, align: 'right' },
    total: { key: 'total', label: 'Total', width: 88, align: 'right' },
  };
  if (kind === 'statement') {
    return [
      { key: 'date', label: 'Date', width: 70 },
      { key: 'description', label: 'Description' },
      { key: 'debit', label: 'Debit', width: 80, align: 'right' },
      { key: 'credit', label: 'Credit', width: 80, align: 'right' },
      { key: 'openAmount', label: 'Open', width: 80, align: 'right' },
    ];
  }
  if (kind === 'repair') {
    return [
      { key: 'description', label: 'Item' },
      { key: 'value', label: 'Value', width: 110, align: 'right' },
    ];
  }
  return config.columns.map((c) => map[c]).filter(Boolean);
}

async function buildSaleInvoice(db: Db, tenantId: number, saleId: number, locale: PdfLocale): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const sale = db
    .prepare(
      `SELECT s.*, c.name AS customer_name, c.address AS customer_address, c.phone AS customer_phone
         FROM sales s JOIN customers c ON c.id = s.customer_id
        WHERE s.id = ? AND s.tenant_id = ?`,
    )
    .get(saleId, tenantId) as
    | (Record<string, unknown> & {
        sale_no: number; sale_date: string; customer_name: string; customer_address: string | null;
        customer_phone: string | null; currency: string; total: string; subtotal: string;
        discount_total: string; paid_func: string; payment_mode: string;
      })
    | undefined;
  if (!sale) throw new AccountingError('sale_not_found', 404);
  const lines = db
    .prepare(
      `SELECT sl.*, p.name AS product_name FROM sale_lines sl
         LEFT JOIN products p ON p.id = sl.product_id
        WHERE sl.sale_id = ? ORDER BY sl.id`,
    )
    .all(saleId) as unknown as {
      quantity: number; unit_price: string; discount: string; line_total: string;
      product_name: string | null; description: string | null; condition: string;
    }[];
  const issuer = issuerLines(db, tenantId);
  const partyLines = [sale.customer_address, sale.customer_phone].filter(Boolean) as string[];
  const invLines: InvoiceLine[] = lines.map((l, i) => ({
    no: i + 1,
    description: l.description || l.product_name || (l.condition === 'used' ? 'Used item' : 'Item'),
    qty: l.quantity,
    unitPrice: l.unit_price,
    discount: l.discount,
    total: l.line_total,
  }));
  const paid = sale.currency === getFunctionalCurrency(db, tenantId) ? sale.paid_func : undefined;
  const totals: InvoiceData['totals'] = [
    { label: TOTAL_LABELS.subtotal, value: sale.subtotal },
    ...(sale.discount_total !== '0' ? [{ label: TOTAL_LABELS.discount, value: sale.discount_total }] : []),
    { label: TOTAL_LABELS.total, value: sale.total },
    ...(paid !== undefined
      ? [
          { label: TOTAL_LABELS.paid, value: paid },
          { label: TOTAL_LABELS.due, value: decSub(sale.total, paid) },
        ]
      : []),
  ];
  const data: InvoiceData = {
    title: DOC_TITLES.sales_invoice,
    number: `INV-${String(sale.sale_no).padStart(6, '0')}`,
    date: sale.sale_date,
    party: { name: sale.customer_name, lines: partyLines },
    issuerLines: issuer,
    lines: invLines,
    totals,
    currency: sale.currency,
    locale,
    qr: '',
    barcode: '',
    extra: [{ label: 'Payment', value: sale.payment_mode }],
  };
  return { data, total: sale.total as Dec, currency: sale.currency, number: data.number, date: sale.sale_date, partyName: sale.customer_name };
}

function issuerLines(db: Db, tenantId: number): string[] {
  const t = db.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId) as { name: string };
  return [t.name];
}

async function buildPurchaseInvoice(db: Db, tenantId: number, purchaseId: number, locale: PdfLocale): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const p = db
    .prepare(
      `SELECT p.*, s.name AS supplier_name, s.address AS supplier_address, s.phone AS supplier_phone
         FROM purchases p JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.id = ? AND p.tenant_id = ?`,
    )
    .get(purchaseId, tenantId) as
    | (Record<string, unknown> & {
        purchase_no: number; purchase_date: string; invoice_no: string | null; supplier_name: string;
        supplier_address: string | null; supplier_phone: string | null; currency: string;
        subtotal: string; discount_total: string; expense_total: string; total: string; paid_func: string;
      })
    | undefined;
  if (!p) throw new AccountingError('purchase_not_found', 404);
  const lines = db
    .prepare(
      `SELECT pl.*, pr.name AS product_name FROM purchase_lines pl
         LEFT JOIN products pr ON pr.id = pl.product_id
        WHERE pl.purchase_id = ? ORDER BY pl.id`,
    )
    .all(purchaseId) as unknown as { quantity: number; unit_cost: string; discount: string; total: string; product_name: string | null }[];
  const invLines: InvoiceLine[] = lines.map((l, i) => ({
    no: i + 1,
    description: l.product_name ?? 'Item',
    qty: l.quantity,
    unitPrice: l.unit_cost,
    discount: l.discount,
    total: l.total,
  }));
  const paid = p.currency === getFunctionalCurrency(db, tenantId) ? p.paid_func : undefined;
  const totals: InvoiceData['totals'] = [
    { label: TOTAL_LABELS.subtotal, value: p.subtotal },
    ...(p.discount_total !== '0' ? [{ label: TOTAL_LABELS.discount, value: p.discount_total }] : []),
    { label: TOTAL_LABELS.total, value: p.total },
    ...(paid !== undefined
      ? [
          { label: TOTAL_LABELS.paid, value: paid },
          { label: TOTAL_LABELS.due, value: decSub(p.total, paid) },
        ]
      : []),
  ];
  const data: InvoiceData = {
    title: DOC_TITLES.purchase_invoice,
    number: p.invoice_no ? String(p.invoice_no) : `PO-${String(p.purchase_no).padStart(6, '0')}`,
    date: p.purchase_date,
    party: { name: p.supplier_name, lines: [p.supplier_address, p.supplier_phone].filter(Boolean) as string[] },
    issuerLines: issuerLines(db, tenantId),
    lines: invLines,
    totals,
    currency: p.currency,
    locale,
    qr: '',
    barcode: '',
  };
  return { data, total: p.total as Dec, currency: p.currency, number: data.number, date: p.purchase_date, partyName: p.supplier_name };
}

async function buildQuotation(db: Db, tenantId: number, quotationId: number, locale: PdfLocale): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const q = db
    .prepare(
      `SELECT q.*, c.name AS customer_name FROM quotations q
         JOIN customers c ON c.id = q.customer_id
        WHERE q.id = ? AND q.tenant_id = ?`,
    )
    .get(quotationId, tenantId) as
    | (Record<string, unknown> & { quote_no: number; quote_date: string; valid_until: string | null; customer_name: string; currency: string; subtotal: string; discount_total: string; total: string })
    | undefined;
  if (!q) throw new AccountingError('quotation_not_found', 404);
  const lines = db
    .prepare(
      `SELECT ql.*, p.name AS product_name FROM quotation_lines ql
         LEFT JOIN products p ON p.id = ql.product_id
        WHERE ql.quotation_id = ? ORDER BY ql.id`,
    )
    .all(quotationId) as unknown as { quantity: number; unit_price: string; discount: string; line_total: string; product_name: string | null; description: string | null }[];
  const data: InvoiceData = {
    title: DOC_TITLES.quotation,
    number: `QUO-${String(q.quote_no).padStart(6, '0')}`,
    date: q.quote_date,
    dueDate: q.valid_until ?? undefined,
    party: { name: q.customer_name, lines: [] },
    issuerLines: issuerLines(db, tenantId),
    lines: lines.map((l, i) => ({ no: i + 1, description: l.description || l.product_name || 'Item', qty: l.quantity, unitPrice: l.unit_price, discount: l.discount, total: l.line_total })),
    totals: [
      { label: TOTAL_LABELS.subtotal, value: q.subtotal },
      ...(q.discount_total !== '0' ? [{ label: TOTAL_LABELS.discount, value: q.discount_total }] : []),
      { label: TOTAL_LABELS.total, value: q.total },
    ],
    currency: q.currency,
    locale,
    qr: '',
    barcode: '',
  };
  return { data, total: q.total as Dec, currency: q.currency, number: data.number, date: q.quote_date, partyName: q.customer_name };
}

async function buildCreditNote(db: Db, tenantId: number, returnId: number, locale: PdfLocale): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const r = db
    .prepare(
      `SELECT r.*, c.name AS customer_name, s.sale_no
         FROM sales_returns r
         JOIN customers c ON c.id = r.customer_id
         JOIN sales s ON s.id = r.sale_id
        WHERE r.id = ? AND r.tenant_id = ?`,
    )
    .get(returnId, tenantId) as
    | (Record<string, unknown> & { return_no: number; return_date: string; reason: string; settlement: string; currency: string; total: string; total_func: string; customer_name: string; sale_no: number })
    | undefined;
  if (!r) throw new AccountingError('return_not_found', 404);
  const lineTable = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sale_return_lines','sales_return_lines','return_lines')`)
    .get() as { name: string } | undefined;
  let invLines: InvoiceLine[] = [];
  if (lineTable) {
    const rows = db
      .prepare(`SELECT * FROM ${lineTable.name} WHERE return_id = ? ORDER BY id`)
      .all(returnId) as unknown as { quantity: number; unit_price: string; line_total: string; description: string | null; product_id: number | null }[];
    invLines = rows.map((l, i) => ({
      no: i + 1,
      description: l.description ?? productName(db, l.product_id),
      qty: l.quantity,
      unitPrice: l.unit_price,
      discount: '0',
      total: l.line_total,
    }));
  }
  const data: InvoiceData = {
    title: DOC_TITLES.credit_note,
    number: `CRN-${String(r.return_no).padStart(6, '0')}`,
    date: r.return_date,
    party: { name: r.customer_name, lines: [] },
    issuerLines: issuerLines(db, tenantId),
    lines: invLines,
    totals: [
      { label: TOTAL_LABELS.total, value: r.total },
      { label: TOTAL_LABELS.amount, value: r.total_func },
    ],
    currency: r.currency,
    locale,
    qr: '',
    barcode: '',
    extra: [
      { label: 'Original sale', value: `INV-${String(r.sale_no).padStart(6, '0')}` },
      { label: 'Reason', value: r.reason },
      { label: 'Settlement', value: r.settlement },
    ],
  };
  return { data, total: r.total as Dec, currency: r.currency, number: data.number, date: r.return_date, partyName: r.customer_name };
}

/** Debit note: issued against a purchase return (supplier owes us less). */
async function buildDebitNote(db: Db, tenantId: number, purchaseReturnId: number, locale: PdfLocale): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const r = db
    .prepare(
      `SELECT pr.*, s.name AS supplier_name, p.purchase_no
         FROM purchase_returns pr
         JOIN suppliers s ON s.id = pr.supplier_id
         LEFT JOIN purchases p ON p.id = pr.purchase_id
        WHERE pr.id = ? AND pr.tenant_id = ?`,
    )
    .get(purchaseReturnId, tenantId) as
    | (Record<string, unknown> & {
        return_no: number; return_date: string; reason: string; settlement: string;
        currency: string; total: string; supplier_name: string; purchase_no: number | null;
      })
    | undefined;
  if (!r) throw new AccountingError('return_not_found', 404);
  const lines = db
    .prepare(
      `SELECT rl.*, p.name AS product_name FROM purchase_return_lines rl
         LEFT JOIN products p ON p.id = rl.product_id
        WHERE rl.return_id = ? ORDER BY rl.id`,
    )
    .all(purchaseReturnId) as unknown as {
      quantity: number; unit_cost: string; line_total: string; product_name: string | null;
    }[];
  const invLines: InvoiceLine[] = lines.map((l, i) => ({
    no: i + 1,
    description: l.product_name ?? 'Item',
    qty: l.quantity,
    unitPrice: l.unit_cost,
    discount: '0',
    total: l.line_total,
  }));
  const data: InvoiceData = {
    title: DOC_TITLES.debit_note,
    number: `DBN-${String(r.return_no).padStart(6, '0')}`,
    date: r.return_date,
    party: { name: r.supplier_name, lines: [] },
    issuerLines: issuerLines(db, tenantId),
    lines: invLines,
    totals: [{ label: TOTAL_LABELS.total, value: r.total }],
    currency: r.currency,
    locale,
    qr: '',
    barcode: '',
    extra: [
      ...(r.purchase_no != null
        ? [{ label: 'Original purchase', value: `PO-${String(r.purchase_no).padStart(6, '0')}` }]
        : []),
      { label: 'Reason', value: r.reason },
      { label: 'Settlement', value: r.settlement },
    ],
  };
  return { data, total: r.total as Dec, currency: r.currency, number: data.number, date: r.return_date, partyName: r.supplier_name };
}

function productName(db: Db, productId: number | null): string {
  if (productId == null) return 'Item';
  const row = db.prepare('SELECT name FROM products WHERE id = ?').get(productId) as { name: string } | undefined;
  return row?.name ?? 'Item';
}

async function buildWarrantyCard(db: Db, tenantId: number, warrantyId: number, locale: PdfLocale): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const w = db
    .prepare(
      `SELECT w.*, p.name AS product_name, c.name AS customer_name
         FROM warranties w
         JOIN products p ON p.id = w.product_id
         LEFT JOIN customers c ON c.id = w.customer_id
        WHERE w.id = ? AND w.tenant_id = ?`,
    )
    .get(warrantyId, tenantId) as
    | (Record<string, unknown> & { warranty_no: number; serial: string; type: string; start_date: string; expiry_date: string; product_name: string; customer_name: string | null; claim_count: number })
    | undefined;
  if (!w) throw new AccountingError('warranty_not_found', 404);
  const data: InvoiceData = {
    title: DOC_TITLES.warranty_card,
    number: `WAR-${String(w.warranty_no).padStart(6, '0')}`,
    date: w.start_date,
    party: { name: w.customer_name ?? 'Valued customer', lines: [] },
    issuerLines: issuerLines(db, tenantId),
    lines: [],
    totals: [{ label: TOTAL_LABELS.amount, value: w.serial }],
    currency: '',
    locale,
    qr: '',
    barcode: String(w.serial),
    extra: [
      { label: 'Product', value: w.product_name },
      { label: 'Serial', value: w.serial },
      { label: 'Type', value: w.type },
      { label: 'Start', value: w.start_date },
      { label: 'Expiry', value: w.expiry_date },
      { label: 'Claims', value: String(w.claim_count) },
    ],
  };
  return { data, total: '0', currency: getFunctionalCurrency(db, tenantId), number: data.number, date: w.start_date, partyName: w.customer_name ?? '' };
}

async function buildRepairReceipt(db: Db, tenantId: number, jobId: number, locale: PdfLocale): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const j = db
    .prepare(
      `SELECT r.*, c.name AS customer_name FROM repair_jobs r
         JOIN customers c ON c.id = r.customer_id
        WHERE r.id = ? AND r.tenant_id = ?`,
    )
    .get(jobId, tenantId) as
    | (Record<string, unknown> & { job_no: number; created_at: string; device_name: string; problem: string; status: string; estimate_amount: string | null; service_cost: string | null; customer_name: string; paid_amount: string | null })
    | undefined;
  if (!j) throw new AccountingError('repair_not_found', 404);
  const currency = getFunctionalCurrency(db, tenantId);
  const rows: { description: string; value: string }[] = [
    { description: 'Device', value: j.device_name },
    { description: 'Problem', value: j.problem },
    { description: 'Status', value: j.status },
  ];
  if (j.estimate_amount) rows.push({ description: 'Estimate', value: j.estimate_amount });
  const total = j.service_cost ?? j.estimate_amount ?? '0';
  const data: InvoiceData = {
    title: DOC_TITLES.repair_receipt,
    number: `RPR-${String(j.job_no).padStart(6, '0')}`,
    date: j.created_at.slice(0, 10),
    party: { name: j.customer_name, lines: [] },
    issuerLines: issuerLines(db, tenantId),
    lines: rows.map((r, i) => ({ no: i + 1, description: r.description, qty: 1, unitPrice: r.value, discount: '0', total: i === rows.length - 1 ? (j.service_cost ?? '') : '' })),
    totals: [
      { label: TOTAL_LABELS.serviceCost, value: j.service_cost ?? '0' },
      { label: TOTAL_LABELS.total, value: total },
    ],
    currency,
    locale,
    qr: '',
    barcode: String(j.job_no),
  };
  return { data, total: total as Dec, currency, number: data.number, date: j.created_at.slice(0, 10), partyName: j.customer_name };
}

async function buildStatement(db: Db, tenantId: number, customerId: number, locale: PdfLocale, opts: { from?: string; to?: string } = {}): Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }> {
  const c = db.prepare('SELECT id, name FROM customers WHERE id = ? AND tenant_id = ?').get(customerId, tenantId) as { id: number; name: string } | undefined;
  if (!c) throw new AccountingError('customer_not_found', 404);
  const st = openItems(db, tenantId, 'ar', { from: opts.from, to: opts.to, partyId: customerId });
  const data: InvoiceData = {
    title: DOC_TITLES.statement,
    number: `STM-${String(customerId).padStart(6, '0')}`,
    date: opts.to ?? new Date().toISOString().slice(0, 10),
    party: { name: c.name, lines: [] },
    issuerLines: issuerLines(db, tenantId),
    lines: st.items.map((it, i) => ({
      no: i + 1,
      description: it.description ?? `Entry ${it.entryNo}`,
      qty: 1,
      unitPrice: it.date,
      discount: '0',
      total: it.openAmount,
    })),
    totals: [{ label: TOTAL_LABELS.totalOpen, value: st.total }],
    currency: getFunctionalCurrency(db, tenantId),
    locale,
    qr: '',
    barcode: '',
  };
  return { data, total: st.total, currency: data.currency, number: data.number, date: data.date, partyName: c.name };
}

/* ------------------------------ Rendering -------------------------------- */

const LINE_LABELS: Record<PdfLocale, Record<string, string>> = {
  en: { no: '#', description: 'Description', qty: 'Qty', unitPrice: 'Price', discount: 'Disc', total: 'Total' },
  fa: { no: '#', description: 'شرح', qty: 'تعداد', unitPrice: 'قیمت', discount: 'تخفیف', total: 'جمع' },
  ps: { no: '#', description: 'تفصیل', qty: 'تعداد', unitPrice: 'بیه', discount: 'راټې', total: 'ټول' },
};

async function renderInvoicePdf(
  data: InvoiceData,
  config: InvoiceConfig,
  totalValue: string,
): Promise<Buffer> {
  const paper = resolvePaper(config.paperSize, config.paperCustom);
  const m = config.marginsMm;
  const doc = createPdf({
    paper,
    margins: { top: m.top * MM, right: m.right * MM, bottom: m.bottom * MM, left: m.left * MM },
    info: { Title: `${data.title.en} ${data.number}`, Author: config.businessName },
  }) as PDFKit.PDFDocument;
  const rtl = isRtl(data.locale);
  const pageWidth = doc.page.width;
  const contentWidth = pageWidth - m.left * MM - m.right * MM;
  const primary = hexOr(config.primaryColor, '#2e7d5b');
  const labels = LINE_LABELS[data.locale];
  const available = rtlFontAvailable();
  // fontFamily designer setting: 'auto' follows the document locale,
  // 'vazirmatn' forces the RTL face everywhere, 'helvetica' forces Latin.
  const useRtlFace = config.fontFamily === 'vazirmatn' || (config.fontFamily !== 'helvetica' && rtl);
  const F = (bold: boolean): string =>
    useRtlFace && available ? (bold ? 'Vazirmatn-Bold' : 'Vazirmatn') : bold ? 'Helvetica-Bold' : 'Helvetica';

  // --- header band ---------------------------------------------------------
  doc.rect(0, 0, pageWidth, 64).fill(primary);
  doc.fillColor('#ffffff').fontSize(16).font(F(true));
  doc.text(data.title[data.locale], m.left * MM, 16, { width: contentWidth * 0.6, align: rtl ? 'right' : 'left' });
  doc.fontSize(9).font(F(false));
  doc.text(`${data.number}   ·   ${data.date}`, m.left * MM, 40, { width: contentWidth * 0.6, align: rtl ? 'right' : 'left' });
  // issuer (top-right)
  doc.fontSize(9).font(F(true));
  doc.text(config.businessName, pageWidth - m.right * MM - contentWidth * 0.38, 12, {
    width: contentWidth * 0.38,
    align: rtl ? 'left' : 'right',
  });
  doc.fontSize(8).font(F(false));
  doc.text(
    [config.address, [config.phone, config.email].filter(Boolean).join('  '), config.headerText]
      .filter(Boolean)
      .join('\n'),
    pageWidth - m.right * MM - contentWidth * 0.38,
    28,
    { width: contentWidth * 0.38, align: rtl ? 'left' : 'right' },
  );
  let y = 78;

  // --- logo ---------------------------------------------------------------
  if (config.logoDataUrl) {
    try {
      const buf = Buffer.from(config.logoDataUrl.split(',')[1] ?? '', 'base64');
      doc.image(buf, rtl ? pageWidth - m.right * MM - 56 : m.left * MM, y, { width: 56, height: 40, fit: [56, 40] });
      y += 48;
    } catch {
      /* invalid image data — skip logo */
    }
  }

  // --- party block --------------------------------------------------------
  doc.fillColor('#555555').fontSize(8).font(F(false));
  doc.text(rtl ? 'گیرنده' : 'Bill to', m.left * MM, y, { width: contentWidth, align: rtl ? 'right' : 'left' });
  doc.fillColor('#1a1a1a').fontSize(11).font(F(true));
  doc.text(data.party.name, m.left * MM, y + 12, { width: contentWidth * 0.6, align: rtl ? 'right' : 'left' });
  y += 28;
  if (data.party.lines.length > 0) {
    doc.fontSize(8).font(F(false)).fillColor('#555555');
    doc.text(data.party.lines.join('\n'), m.left * MM, y, { width: contentWidth * 0.6, align: rtl ? 'right' : 'left' });
    y = doc.y + 8;
  }

  // --- lines table --------------------------------------------------------
  const columns = tableColumnsFor(config, data.lines.length > 0 ? 'lines' : 'repair').map((c) => ({
    ...c,
    label: labels[c.key] ?? c.label,
    align: c.align ?? (rtl ? 'right' : 'left'),
  }));
  if (data.lines.length > 0) {
    y = drawTable(doc, {
      columns,
      rows: data.lines as unknown as Record<string, unknown>[],
      startY: y + 6,
      headerFill: primary,
      rowHeight: 16,
      fontSize: 8,
      fonts: { regular: F(false), bold: F(true) },
    });
  } else if (data.extra && data.extra.length > 0) {
    // key/value block for cards & receipts
    for (const kv of data.extra) {
      doc.fillColor('#666666').fontSize(9).font(F(false));
      doc.text(kv.label, m.left * MM, y, { width: contentWidth * 0.4, align: rtl ? 'right' : 'left' });
      doc.fillColor('#1a1a1a').font(F(true));
      doc.text(kv.value, m.left * MM + contentWidth * 0.4, y, { width: contentWidth * 0.6, align: rtl ? 'right' : 'left' });
      y += 16;
    }
    y += 4;
  }

  // --- totals -------------------------------------------------------------
  const totalsWidth = Math.min(240, contentWidth * 0.55);
  const totalsX = rtl ? m.left * MM : pageWidth - m.right * MM - totalsWidth;
  let ty = y + 8;
  for (const t of data.totals) {
    doc.fillColor('#555555').fontSize(9).font(F(false));
    doc.text(t.label[data.locale], totalsX, ty, { width: totalsWidth * 0.5, align: rtl ? 'right' : 'left' });
    doc.fillColor('#1a1a1a').fontSize(9).font(F(true));
    const valueX = rtl ? totalsX + totalsWidth * 0.5 : totalsX + totalsWidth * 0.5;
    doc.text(
      `${t.value}${data.currency ? ` ${data.currency}` : ''}`,
      valueX,
      ty,
      { width: totalsWidth * 0.5, align: 'right' },
    );
    ty += 15;
  }
  y = Math.max(ty, y + 8);
  doc.rect(totalsX, y, totalsWidth, 2).fill(primary);
  y += 14;

  // --- extra meta ---------------------------------------------------------
  if (data.extra && data.lines.length > 0) {
    for (const kv of data.extra) {
      doc.fillColor('#666666').fontSize(8).font(F(false));
      doc.text(`${kv.label}: ${kv.value}`, m.left * MM, y, { width: contentWidth, align: rtl ? 'right' : 'left' });
      y += 13;
    }
  }

  // --- QR + barcode -------------------------------------------------------
  const qrContent = config.qrContent || `NIK|${data.number}|${data.date}|${totalValue}${data.currency ? `|${data.currency}` : ''}`;
  const barcodeContent = config.barcodeContent || data.barcode || data.number;
  if (config.showQr || config.showBarcode) {
    y += 6;
    let x = rtl ? pageWidth - m.right * MM - 72 : m.left * MM;
    if (config.showQr) {
      try {
        const qr = await QRCode.toBuffer(qrContent, { type: 'png', width: 72, margin: 0 });
        doc.image(qr, x, y, { width: 72, height: 72 });
      } catch {
        /* skip */
      }
      x += rtl ? -84 : 84;
    }
    if (config.showBarcode) {
      try {
        const bc = (await bwip.toBuffer({
          bcid: 'code128',
          text: barcodeContent,
          height: 10,
          width: 60,
          includetext: false,
          backgroundcolor: 'FFFFFF',
        })) as Buffer;
        const bx = rtl ? m.left * MM : Math.min(x, pageWidth - m.right * MM - 140);
        doc.image(bc, bx, y + 28, { width: 140, height: 34 });
      } catch {
        /* skip */
      }
    }
    y += 80;
  }

  // --- signature ----------------------------------------------------------
  if (config.showSignature) {
    const sigWidth = 170;
    const sigX = rtl ? m.left * MM : pageWidth - m.right * MM - sigWidth;
    const sigY = Math.max(y, doc.page.height - m.bottom * MM - 60);
    doc.moveTo(sigX, sigY + 34).lineTo(sigX + sigWidth, sigY + 34).lineWidth(1).strokeColor('#999999').stroke();
    doc.fillColor('#666666').fontSize(8).font(F(false));
    doc.text(config.signatureLabel, sigX, sigY + 38, { width: sigWidth, align: 'center' });
    y = sigY + 56;
  }

  // --- footer -------------------------------------------------------------
  doc.fillColor('#888888').fontSize(8).font(F(false));
  doc.text(
    [config.notes, config.footerText].filter(Boolean).join('  ·  '),
    m.left * MM,
    doc.page.height - m.bottom * MM - 12,
    { width: contentWidth, align: 'center' },
  );
  void data;

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

/* --------------------------- Document storage ---------------------------- */

export interface InvoiceDocumentRow {
  id: number;
  docType: DocType;
  docRef: string;
  number: string;
  docDate: string;
  partyName: string | null;
  total: string;
  currency: string;
  paperSize: string;
  locale: string;
  templateSnapshot: string;
  mime: string;
  byteSize: number;
  generatedBy: number | null;
  createdAt: string;
}

function rowToDoc(r: Record<string, unknown>): InvoiceDocumentRow {
  return {
    id: Number(r.id),
    docType: r.doc_type as DocType,
    docRef: String(r.doc_ref),
    number: String(r.number),
    docDate: String(r.doc_date),
    partyName: (r.party_name as string | null) ?? null,
    total: String(r.total),
    currency: String(r.currency),
    paperSize: String(r.paper_size),
    locale: String(r.locale),
    templateSnapshot: String(r.template_snapshot),
    mime: String(r.mime),
    byteSize: Number(r.byte_size),
    generatedBy: (r.generated_by as number | null) ?? null,
    createdAt: String(r.created_at),
  };
}

const DOC_COLUMNS = `id, doc_type, doc_ref, number, doc_date, party_name, total, currency,
  paper_size, locale, template_snapshot, mime, byte_size, generated_by, created_at`;

export function listDocuments(
  db: Db,
  tenantId: number,
  filters: { docType?: DocType; limit?: number } = {},
): InvoiceDocumentRow[] {
  const params: unknown[] = [tenantId];
  let extra = '';
  if (filters.docType) {
    extra = ' AND doc_type = ?';
    params.push(filters.docType);
  }
  const limit = Math.min(Math.max(filters.limit ?? 200, 1), 500);
  const list = db
    .prepare(
      `SELECT ${DOC_COLUMNS} FROM invoice_documents WHERE tenant_id = ? ${extra}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(...(params as never[]), limit) as unknown as Record<string, unknown>[];
  return list.map(rowToDoc);
}

export function getDocument(db: Db, tenantId: number, docType: DocType, docRef: string): (InvoiceDocumentRow & { pdf: Buffer }) | undefined {
  const row = db
    .prepare(`SELECT ${DOC_COLUMNS}, pdf FROM invoice_documents WHERE tenant_id = ? AND doc_type = ? AND doc_ref = ?`)
    .get(tenantId, docType, docRef) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return { ...rowToDoc(row), pdf: row.pdf as Buffer };
}

export interface GenerateOptions {
  locale?: PdfLocale;
  userId?: number;
  /** true → regenerate even if a document already exists (explicit reprint) */
  force?: boolean;
}

/**
 * Generate + persist the PDF for a record. Idempotent per (tenant, type, ref)
 * unless force is set — the original bytes and template snapshot are frozen.
 */
export async function ensureDocument(
  db: Db,
  tenantId: number,
  docType: DocType,
  docRef: string,
  build: () => Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }>,
  opts: GenerateOptions = {},
): Promise<{ document: InvoiceDocumentRow; created: boolean }> {
  const existing = getDocument(db, tenantId, docType, docRef);
  if (existing && !opts.force) return { document: existing, created: false };
  const locale = opts.locale ?? detectLocale(db, tenantId);
  const config = getActiveConfig(db, tenantId);
  const built = await build();
  const pdf = await renderInvoicePdf(built.data, config, String(built.total));
  const snapshot = JSON.stringify(config);
  const number = existing ? existing.number : built.number;
  const docDate = existing ? existing.docDate : built.date;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  if (existing) {
    db.prepare(
      `UPDATE invoice_documents SET pdf = ?, byte_size = ?, template_snapshot = ?, locale = ?,
              paper_size = ?, total = ?, doc_date = ?, created_at = ?
        WHERE tenant_id = ? AND doc_type = ? AND doc_ref = ?`,
    ).run(pdf, pdf.length, snapshot, locale, config.paperSize, built.total, docDate, now, tenantId, docType, docRef);
  } else {
    db.prepare(
      `INSERT INTO invoice_documents
        (tenant_id, doc_type, doc_ref, number, doc_date, party_name, total, currency,
         paper_size, locale, template_snapshot, mime, byte_size, pdf, generated_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      tenantId, docType, docRef, number, docDate, built.partyName, built.total, built.currency,
      config.paperSize, locale, snapshot, 'application/pdf', pdf.length, pdf, opts.userId ?? null, now,
    );
  }
  const doc = getDocument(db, tenantId, docType, docRef);
  if (!doc) throw new AccountingError('storage_failed', 500);
  return { document: doc, created: !existing };
}

/** Tenant default document language (settings), falling back to English. */
export function detectLocale(db: Db, tenantId: number): PdfLocale {
  const locale = getSetting<string>(db, 'tenant', tenantId, 'invoiceLocale');
  return locale === 'fa' || locale === 'ps' ? locale : 'en';
}

/** Whether the print dialog should open automatically after generation. */
export function autoPrintEnabled(_db: Db, _tenantId: number): boolean {
  // general settings are global; tenant override stays available via settings key
  const g = getGeneral(_db);
  if (g.printPreferences.autoPrint) return true;
  return getSetting<string>(_db, 'tenant', _tenantId, 'invoiceAutoPrint') === 'true';
}

export function buildForSale(db: Db, tenantId: number, saleId: number, locale: PdfLocale) {
  return buildSaleInvoice(db, tenantId, saleId, locale);
}
export function buildForPurchase(db: Db, tenantId: number, purchaseId: number, locale: PdfLocale) {
  return buildPurchaseInvoice(db, tenantId, purchaseId, locale);
}
export function buildForQuotation(db: Db, tenantId: number, quotationId: number, locale: PdfLocale) {
  return buildQuotation(db, tenantId, quotationId, locale);
}
export function buildForCreditNote(db: Db, tenantId: number, returnId: number, locale: PdfLocale) {
  return buildCreditNote(db, tenantId, returnId, locale);
}
export function buildForDebitNote(db: Db, tenantId: number, purchaseReturnId: number, locale: PdfLocale) {
  return buildDebitNote(db, tenantId, purchaseReturnId, locale);
}
export function buildForWarranty(db: Db, tenantId: number, warrantyId: number, locale: PdfLocale) {
  return buildWarrantyCard(db, tenantId, warrantyId, locale);
}
export function buildForRepair(db: Db, tenantId: number, jobId: number, locale: PdfLocale) {
  return buildRepairReceipt(db, tenantId, jobId, locale);
}
export function buildForStatement(db: Db, tenantId: number, customerId: number, locale: PdfLocale, opts?: { from?: string; to?: string }) {
  return buildStatement(db, tenantId, customerId, locale, opts);
}

/** Live preview: render a PDF from arbitrary config + a sample/real document. */
export async function previewPdf(
  db: Db,
  tenantId: number,
  docType: DocType,
  ref: string,
  configRaw: unknown,
  locale: PdfLocale,
): Promise<Buffer> {
  const config = sanitizeConfig(configRaw, db, tenantId);
  const builders: Record<string, () => Promise<{ data: InvoiceData; total: Dec; currency: string; number: string; date: string; partyName: string }>> = {
    sales_invoice: () => buildSaleInvoice(db, tenantId, Number(ref), locale),
    purchase_invoice: () => buildPurchaseInvoice(db, tenantId, Number(ref), locale),
    quotation: () => buildQuotation(db, tenantId, Number(ref), locale),
    credit_note: () => buildCreditNote(db, tenantId, Number(ref), locale),
    debit_note: () => buildDebitNote(db, tenantId, Number(ref), locale),
    warranty_card: () => buildWarrantyCard(db, tenantId, Number(ref), locale),
    repair_receipt: () => buildRepairReceipt(db, tenantId, Number(ref), locale),
    statement: () => buildStatement(db, tenantId, Number(ref), locale),
  };
  const build = builders[docType];
  if (!build) throw new AccountingError('doc_type_not_found', 404);
  const built = await build();
  return renderInvoicePdf(built.data, config, String(built.total));
}
