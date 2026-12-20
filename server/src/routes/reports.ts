import { Router } from 'express';
import * as XLSX from 'xlsx';
import { getDb } from '../db.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError } from '../accounting.js';
import { REPORT_NAMES, runReport, type ReportFilters } from '../reports.js';
import { createPdf, drawPageHeader, drawTable, hexOr, streamPdf } from '../pdf.js';

/**
 * Reports API — owner/manager, requires the `reports` module.
 * GET /api/reports?report=…&format=json|xlsx|csv|pdf plus common filters.
 * All monetary values are exact decimal strings from the report engine.
 */
export const reportsRouter = Router();
reportsRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('reports'));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function num(v: unknown): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
}

function filtersFrom(req: AuthedRequest): ReportFilters {
  const q = req.query as Record<string, unknown>;
  const f: ReportFilters = {};
  if (typeof q.from === 'string' && DATE_RE.test(q.from)) f.from = q.from;
  if (typeof q.to === 'string' && DATE_RE.test(q.to)) f.to = q.to;
  f.customerId = num(q.customerId);
  f.supplierId = num(q.supplierId);
  f.warehouseId = num(q.warehouseId);
  f.categoryId = num(q.categoryId);
  f.productId = num(q.productId);
  if (typeof q.currency === 'string' && /^[A-Z]{3}$/.test(q.currency)) f.currency = q.currency;
  if (typeof q.accountCode === 'string' && /^\d{3,4}$/.test(q.accountCode)) f.accountCode = q.accountCode;
  if (typeof q.status === 'string' && /^[a-z_]{1,40}$/.test(q.status)) f.status = q.status;
  return f;
}

reportsRouter.get('/names', (_req, res) => {
  res.json({ reports: REPORT_NAMES });
});

function sheetFor(name: string, result: ReturnType<typeof runReport>): XLSX.WorkSheet {
  const header = result.columns.map((c) => c.label);
  const body = result.rows.map((r) => result.columns.map((c) => r[c.key] ?? ''));
  const aoa: (string | number)[][] = [
    [result.title],
    [
      ...(result.meta?.from ? [`From ${result.meta.from}`] : []),
      ...(result.meta?.to ? [`To ${result.meta.to}`] : []),
      ...(result.meta?.currency ? [`Currency ${result.meta.currency}`] : []),
    ].filter(Boolean),
    [],
    header,
    ...(body as (string | number)[][]),
    [],
    ...(result.totals
      ? [['Totals', ...Object.entries(result.totals).map(([k, v]) => `${k}: ${v}`)]]
      : []),
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = result.columns.map((c) => ({ wch: Math.max(10, Math.min(40, c.label.length + 6)) }));
  void name;
  return ws;
}

function csvFor(result: ReturnType<typeof runReport>): string {
  const esc = (v: unknown): string => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines: string[] = [];
  lines.push(esc(result.title));
  if (result.meta?.currency) lines.push(esc(`Currency,${result.meta.currency}`));
  lines.push(result.columns.map((c) => esc(c.label)).join(','));
  for (const row of result.rows) lines.push(result.columns.map((c) => esc(row[c.key])).join(','));
  if (result.totals) {
    lines.push('');
    lines.push(['Total', ...Object.entries(result.totals).map(([k, v]) => `${k}=${v}`)].map(esc).join(','));
  }
  return lines.join('\n');
}

reportsRouter.get('/', (req: AuthedRequest, res) => {
  const tenantId = req.auth!.tenantId;
  if (tenantId === null) throw new AccountingError('forbidden', 403);
  const name = typeof req.query.report === 'string' ? req.query.report : '';
  const format = typeof req.query.format === 'string' ? req.query.format : 'json';
  if (!REPORT_NAMES.includes(name)) throw new AccountingError('report_not_found', 404);
  if (!['json', 'xlsx', 'csv', 'pdf'].includes(format)) throw new AccountingError('invalid_format', 400);

  const result = runReport(getDb(), tenantId, name, filtersFrom(req));

  if (format === 'xlsx') {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheetFor(name, result), name.slice(0, 31));
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
    res.send(buf);
    return;
  }
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
    res.send('﻿' + csvFor(result));
    return;
  }
  if (format === 'pdf') {
    const paper = 'A4' as const;
    const doc = createPdf({
      paper: { width: 595.28, height: 841.89 },
      info: { Title: result.title, Author: 'nik-smart-count' },
    });
    let y = drawPageHeader(doc, {
      title: result.title,
      subtitle: [
        result.meta?.from ? `From ${result.meta.from}` : '',
        result.meta?.to ? `To ${result.meta.to}` : '',
        result.meta?.currency ? `Currency: ${result.meta.currency}` : '',
      ]
        .filter(Boolean)
        .join('  ·  '),
    });
    y = drawTable(doc, {
      columns: result.columns.map((c) => ({ key: c.key, label: c.label, align: c.align })),
      rows: result.rows,
      startY: y,
      headerFill: hexOr('#2e7d5b', '#2e7d5b'),
    });
    if (result.totals) {
      y += 10;
      doc.fillColor('#2e7d5b').fontSize(10).font('Helvetica-Bold');
      doc.text(
        Object.entries(result.totals)
          .map(([k, v]) => `${k}: ${v}`)
          .join('   ·   '),
        doc.page.margins.left,
        y,
        { width: doc.page.width - doc.page.margins.left - doc.page.margins.right },
      );
    }
    void paper;
    streamPdf(doc, res, `${name}.pdf`);
    return;
  }
  res.json(result);
});
