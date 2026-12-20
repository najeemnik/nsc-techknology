import { Router, type NextFunction, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import { ensureInventoryDefaults } from '../inventory.js';
import {
  listQuickTrades,
  postQuickTrade,
  shopStatement,
  tradingSummary,
  type QuickTradeInput,
  type TradeType,
} from '../trading.js';

export const tradingRouter = Router();
tradingRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('trading'));

tradingRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) {
      ensureAccountingDefaults(getDb(), tenantId);
      ensureInventoryDefaults(getDb(), tenantId);
    }
    next();
  } catch (e) {
    next(e);
  }
});

function fail(res: Response, e: unknown): boolean {
  if (e instanceof AccountingError) {
    res.status(e.status).json({ error: e.message });
    return true;
  }
  return false;
}

function tenantOf(req: AuthedRequest): number {
  const t = req.auth!.tenantId;
  if (t === null) throw new AccountingError('forbidden', 403);
  return t;
}

/* -------------------------------- Shops -------------------------------- */

tradingRouter.get('/shops', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare('SELECT * FROM shops WHERE tenant_id = ? ORDER BY name')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    shops: rows.map((s) => ({
      id: Number(s.id),
      code: s.code as string,
      name: s.name as string,
      phone: (s.phone as string | null) ?? null,
      address: (s.address as string | null) ?? null,
      active: s.active === 1,
    })),
  });
});

tradingRouter.post('/shops', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { code, name, phone, address } = req.body ?? {};
    if (typeof code !== 'string' || !/^[A-Za-z0-9._-]{1,20}$/.test(code)) {
      res.status(400).json({ error: 'invalid_code' });
      return;
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (db.prepare('SELECT id FROM shops WHERE tenant_id = ? AND code = ?').get(tenantId, code)) {
      res.status(409).json({ error: 'code_taken' });
      return;
    }
    const info = db
      .prepare(
        `INSERT INTO shops (tenant_id, code, name, phone, address, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        code,
        name.trim(),
        typeof phone === 'string' ? phone : null,
        typeof address === 'string' ? address : null,
        req.auth!.id,
      );
    const id = Number(info.lastInsertRowid);
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'trading.shop_created',
      entity: 'shop',
      entityId: id,
      ip: clientIp(req),
      details: { code },
    });
    res.status(201).json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

tradingRouter.patch('/shops/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const shop = db
      .prepare('SELECT id FROM shops WHERE id = ? AND tenant_id = ?')
      .get(Number(req.params.id), tenantId) as { id: number } | undefined;
    if (!shop) throw new AccountingError('shop_not_found', 404);
    const { name, phone, address, active } = req.body ?? {};
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.length > 120) {
        res.status(400).json({ error: 'invalid_name' });
        return;
      }
      sets.push('name = ?');
      vals.push(name.trim());
    }
    if (phone !== undefined) {
      if (phone !== null && typeof phone !== 'string') {
        res.status(400).json({ error: 'invalid_phone' });
        return;
      }
      sets.push('phone = ?');
      vals.push(phone ?? null);
    }
    if (address !== undefined) {
      if (address !== null && typeof address !== 'string') {
        res.status(400).json({ error: 'invalid_address' });
        return;
      }
      sets.push('address = ?');
      vals.push(address ?? null);
    }
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'invalid_active' });
        return;
      }
      sets.push('active = ?');
      vals.push(active ? 1 : 0);
    }
    if (sets.length === 0) {
      res.status(400).json({ error: 'no_changes' });
      return;
    }
    db.prepare(`UPDATE shops SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(...vals, shop.id, tenantId);
    const row = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id) as Record<string, unknown>;
    res.json({
      shop: {
        id: Number(row.id),
        code: row.code as string,
        name: row.name as string,
        phone: (row.phone as string | null) ?? null,
        address: (row.address as string | null) ?? null,
        active: row.active === 1,
      },
    });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ----------------------------- Quick trades ----------------------------- */

tradingRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    const input: QuickTradeInput = {
      tenantId,
      tradeType: (typeof b.tradeType === 'string' ? b.tradeType : '') as TradeType,
      shopId: Number(b.shopId),
      tradeDate: typeof b.tradeDate === 'string' ? b.tradeDate : '',
      productId: b.productId !== undefined && b.productId !== null ? Number(b.productId) : undefined,
      variantId: b.variantId !== undefined && b.variantId !== null ? Number(b.variantId) : undefined,
      warehouseId: b.warehouseId !== undefined && b.warehouseId !== null ? Number(b.warehouseId) : undefined,
      customerId: b.customerId !== undefined && b.customerId !== null ? Number(b.customerId) : undefined,
      quantity: b.quantity !== undefined && b.quantity !== null ? Number(b.quantity) : undefined,
      condition: b.condition === 'used' || b.condition === 'defective' ? b.condition : undefined,
      unitCost: b.unitCost !== undefined && b.unitCost !== null && b.unitCost !== '' ? (String(b.unitCost) as never) : undefined,
      unitPrice: b.unitPrice !== undefined && b.unitPrice !== null && b.unitPrice !== '' ? (String(b.unitPrice) as never) : undefined,
      amountReceived:
        b.amountReceived !== undefined && b.amountReceived !== null && b.amountReceived !== ''
          ? (String(b.amountReceived) as never)
          : undefined,
      amountPaid: b.amountPaid !== undefined && b.amountPaid !== null && b.amountPaid !== '' ? (String(b.amountPaid) as never) : undefined,
      directExpenses:
        b.directExpenses !== undefined && b.directExpenses !== null && b.directExpenses !== ''
          ? (String(b.directExpenses) as never)
          : undefined,
      outProductId: b.outProductId !== undefined && b.outProductId !== null ? Number(b.outProductId) : undefined,
      outVariantId: b.outVariantId !== undefined && b.outVariantId !== null ? Number(b.outVariantId) : undefined,
      outQuantity: b.outQuantity !== undefined && b.outQuantity !== null ? Number(b.outQuantity) : undefined,
      outUnitPrice:
        b.outUnitPrice !== undefined && b.outUnitPrice !== null && b.outUnitPrice !== ''
          ? (String(b.outUnitPrice) as never)
          : undefined,
      outSerials: Array.isArray(b.outSerials) ? b.outSerials.map(String) : undefined,
      agent: b.agent === true || b.agent === 1,
      serials: Array.isArray(b.serials) ? b.serials.map(String) : undefined,
      clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
      notes: typeof b.notes === 'string' ? b.notes : null,
      createdBy: req.auth!.id,
    };
    const result = postQuickTrade(db, input);
    if (!result.duplicate) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'trading.quick_trade_created',
        entity: 'quick_trade',
        entityId: result.tradeId,
        ip: clientIp(req),
        details: { tradeType: result.tradeType, tradeNo: result.tradeNo },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

tradingRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const result = listQuickTrades(db, tenantId, {
    shopId: req.query.shopId ? Number(req.query.shopId) : undefined,
    type: typeof req.query.type === 'string' && req.query.type ? (req.query.type as TradeType) : undefined,
    from: typeof req.query.from === 'string' ? req.query.from : undefined,
    to: typeof req.query.to === 'string' ? req.query.to : undefined,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
    offset: req.query.offset ? Number(req.query.offset) : undefined,
  });
  res.json(result);
});

