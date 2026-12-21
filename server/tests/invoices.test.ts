import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PDFParse } from 'pdf-parse';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';
import { getGeneral, setSetting } from '../src/settings.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

let app: ReturnType<typeof createApp>;
let skuSeq = 0;

function getCookie(res: request.Response): string {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

async function login(email: string, password: string): Promise<string> {
  const res = await request(app).post('/api/auth/owner/login').send({ email, password });
  expect(res.status).toBe(200);
  return getCookie(res);
}

const ownerCookie = () => login('owner1@t1.local', 'Passw0rd1');
const TODAY = new Date().toISOString().slice(0, 10);

beforeEach(() => {
  closeDb();
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T1', 't1')`).run();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner1@t1.local', ?, 'owner')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'staff1@t1.local', ?, 'staff')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  app = createApp();
});

async function createProduct(cookie: string, overrides: Record<string, unknown> = {}): Promise<number> {
  skuSeq += 1;
  const res = await request(app)
    .post('/api/inventory/products')
    .set('Cookie', cookie)
    .send({ code: `SKU-${skuSeq}`, name: `Product ${skuSeq}`, ...overrides });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function quickPurchase(cookie: string, productId: number, qty: number, unitCost: string): Promise<number> {
  const sup = await request(app)
    .post('/api/suppliers')
    .set('Cookie', cookie)
    .send({ code: `S${Math.floor(Math.random() * 1e8)}`, name: `Sup ${Math.floor(Math.random() * 1e6)}` });
  const res = await request(app)
    .post('/api/purchases')
    .set('Cookie', cookie)
    .send({
      date: '2026-12-01',
      supplierId: sup.body.id,
      invoiceNo: `PINV-${Math.floor(Math.random() * 1e8)}`,
      currency: 'AFN',
      payment: { mode: 'credit' },
      lines: [{ productId, quantity: qty, unitCost, warrantyMonths: 12 }],
    });
  expect(res.status).toBe(201);
  return (res.body.purchaseId ?? res.body.id) as number;
}

async function createCustomer(cookie: string, name = 'Cust A'): Promise<number> {
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ name, phone: `555${Math.floor(Math.random() * 1e6)}` });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function makeSale(cookie: string): Promise<{ saleId: number; productId: number; customerId: number }> {
  const productId = await createProduct(cookie, { retailPrice: '800' });
  await quickPurchase(cookie, productId, 10, '500');
  const customerId = await createCustomer(cookie);
  const sale = await request(app)
    .post('/api/sales')
    .set('Cookie', cookie)
    .send({ date: TODAY, paymentMode: 'credit', customerId, lines: [{ productId, quantity: 2, unitPrice: '800' }] });
  expect(sale.status).toBe(201);
  expect(sale.body.status).toBe('completed');
  return { saleId: sale.body.saleId as number, productId, customerId };
}

async function getPdf(cookie: string, path: string): Promise<Buffer> {
  const res = await request(app).get(path).set('Cookie', cookie).buffer(true);
  expect(res.status).toBe(200);
  expect(Buffer.isBuffer(res.body)).toBe(true);
  const buf = res.body as Buffer;
  expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  return buf;
}

async function extractText(buf: Buffer): Promise<string> {
  const parsed = await new PDFParse({ data: buf }).getText();
  return parsed.text;
}

