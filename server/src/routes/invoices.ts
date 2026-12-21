import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError } from '../accounting.js';
import {
  autoPrintEnabled,
  buildForCreditNote,
  buildForDebitNote,
  buildForPurchase,
  buildForQuotation,
  buildForRepair,
  buildForSale,
  buildForStatement,
  buildForWarranty,
  DOC_TYPES,
  ensureDocument,
  getActiveConfig,
  getDocument,
  listDocuments,
  listTemplates,
  previewPdf,
  saveTemplate,
  type DocType,
} from '../invoices.js';
import { streamPdf } from '../pdf.js';

/**
 * Invoices & PDF API. Owner/manager manage templates & documents; staff may
 * view/download documents (read-only) for reprint. All document bytes live in
 * the database with a frozen template snapshot.
 */
export const invoicesRouter = Router();
invoicesRouter.use(requireAuth, requireModule('invoices_pdf'));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function tenant(req: AuthedRequest): number {
  const t = req.auth!.tenantId;
  if (t === null) throw new AccountingError('forbidden', 403);
  return t;
}

function isDocType(v: unknown): v is DocType {
  return typeof v === 'string' && (DOC_TYPES as string[]).includes(v);
}

/* ------------------------------- Templates ------------------------------- */

invoicesRouter.get('/templates', requireRole('owner', 'manager'), (req, res) => {
  const templates = listTemplates(getDb(), tenant(req as AuthedRequest));
  res.json({ templates, activeConfig: getActiveConfig(getDb(), tenant(req as AuthedRequest)) });
});

invoicesRouter.post('/templates', requireRole('owner', 'manager'), (req: AuthedRequest, res) => {
  const body = req.body as { name?: string; isDefault?: boolean; config?: unknown };
  if (typeof body.name !== 'string' || !body.name.trim()) {
    throw new AccountingError('invalid_name', 400);
  }
  const row = saveTemplate(getDb(), tenant(req), req.auth!.id, {
    name: body.name,
    isDefault: body.isDefault === true,
    config: body.config ?? null,
  });
  res.status(201).json({ template: row });
});

/** Live designer preview: POST config (+ optional record ref) → PDF bytes. */
invoicesRouter.post('/preview', requireRole('owner', 'manager'), async (req: AuthedRequest, res) => {
  const body = req.body as { docType?: unknown; ref?: unknown; config?: unknown; locale?: unknown };
  if (!isDocType(body.docType)) throw new AccountingError('invalid_doc_type', 400);
  const locale = body.locale === 'fa' || body.locale === 'ps' ? body.locale : 'en';
  // Preview falls back to the newest document of the type when no ref given.
  let ref = String(body.ref ?? '');
  if (!ref) {
    const docs = listDocuments(getDb(), tenant(req), { docType: body.docType, limit: 1 });
    if (docs.length === 0) throw new AccountingError('no_preview_source', 409);
    ref = docs[0].docRef;
  }
  const buf = await previewPdf(getDb(), tenant(req), body.docType, ref, body.config ?? null, locale);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'no-store');
  res.send(buf);
});

/* ------------------------------- Documents ------------------------------- */

invoicesRouter.get('/documents', (req: AuthedRequest, res) => {
  const docType = isDocType(req.query.docType) ? req.query.docType : undefined;
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
  const documents = listDocuments(getDb(), tenant(req), {
    ...(docType ? { docType } : {}),
    ...(Number.isFinite(limit) ? { limit: limit as number } : {}),
  });
  res.json({ documents });
});

invoicesRouter.get('/documents/:docType/:docRef', (req: AuthedRequest, res) => {
  if (!isDocType(req.params.docType)) throw new AccountingError('invalid_doc_type', 400);
  const doc = getDocument(getDb(), tenant(req), req.params.docType, String(req.params.docRef));
  if (!doc) throw new AccountingError('document_not_found', 404);
  const { pdf, ...meta } = doc;
  if (req.query.meta === '1') {
    res.json({ document: meta });
    return;
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${doc.number}.pdf"`);
  res.setHeader('X-Document-Template', Buffer.from(doc.templateSnapshot).toString('base64url').slice(0, 120));
  res.send(pdf);
});

/**
 * Generate (or reprint) a document for a record. Idempotent unless force=1.
 * Returns document metadata + autoPrint flag (browser opens the dialog).
 */
invoicesRouter.post('/generate', requireRole('owner', 'manager'), async (req: AuthedRequest, res) => {
  const body = req.body as { docType?: unknown; ref?: unknown; locale?: unknown; force?: unknown };
  if (!isDocType(body.docType)) throw new AccountingError('invalid_doc_type', 400);
  const ref = String(body.ref ?? '');
  if (!/^\d+$/.test(ref)) throw new AccountingError('invalid_ref', 400);
  const locale = body.locale === 'fa' || body.locale === 'ps' ? body.locale : undefined;
  const db = getDb();
  const tid = tenant(req);
  const builders = {
    sales_invoice: () => buildForSale(db, tid, Number(ref), locale ?? 'en'),
    purchase_invoice: () => buildForPurchase(db, tid, Number(ref), locale ?? 'en'),
    quotation: () => buildForQuotation(db, tid, Number(ref), locale ?? 'en'),
    credit_note: () => buildForCreditNote(db, tid, Number(ref), locale ?? 'en'),
    debit_note: () => buildForDebitNote(db, tid, Number(ref), locale ?? 'en'),
    warranty_card: () => buildForWarranty(db, tid, Number(ref), locale ?? 'en'),
    repair_receipt: () => buildForRepair(db, tid, Number(ref), locale ?? 'en'),
    statement: () => buildForStatement(db, tid, Number(ref), locale ?? 'en'),
  };
  const build = (builders as Partial<Record<DocType, () => Promise<Awaited<ReturnType<typeof buildForSale>>>>>)[body.docType];
  if (!build) throw new AccountingError('unsupported_ref_type', 400);
  const { document, created } = await ensureDocument(db, tid, body.docType, ref, build, {
    ...(locale ? { locale } : {}),
    userId: req.auth!.id,
    force: body.force === true,
  });
  res.status(created ? 201 : 200).json({
    document: { ...document, pdf: undefined },
    created,
    autoPrint: autoPrintEnabled(db, tid),
  });
});