tradingRouter.get('/summary', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const summary = tradingSummary(db, tenantId, {
    from: typeof req.query.from === 'string' ? req.query.from : undefined,
    to: typeof req.query.to === 'string' ? req.query.to : undefined,
  });
  res.json({
    ...summary,
    note: 'contribution = gross margin − direct expenses; it is not net profit',
  });
});

tradingRouter.get('/shops/:id/statement', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const statement = shopStatement(db, tenantId, Number(req.params.id), {
    from: typeof req.query.from === 'string' ? req.query.from : undefined,
    to: typeof req.query.to === 'string' ? req.query.to : undefined,
  });
  res.json(statement);
});

tradingRouter.get('/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const result = listQuickTrades(db, tenantId, { limit: 1, offset: 0 });
  const row = db
    .prepare(
      `SELECT qt.*, s.name AS shop_name, p.name AS product_name FROM quick_trades qt
       JOIN shops s ON s.id = qt.shop_id
       LEFT JOIN products p ON p.id = qt.product_id
       WHERE qt.id = ? AND qt.tenant_id = ?`,
    )
    .get(Number(req.params.id), tenantId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'trade_not_found' });
    return;
  }
  void result;
  res.json({
    trade: {
      id: Number(row.id),
      tradeNo: Number(row.trade_no),
      tradeType: row.trade_type as TradeType,
      shopId: Number(row.shop_id),
      shopName: row.shop_name as string,
      productId: row.product_id !== null ? Number(row.product_id) : null,
      productName: (row.product_name as string | null) ?? null,
      quantity: Number(row.quantity),
      condition: row.condition as string,
      unitCost: row.unit_cost as string,
      unitPrice: row.unit_price as string,
      amountReceived: row.amount_received as string,
      amountPaid: row.amount_paid as string,
      directExpenses: row.direct_expenses as string,
      revenue: row.revenue as string,
      cogs: row.cogs as string,
      grossMargin: row.gross_margin as string,
      contribution: row.contribution as string,
      receivable: row.receivable as string,
      payable: row.payable as string,
      settlementStatus: row.settlement_status as string,
      tradeDate: row.trade_date as string,
      entryId: row.entry_id !== null ? Number(row.entry_id) : null,
      serials: row.serials ? (JSON.parse(row.serials as string) as string[]) : [],
      notes: (row.notes as string | null) ?? null,
    },
  });
});