describe('invoice generation & secure persistence', () => {
  it('completed sales auto-generate an invoice PDF stored in the database', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);

    const docs = await request(app)
      .get('/api/invoices/documents')
      .query({ docType: 'sales_invoice' })
      .set('Cookie', owner);
    expect(docs.status).toBe(200);
    expect(docs.body.documents).toHaveLength(1);
    const meta = docs.body.documents[0];
    expect(meta.docRef).toBe(String(saleId));
    expect(meta.number).toMatch(/^INV-\d{6}$/);
    expect(meta.total).toBe('1600');
    expect(meta.byteSize).toBeGreaterThan(500);
    expect(meta.templateSnapshot).toBeTruthy();

    // PDF bytes served from the DB row
    const pdf = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    expect(pdf.length).toBe(meta.byteSize);
    const dbRow = getDb()
      .prepare('SELECT LENGTH(pdf) AS len, mime FROM invoice_documents WHERE tenant_id = 1 AND doc_type = ? AND doc_ref = ?')
      .get('sales_invoice', String(saleId)) as { len: number; mime: string };
    expect(dbRow.len).toBe(meta.byteSize);
    expect(dbRow.mime).toBe('application/pdf');

    // reprint = same original bytes (idempotent, historical fidelity)
    const gen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId });
    expect(gen.status).toBe(200);
    expect(gen.body.created).toBe(false);
    const again = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    expect(again.equals(pdf)).toBe(true);

    // historical detail survives template changes
    const save = await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({ name: 'Redesign', isDefault: true, config: { footerText: 'NEW DESIGN', primaryColor: '#aa0000' } });
    expect(save.status).toBe(201);
    const after = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    expect(after.equals(pdf)).toBe(true); // original bytes untouched without force
    const metaAfter = (
      await request(app).get('/api/invoices/documents').query({ docType: 'sales_invoice' }).set('Cookie', owner)
    ).body.documents[0];
    expect(JSON.parse(metaAfter.templateSnapshot).footerText).not.toBe('NEW DESIGN');
  });

  it('generates purchase invoices, quotations, credit notes, statements and repair receipts', async () => {
    const owner = await ownerCookie();
    const { saleId, productId, customerId } = await makeSale(owner);

    // purchase invoice (auto? no — explicit generate)
    const purchaseId = await quickPurchase(owner, productId, 5, '400');
    const purchase = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'purchase_invoice', ref: purchaseId });
    expect(purchase.status).toBe(201);
    await getPdf(owner, `/api/invoices/documents/purchase_invoice/${purchaseId}`);

    // quotation
    const quote = await request(app)
      .post('/api/sales/quotations')
      .set('Cookie', owner)
      .send({ customerId, date: TODAY, lines: [{ productId, quantity: 1, unitPrice: '900' }] });
    expect(quote.status).toBe(201);
    const quoteGen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'quotation', ref: quote.body.quoteId ?? quote.body.id });
    expect(quoteGen.status).toBe(201);
    const quoteRef = quote.body.quoteId ?? quote.body.id;
    await getPdf(owner, `/api/invoices/documents/quotation/${quoteRef}`);

    // credit note from a return
    const returnable = await request(app).get(`/api/returns/sales/${saleId}/lines`).set('Cookie', owner);
    const line = (returnable.body.lines as { saleLineId: number; productId: number; unitPrice: string }[])[0];
    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: TODAY,
        lines: [{ saleLineId: line.saleLineId, productId: line.productId, quantity: 1, unitPrice: line.unitPrice }],
        reason: 'damaged',
        settlement: 'credit_note',
      });
    expect(ret.status).toBe(201);
    const credit = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'credit_note', ref: ret.body.returnId });
    expect(credit.status).toBe(201);
    const creditPdf = await getPdf(owner, `/api/invoices/documents/credit_note/${ret.body.returnId}`);
    expect((await extractText(creditPdf)).length).toBeGreaterThan(10);

    // account statement
    const stm = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'statement', ref: customerId });
    expect(stm.status).toBe(201);
    const stmPdf = await getPdf(owner, `/api/invoices/documents/statement/${customerId}`);
    expect((await extractText(stmPdf))).toContain('ACCOUNT STATEMENT');

    // repair receipt
    const job = await request(app)
      .post('/api/repairs')
      .set('Cookie', owner)
      .send({ customerId, deviceName: 'Laptop', problem: 'No boot', serviceType: 'diagnostics' });
    expect(job.status).toBe(201);
    const rpr = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'repair_receipt', ref: job.body.jobId });
    expect(rpr.status).toBe(201);
    await getPdf(owner, `/api/invoices/documents/repair_receipt/${job.body.jobId}`);
  });

  it('warranty cards render when the sale carries warranty coverage', async () => {
    const owner = await ownerCookie();
    // serial-tracked product with12-month warranty (store card auto-created per serial)
    const pid = await createProduct(owner, { retailPrice: '800', trackSerials: true, warrantyMonths: 12 });
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: `WS${Math.floor(Math.random() * 1e8)}`, name: 'W Sup' });
    const pur = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: sup.body.id,
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId: pid, quantity: 1, unitCost: '500', serials: ['SN-WAR-1'] }],
      });
    expect(pur.status).toBe(201);
    const customerId = await createCustomer(owner);
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: TODAY,
        paymentMode: 'cash',
        customerId,
        lines: [{ productId: pid, quantity: 1, unitPrice: '800', serials: ['SN-WAR-1'] }],
      });
    expect(sale.status).toBe(201);
    const warranties = await request(app).get('/api/warranties').set('Cookie', owner);
    expect(warranties.status).toBe(200);
    const list = warranties.body.warranties ?? [];
    expect(list.length).toBeGreaterThanOrEqual(1);
    const warrantyId = list[0].id;
    const gen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'warranty_card', ref: warrantyId });
    expect(gen.status).toBe(201);
    const pdf = await getPdf(owner, `/api/invoices/documents/warranty_card/${warrantyId}`);
    const text = await extractText(pdf);
    expect(text).toContain('WARRANTY CARD');
    expect(text).toContain(list[0].serial);
  });
});

