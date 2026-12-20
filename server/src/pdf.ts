import PDFDocument from 'pdfkit';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Response } from 'express';

/**
 * Shared PDF engine: paper sizes (incl. thermal rolls), RTL font handling,
 * table layout, hex colors, and stream-to-response helpers.
 *
 * English uses the built-in Helvetica face. Persian/Pashto (and any RTL locale)
 * embed Vazirmatn (SIL OFL, npm `vazirmatn`) — fontkit applies the Arabic
 * shaping + visual reordering, so extracted text comes out in visual order.
 */

export type PaperSize = 'A4' | 'A3' | 'A5' | '80mm' | '58mm' | 'custom';

export interface Paper {
  width: number; // points
  height: number; // points
}

const MM = 72 / 25.4;

export const PAPER_SIZES: Record<PaperSize, [number, number]> = {
  A4: [595.28, 841.89],
  A3: [841.89, 1190.55],
  A5: [419.53, 595.28],
  '80mm': [80 * MM, 200 * MM], // thermal roll: 80mm wide, default 200mm window
  '58mm': [58 * MM, 200 * MM],
  custom: [210 * MM, 297 * MM],
};

export function resolvePaper(size: string, custom?: { widthMm?: number; heightMm?: number }): Paper {
  const key = (Object.keys(PAPER_SIZES) as PaperSize[]).includes(size as PaperSize)
    ? (size as PaperSize)
    : 'A4';
  if (key === 'custom') {
    const w = Number(custom?.widthMm);
    const h = Number(custom?.heightMm);
    return {
      width: Number.isFinite(w) && w > 0 && w <= 2000 ? w * MM : 210 * MM,
      height: Number.isFinite(h) && h > 0 && h <= 4000 ? h * MM : 297 * MM,
    };
  }
  const [width, height] = PAPER_SIZES[key];
  return { width, height };
}

/** Thermal receipt widths in millimetres (print-layout contract). */
export const THERMAL_WIDTHS_MM: Record<string, number> = { '80mm': 80, '58mm': 58 };

export const RTL_LOCALES = ['fa', 'ps', 'ar'] as const;
export type PdfLocale = 'en' | 'fa' | 'ps';

export function isRtl(locale: string): boolean {
  return (RTL_LOCALES as readonly string[]).includes(locale);
}

const FONT_DIR = join(process.cwd(), 'node_modules/vazirmatn/fonts/ttf');
const FONT_REGULAR = join(FONT_DIR, 'Vazirmatn-Regular.ttf');
const FONT_BOLD = join(FONT_DIR, 'Vazirmatn-Bold.ttf');

export function rtlFontAvailable(): boolean {
  return existsSync(FONT_REGULAR) && existsSync(FONT_BOLD);
}

export interface TableColumn {
  key: string;
  label: string;
  width?: number; // points; omitted → equal share
  align?: 'left' | 'right' | 'center';
}

export interface TableOptions {
  columns: TableColumn[];
  rows: Record<string, unknown>[];
  startY: number;
  fontSize?: number;
  headerFill?: string;
  rowHeight?: number;
  format?: (key: string, value: unknown) => string;
  /** Font faces for cells (RTL documents pass Vazirmatn faces). */
  fonts?: { regular: string; bold: string };
}

const HEX = /^#[0-9a-fA-F]{6}$/;

export function hexOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && HEX.test(value) ? value : fallback;
}

/**
 * Draw a paginated table; returns the final Y position. Repeats the header
 * row on every page. Right-aligned numeric columns are the default for money.
 */
export function drawTable(
  doc: PDFKit.PDFDocument,
  opts: TableOptions,
): number {
  const margin = (doc.page.margins?.left ?? 40);
  const pageWidth = doc.page.width;
  const usable = pageWidth - margin - (doc.page.margins?.right ?? 40);
  const fontSize = opts.fontSize ?? 9;
  const rowHeight = opts.rowHeight ?? fontSize + 7;
  const cols = opts.columns;
  const fixed = cols.reduce((s, c) => s + (c.width ?? 0), 0);
  const flexible = cols.filter((c) => c.width === undefined);
  const share = flexible.length > 0 ? Math.max(30, (usable - fixed) / flexible.length) : 0;
  const widths = cols.map((c) => c.width ?? share);
  const headerFill = hexOr(opts.headerFill, '#2e7d5b');
  const regular = opts.fonts?.regular ?? 'Helvetica';
  const bold = opts.fonts?.bold ?? 'Helvetica-Bold';

  const drawHeader = (y: number): number => {
    doc.save();
    doc.rect(margin, y, usable, rowHeight).fill(headerFill);
    doc.fillColor('#ffffff').fontSize(fontSize).font(bold);
    let x = margin;
    cols.forEach((c, i) => {
      const align = c.align ?? 'left';
      const label = String(c.label ?? '');
      const tx = align === 'right' ? x + widths[i] - 6 : align === 'center' ? x + widths[i] / 2 : x + 6;
      doc.text(label, tx, y + 3, { width: widths[i] - 12, align, lineBreak: false });
      x += widths[i];
    });
    doc.restore();
    return y + rowHeight;
  };

  let y = drawHeader(opts.startY);
  opts.rows.forEach((row, idx) => {
    if (y + rowHeight > doc.page.height - (doc.page.margins?.bottom ?? 40)) {
      doc.addPage();
      y = drawHeader(doc.page.margins?.top ?? 40);
    }
    if (idx % 2 === 1) {
      doc.save().fillColor('#f4f6f5').rect(margin, y, usable, rowHeight).fill().restore();
    }
    doc.fillColor('#1a1a1a').fontSize(fontSize).font(regular);
    let x = margin;
    cols.forEach((c, i) => {
      const align = c.align ?? 'left';
      const raw = row[c.key];
      const text = opts.format ? opts.format(c.key, raw) : raw == null ? '' : String(raw);
      const tx = align === 'right' ? x + widths[i] - 6 : align === 'center' ? x + widths[i] / 2 : x + 6;
      doc.text(text, tx, y + 3, { width: widths[i] - 12, align, lineBreak: false });
      x += widths[i];
    });
    y += rowHeight;
  });
  return y;
}