describe('RTL rendering (Persian) & paper sizes', () => {
  it('fa invoices embed Vazirmatn and extract in visual word order', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);
    // sale auto-generated an English doc; force a Persian regeneration
    const gen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, locale: 'fa', force: true });
    expect(gen.status).toBe(200);
    const pdf = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    expect(pdf.toString('latin1')).toContain('FontFile2'); // embedded RTL font program

    const text = await extractText(pdf);
    // logical order must NOT appear; visual order must (spaces may be dropped
    // by the extraction, so compare space-stripped)
    const flat = text.replace(/\s+/g, '');
    expect(flat).toContain('فروشفاکتور');
    expect(flat).not.toContain('فاکتورفروش');
  });

  it('ps (Pashto) invoices embed the RTL font and render the Pashto title', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);
    const gen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, locale: 'ps', force: true });
    expect(gen.status).toBe(200);
    const pdf = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    expect(pdf.toString('latin1')).toContain('FontFile2');
    const flat = (await extractText(pdf)).replace(/\s+/g, '');
    // Pashto title 'د فروخت فاکتور' → visual left-to-right = 'فاکتور فروخت د'
    expect(flat).toContain('فاکتورفروختد');
    expect(flat).not.toContain('دفروختفاکتور');
  });

  it('A3 and A5 print layouts use the exact MediaBox widths', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);

    await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({ name: 'A3', isDefault: true, config: { paperSize: 'A3' } });
    await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, force: true });
    const a3 = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    expect(a3.toString('latin1')).toMatch(/841\.89/); // A3 width

    await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({ name: 'A5', isDefault: true, config: { paperSize: 'A5' } });
    await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, force: true });
    const a5 = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    expect(a5.toString('latin1')).toMatch(/419\.53/); // A5 width
  });

  it('thermal paper sizes set the exact MediaBox width (80mm / 58mm)', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);

    const save = await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({ name: 'Thermal80', isDefault: true, config: { paperSize: '80mm' } });
    expect(save.status).toBe(201);
    const gen80 = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, force: true });
    expect(gen80.status).toBe(200);
    const pdf80 = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    const box80 = pdf80.toString('latin1');
    expect(box80).toMatch(/226\.77/); // 80mm = 226.77pt
    expect(gen80.body.document.paperSize).toBe('80mm');

    // 58mm roll
    const save58 = await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({ name: 'Thermal58', isDefault: true, config: { paperSize: '58mm' } });
    expect(save58.status).toBe(201);
    const gen58 = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, force: true });
    expect(gen58.status).toBe(200);
    const pdf58 = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    // 58mm = 164.4094pt
    expect(pdf58.toString('latin1')).toMatch(/164\.4[01]/);
  });

  it('custom paper size is honoured (mm → points)', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);
    const save = await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({ name: 'Custom', isDefault: true, config: { paperSize: 'custom', paperCustom: { widthMm: 100, heightMm: 150 } } });
    expect(save.status).toBe(201);
    await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, force: true });
    const pdf = await getPdf(owner, `/api/invoices/documents/sales_invoice/${saleId}`);
    // 100mm = 283.46pt
    expect(pdf.toString('latin1')).toMatch(/283\.4[56]/);
  });
});

describe('designer, auto-print and permissions', () => {
  it('designer saves config, live preview renders it, invalid colors are sanitized', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);

    const save = await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({
        name: 'Branded',
        isDefault: true,
        config: {
          primaryColor: '#112233',
          footerText: 'PAID — Thank you',
          showBarcode: true,
          showSignature: true,
          paperSize: 'A5',
          fontFamily: 'vazirmatn',
          marginsMm: { top: 10, right: 10, bottom: 10, left: 10 },
        },
      });
    expect(save.status).toBe(201);
    const parsed = JSON.parse(save.body.template.config);
    expect(parsed.primaryColor).toBe('#112233');
    expect(parsed.paperSize).toBe('A5');
    expect(parsed.fontFamily).toBe('vazirmatn');

    // invalid color sanitized (never stored)
    const bad = await request(app)
      .post('/api/invoices/templates')
      .set('Cookie', owner)
      .send({ name: 'Bad', config: { primaryColor: '#zzzzzz', paperSize: 'B5' } });
    expect(bad.status).toBe(201);
    const badParsed = JSON.parse(bad.body.template.config);
    expect(badParsed.primaryColor).toMatch(/^#[0-9a-f]{6}$/);
    expect(['A4', 'A3', 'A5', '80mm', '58mm', 'custom']).toContain(badParsed.paperSize);

    // live preview with unsaved config → immediate PDF
    const preview = await request(app)
      .post('/api/invoices/preview')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, config: { paperSize: '80mm', footerText: 'PREVIEW' } });
    expect(preview.status).toBe(200);
    expect(preview.headers['content-type']).toContain('pdf');
    expect(Buffer.isBuffer(preview.body)).toBe(true);
    expect((preview.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((preview.body as Buffer).toString('latin1')).toMatch(/226\.77/);
  });

  it('auto-print flag flows through settings into generate responses', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);

    const off = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, force: true });
    expect(off.body.autoPrint).toBe(false);

    // general settings are platform-managed; flip the persisted flag directly
    const g = getGeneral(getDb());
    setSetting(
      getDb(),
      'global',
      null,
      'general',
      { ...g, printPreferences: { ...g.printPreferences, autoPrint: true } },
      null,
    );

    const on = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: saleId, force: true });
    expect(on.body.autoPrint).toBe(true);
  });

  it('permissions: staff may download but not manage; tenants are isolated', async () => {
    const owner = await ownerCookie();
    const { saleId } = await makeSale(owner);
    const staff = await login('staff1@t1.local', 'Passw0rd1');

    // staff can list + download for reprint
    expect((await request(app).get('/api/invoices/documents').set('Cookie', staff)).status).toBe(200);
    await getPdf(staff, `/api/invoices/documents/sales_invoice/${saleId}`);

    // staff cannot manage templates, preview or generate
    expect((await request(app).get('/api/invoices/templates').set('Cookie', staff)).status).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/invoices/templates')
          .set('Cookie', staff)
          .send({ name: 'X', config: {} })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/invoices/generate')
          .set('Cookie', staff)
          .send({ docType: 'sales_invoice', ref: saleId })
      ).status,
    ).toBe(403);

    // other tenant gets404 for this document
    const db = getDb();
    db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T2', 't2')`).run();
    const t2 = db.prepare(`SELECT id FROM tenants WHERE slug='t2'`).get() as { id: number };
    db.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner2@t2.local', ?, 'owner')`,
    ).run(t2.id, hashPassword('Passw0rd1'));
    const owner2 = await login('owner2@t2.local', 'Passw0rd1');
    const cross = await request(app)
      .get(`/api/invoices/documents/sales_invoice/${saleId}`)
      .set('Cookie', owner2);
    expect(cross.status).toBe(404);

    // unauthenticated → 401
    expect((await request(app).get('/api/invoices/documents')).status).toBe(401);
  });

  it('unknown refs and malformed doc types are rejected', async () => {
    const owner = await ownerCookie();
    // debit notes are supported now — a missing purchase return is a404
    expect(
      (
        await request(app)
          .post('/api/invoices/generate')
          .set('Cookie', owner)
          .send({ docType: 'debit_note', ref: '999999' })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post('/api/invoices/generate')
          .set('Cookie', owner)
          .send({ docType: 'sales_invoice', ref: 'abc' })
      ).status,
    ).toBe(400);
    expect(
      (await request(app).get('/api/invoices/documents/sales_invoice/999999').set('Cookie', owner)).status,
    ).toBe(404);
  });

  it('debit notes render from purchase returns', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '800' });
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: `DS${Math.floor(Math.random() * 1e8)}`, name: 'Debit Sup' });
    const pur = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: sup.body.id,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 5, unitCost: '400' }],
      });
    expect(pur.status).toBe(201);
    const detail = await request(app)
      .get(`/api/purchases/${pur.body.purchaseId}`)
      .set('Cookie', owner);
    expect(detail.status).toBe(200);
    const pLine = (detail.body.purchase.lines as { id: number; productId: number }[])[0];

    const ret = await request(app)
      .post('/api/returns/purchase')
      .set('Cookie', owner)
      .send({
        supplierId: sup.body.id,
        purchaseId: pur.body.purchaseId,
        date: TODAY,
        reason: 'overcharge',
        settlement: 'ap',
        lines: [{ purchaseLineId: pLine.id, productId: pLine.productId, quantity: 1 }],
      });
    expect(ret.status).toBe(201);

    const gen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'debit_note', ref: ret.body.returnId });
    expect(gen.status).toBe(201);
    expect(gen.body.document.number).toMatch(/^DBN-\d{6}$/);
    const pdf = await getPdf(owner, `/api/invoices/documents/debit_note/${ret.body.returnId}`);
    const text = await extractText(pdf);
    expect(text).toContain('DEBIT NOTE');
    expect(text).toContain('Debit Sup');
    // listed in the document index
    const docs = await request(app)
      .get('/api/invoices/documents')
      .query({ docType: 'debit_note' })
      .set('Cookie', owner);
    expect(docs.body.documents).toHaveLength(1);
  });
});