export interface HeaderBlock {
  title: string;
  subtitle?: string;
  right?: string[];
  primaryColor?: string;
  locale?: PdfLocale;
}

/** Standard report/invoice page header; returns the Y below the header. */
export function drawPageHeader(doc: PDFKit.PDFDocument, block: HeaderBlock): number {
  const left = doc.page.margins?.left ?? 40;
  const right = doc.page.margins?.right ?? 40;
  const top = doc.page.margins?.top ?? 40;
  const primary = hexOr(block.primaryColor, '#2e7d5b');
  const rtl = isRtl(block.locale ?? 'en');
  const font = rtl && rtlFontAvailable() ? 'Vazirmatn' : 'Helvetica';
  const fontBold = rtl && rtlFontAvailable() ? 'Vazirmatn-Bold' : 'Helvetica-Bold';

  doc.fillColor(primary).fontSize(16).font(fontBold);
  doc.text(block.title, left, top, { width: doc.page.width - left - right, align: rtl ? 'right' : 'left' });
  let y = top + 22;
  if (block.subtitle) {
    doc.fillColor('#555555').fontSize(9).font(font);
    doc.text(block.subtitle, left, y, { width: doc.page.width - left - right, align: rtl ? 'right' : 'left' });
    y += 14;
  }
  if (block.right && block.right.length > 0) {
    doc.fillColor('#333333').fontSize(9).font(font);
    doc.text(block.right.join('  ·  '), left, y, {
      width: doc.page.width - left - right,
      align: rtl ? 'right' : 'left',
    });
    y += 14;
  }
  doc.moveTo(left, y).lineTo(doc.page.width - right, y).lineWidth(1).strokeColor(primary).stroke();
  return y + 12;
}

/** Draw RTL-safe text with the locale-appropriate face; returns next Y. */
export function drawText(
  doc: PDFKit.PDFDocument,
  text: string,
  opts: { x: number; y: number; width: number; size?: number; color?: string; bold?: boolean; align?: 'left' | 'right' | 'center'; locale?: PdfLocale } ,
): number {
  const rtl = isRtl(opts.locale ?? 'en');
  const available = rtlFontAvailable();
  const face = opts.bold
    ? rtl && available
      ? 'Vazirmatn-Bold'
      : 'Helvetica-Bold'
    : rtl && available
      ? 'Vazirmatn'
      : 'Helvetica';
  doc.fillColor(hexOr(opts.color, '#1a1a1a')).fontSize(opts.size ?? 10).font(face);
  doc.text(text, opts.x, opts.y, { width: opts.width, align: opts.align ?? (rtl ? 'right' : 'left') });
  return doc.y;
}

/** Stream a finished PDF document to an HTTP response. */
export function streamPdf(doc: PDFKit.PDFDocument, res: Response, filename?: string): void {
  res.setHeader('Content-Type', 'application/pdf');
  if (filename) {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
    );
  }
  doc.pipe(res);
  doc.end();
}

/** Collect a PDF document into a Buffer (for persistence). */
export function bufferPdf(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

/** New document with the given paper + margins (points). */
export function createPdf(opts: {
  paper: Paper;
  margins?: { top?: number; right?: number; bottom?: number; left?: number };
  info?: { Title?: string; Author?: string; Producer?: string };
}): PDFKit.PDFDocument {
  const m = opts.margins ?? {};
  const doc = new PDFDocument({
    size: [opts.paper.width, opts.paper.height],
    margins: { top: m.top ?? 40, right: m.right ?? 40, bottom: m.bottom ?? 40, left: m.left ?? 40 },
    info: { ...opts.info, Producer: 'nik-smart-count' },
    autoFirstPage: true,
  });
  registerRtlFonts(doc);
  return doc;
}

/** Register the embedded RTL faces on a document (idempotent per doc). */
export function registerRtlFonts(doc: PDFKit.PDFDocument): boolean {
  if (!rtlFontAvailable()) return false;
  doc.registerFont('Vazirmatn', FONT_REGULAR);
  doc.registerFont('Vazirmatn-Bold', FONT_BOLD);
  return true;
}
