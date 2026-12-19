import { Router, type NextFunction, type Response } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import {
  AccountingError,
  defaultCashRegister,
  ensureAccountingDefaults,
  findAccount,
  postJournal,
} from '../accounting.js';
import { decAdd, decCmp, decSub, isValidAmount, isValidDec, sumDecValues, type Dec } from '../decimal.js';

export const capitalRouter = Router();
capitalRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('capital_drawings'));

capitalRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) ensureAccountingDefaults(getDb(), tenantId);
    next();
  } catch (e) {
    next(e);
  }
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

function getPartner(db: ReturnType<typeof getDb>, tenantId: number, id: unknown) {
  const p = db
    .prepare('SELECT * FROM partners WHERE id = ? AND tenant_id = ?')
    .get(Number(id), tenantId) as unknown as
    | { id: number; name: string; ownership_percent: string; share_of_profit: string; account_id: number | null }
    | undefined;
  if (!p) throw new AccountingError('partner_not_found', 404);
  return p;
}

function ownershipSum(db: ReturnType<typeof getDb>, tenantId: number, excludeId?: number): Dec {
  const rows = db
    .prepare(
      `SELECT ownership_percent FROM partners
       WHERE tenant_id = ? AND active = 1 AND id <> ?`,
    )
    .all(tenantId, excludeId ?? -1) as unknown as { ownership_percent: string }[];
  return sumDecValues(rows.map((r) => r.ownership_percent as Dec));
}

function nextPartnerCode(db: ReturnType<typeof getDb>, tenantId: number): string {
  const rows = db
    .prepare(
      `SELECT code FROM accounts WHERE tenant_id = ? AND code LIKE '31%' AND code <> '3100' AND LENGTH(code) = 4`,
    )
    .all(tenantId) as unknown as { code: string }[];
  let max = 3100;
  for (const r of rows) {
    const n = Number(r.code);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return String(max + 1);
}

/* -------------------------------- Partners -------------------------------- */

capitalRouter.get('/partners', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const partners = db
    .prepare('SELECT * FROM partners WHERE tenant_id = ? ORDER BY id')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    partners: partners.map((p) => {
      const accountId = (p.account_id as number | null) ?? null;
      let capitalBalance: Dec = '0';
      if (accountId !== null) {
        const row = db
          .prepare(
            `SELECT
               COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'debit'  THEN jl.amount_func END), '') AS d,
               COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'credit' THEN jl.amount_func END), '') AS c
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id
             WHERE je.tenant_id = ? AND jl.account_id = ? AND je.status IN ('posted','reversed')`,
          )
          .get(tenantId, accountId) as { d: string; c: string };
        let d: Dec = '0';
        let c: Dec = '0';
        for (const v of row.d.split(',').filter(Boolean)) d = decAdd(d, v);
        for (const v of row.c.split(',').filter(Boolean)) c = decAdd(c, v);
        // credit-normal equity: balance = credits − debits
        capitalBalance = decCmp(c, d) >= 0 ? decSub(c, d) : `-${decSub(d, c)}`;
      }
      return {
        id: Number(p.id),
        name: p.name as string,
        ownershipPercent: p.ownership_percent as string,
        shareOfProfit: p.share_of_profit as string,
        active: p.active === 1,
        accountId,
        capitalBalance,
      };
    }),
  });
});

capitalRouter.post('/partners', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { name, ownershipPercent, shareOfProfit, openingCapital, registerId, date } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    const own = ownershipPercent === undefined ? '0' : String(ownershipPercent);
    const sop = shareOfProfit === undefined ? '0' : String(shareOfProfit);
    if (!isValidDec(own) || decCmp(own as Dec, '0') < 0 || decCmp(own as Dec, '100') > 0) {
      res.status(400).json({ error: 'invalid_ownership' });
      return;
    }
    if (!isValidDec(sop) || decCmp(sop as Dec, '0') < 0 || decCmp(sop as Dec, '100') > 0) {
      res.status(400).json({ error: 'invalid_share' });
      return;
    }
    const dup = db
      .prepare('SELECT id FROM partners WHERE tenant_id = ? AND name = ?')
      .get(tenantId, name.trim()) as { id: number } | undefined;
    if (dup) {
      res.status(409).json({ error: 'name_taken' });
      return;
    }
    const total = decAdd(ownershipSum(db, tenantId), own as Dec);
    if (decCmp(total, '100') > 0) {
      res.status(409).json({ error: 'ownership_exceeds_100' });
      return;
    }
    let opening: Dec | null = null;
    if (openingCapital !== undefined && openingCapital !== null) {
      if (typeof openingCapital !== 'string' || !isValidAmount(openingCapital) || decCmp(openingCapital as Dec, '0') <= 0) {
        res.status(400).json({ error: 'invalid_opening_capital' });
        return;
      }
      opening = openingCapital as Dec;
    }
    const openingDate = typeof date === 'string' && DATE_RE.test(date) ? date : new Date().toISOString().slice(0, 10);

    const created = withTransaction((c) => {
      const code = nextPartnerCode(c, tenantId);
      const accInfo = c
        .prepare(
          `INSERT INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
           VALUES (?, ?, ?, 'equity', 'partner', 0, 1)`,
        )
        .run(tenantId, code, `${name.trim()} Capital`);
      const accountId = Number(accInfo.lastInsertRowid);
      const info = c
        .prepare(
          `INSERT INTO partners (tenant_id, name, ownership_percent, share_of_profit, account_id, created_by)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(tenantId, name.trim(), own, sop, accountId, req.auth!.id);
      const partnerId = Number(info.lastInsertRowid);
      if (opening !== null) {
        const reg =
          registerId !== undefined && registerId !== null
            ? getRegisterRow(c, tenantId, registerId)
            : defaultCashRegister(c, tenantId);
        postJournal(c, {
          tenantId,
          date: openingDate,
          description: `Initial capital — ${name.trim()}`,
          sourceModule: 'capital',
          createdBy: req.auth!.id,
          lines: [
            { accountId: reg.account_id, side: 'debit', amount: opening, currency: reg.currency },
            { accountId, side: 'credit', amount: opening, currency: reg.currency, partyType: 'partner', partyId: partnerId },
          ],
        });
      }
      audit(c, {
        tenantId,
        userId: req.auth!.id,
        action: 'accounting.partner_created',
        entity: 'partner',
        entityId: partnerId,
        ip: clientIp(req),
        details: { name: name.trim(), ownership: own, openingCapital: opening },
      });
      return { id: partnerId, accountId, code };
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

interface RegisterRowLite {
  id: number;
  account_id: number;
  currency: string;
}

function getRegisterRow(db: ReturnType<typeof getDb>, tenantId: number, id: unknown): RegisterRowLite {
  const r = db
    .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
    .get(Number(id), tenantId) as unknown as RegisterRowLite | undefined;
  if (!r) throw new AccountingError('register_not_found', 404);
  return r;
}

capitalRouter.patch('/partners/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const partner = getPartner(db, tenantId, req.params.id);
    const { name, ownershipPercent, shareOfProfit, active } = req.body ?? {};
    if (ownershipPercent !== undefined) {
      const own = String(ownershipPercent);
      if (!isValidDec(own) || decCmp(own as Dec, '0') < 0 || decCmp(own as Dec, '100') > 0) {
        res.status(400).json({ error: 'invalid_ownership' });
        return;
      }
      const total = decAdd(ownershipSum(db, tenantId, partner.id), own as Dec);
      if (decCmp(total, '100') > 0) {
        res.status(409).json({ error: 'ownership_exceeds_100' });
        return;
      }
      db.prepare('UPDATE partners SET ownership_percent = ? WHERE id = ? AND tenant_id = ?').run(own, partner.id, tenantId);
    }
    if (shareOfProfit !== undefined) {
      const sop = String(shareOfProfit);
      if (!isValidDec(sop) || decCmp(sop as Dec, '0') < 0 || decCmp(sop as Dec, '100') > 0) {
        res.status(400).json({ error: 'invalid_share' });
        return;
      }
      db.prepare('UPDATE partners SET share_of_profit = ? WHERE id = ? AND tenant_id = ?').run(sop, partner.id, tenantId);
    }
    if (typeof name === 'string' && name.trim()) {
      if (name.length > 120) {
        res.status(400).json({ error: 'invalid_name' });
        return;
      }
      const dup = db
        .prepare('SELECT id FROM partners WHERE tenant_id = ? AND name = ? AND id <> ?')
        .get(tenantId, name.trim(), partner.id) as { id: number } | undefined;
      if (dup) {
        res.status(409).json({ error: 'name_taken' });
        return;
      }
      db.prepare('UPDATE partners SET name = ? WHERE id = ? AND tenant_id = ?').run(name.trim(), partner.id, tenantId);
    }
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'invalid_active' });
        return;
      }
      db.prepare('UPDATE partners SET active = ? WHERE id = ? AND tenant_id = ?').run(active ? 1 : 0, partner.id, tenantId);
    }
    res.json({ id: partner.id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ Capital events ------------------------------ */

capitalRouter.get('/capital', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const entries = db
    .prepare(
      `SELECT * FROM journal_entries
       WHERE tenant_id = ? AND source_module = 'capital'
       ORDER BY entry_date DESC, entry_no DESC`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  const lineStmt = db.prepare(
    `SELECT jl.*, a.code AS account_code, a.name AS account_name FROM journal_lines jl
     JOIN accounts a ON a.id = jl.account_id WHERE jl.entry_id = ?`,
  );
  res.json({
    events: entries.map((e) => ({
      id: Number(e.id),
      entryNo: Number(e.entry_no),
      date: e.entry_date as string,
      description: e.description as string,
      status: e.status as string,
      lines: (lineStmt.all(Number(e.id)) as unknown as Record<string, unknown>[]).map((l) => ({
        accountId: Number(l.account_id),
        accountCode: l.account_code as string,
        side: l.side as string,
        amount: l.amount as string,
        currency: l.currency as string,
        partyId: (l.party_id as number | null) ?? null,
      })),
    })),
  });
});

capitalRouter.post('/capital/contribution', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { partnerId, amount, date, registerId, memo } = req.body ?? {};
    const partner = getPartner(db, tenantId, partnerId);
    if (!partner.account_id) {
      res.status(400).json({ error: 'partner_account_missing' });
      return;
    }
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof amount !== 'string' || !isValidAmount(amount) || decCmp(amount as Dec, '0') <= 0) {
      res.status(400).json({ error: 'invalid_amount' });
      return;
    }
    const reg =
      registerId !== undefined && registerId !== null
        ? getRegisterRow(db, tenantId, registerId)
        : defaultCashRegister(db, tenantId);
    const created = postJournal(db, {
      tenantId,
      date,
      description: typeof memo === 'string' && memo.trim() ? memo.trim() : `Capital contribution — ${partner.name}`,
      sourceModule: 'capital',
      createdBy: req.auth!.id,
      lines: [
        { accountId: reg.account_id, side: 'debit', amount: amount as Dec, currency: reg.currency },
        {
          accountId: partner.account_id,
          side: 'credit',
          amount: amount as Dec,
          currency: reg.currency,
          partyType: 'partner',
          partyId: partner.id,
        },
      ],
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.capital_contribution',
      entity: 'journal_entry',
      entityId: created.entryId,
      ip: clientIp(req),
      details: { partnerId: partner.id, amount },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* --------------------------- Profit distributions --------------------------- */

capitalRouter.get('/distributions', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const entries = db
    .prepare(
      `SELECT * FROM journal_entries
       WHERE tenant_id = ? AND source_module = 'distribution'
       ORDER BY entry_date DESC, entry_no DESC`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  const lineStmt = db.prepare(
    `SELECT jl.*, a.code AS account_code FROM journal_lines jl
     JOIN accounts a ON a.id = jl.account_id WHERE jl.entry_id = ?`,
  );
  res.json({
    distributions: entries.map((e) => ({
      id: Number(e.id),
      entryNo: Number(e.entry_no),
      date: e.entry_date as string,
      description: e.description as string,
      status: e.status as string,
      lines: (lineStmt.all(Number(e.id)) as unknown as Record<string, unknown>[]).map((l) => ({
        accountId: Number(l.account_id),
        accountCode: l.account_code as string,
        side: l.side as string,
        amount: l.amount as string,
        partyId: (l.party_id as number | null) ?? null,
      })),
    })),
  });
});

capitalRouter.post('/distributions', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { date, description, lines } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof description !== 'string' || !description.trim()) {
      res.status(400).json({ error: 'invalid_description' });
      return;
    }
    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({ error: 'invalid_lines' });
      return;
    }
    const re = findAccount(db, tenantId, '3300');
    if (!re) throw new AccountingError('account_not_found', 404);
    const creditLines = lines.map((raw) => {
      const l = raw as Record<string, unknown>;
      const partner = getPartner(db, tenantId, l.partnerId);
      if (!partner.account_id) throw new AccountingError('partner_account_missing');
      const amt = String(l.amount ?? '');
      if (!isValidAmount(amt) || decCmp(amt as Dec, '0') <= 0) throw new AccountingError('invalid_amount');
      return {
        accountId: partner.account_id,
        side: 'credit' as const,
        amount: amt as Dec,
        partyType: 'partner' as const,
        partyId: partner.id,
      };
    });
    const total = sumDecValues(creditLines.map((l) => l.amount));
    const created = postJournal(db, {
      tenantId,
      date,
      description: description.trim(),
      sourceModule: 'distribution',
      createdBy: req.auth!.id,
      lines: [{ accountId: re.id, side: 'debit', amount: total }, ...creditLines],
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.distribution_approved',
      entity: 'journal_entry',
      entityId: created.entryId,
      ip: clientIp(req),
      details: { total, partners: creditLines.length },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Drawings -------------------------------- */

capitalRouter.get('/drawings', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const entries = db
    .prepare(
      `SELECT * FROM journal_entries
       WHERE tenant_id = ? AND source_module = 'drawings'
       ORDER BY entry_date DESC, entry_no DESC`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  const lineStmt = db.prepare(
    `SELECT jl.*, a.code AS account_code FROM journal_lines jl
     JOIN accounts a ON a.id = jl.account_id WHERE jl.entry_id = ?`,
  );
  res.json({
    drawings: entries.map((e) => ({
      id: Number(e.id),
      entryNo: Number(e.entry_no),
      date: e.entry_date as string,
      description: e.description as string,
      status: e.status as string,
      lines: (lineStmt.all(Number(e.id)) as unknown as Record<string, unknown>[]).map((l) => ({
        accountId: Number(l.account_id),
        accountCode: l.account_code as string,
        side: l.side as string,
        amount: l.amount as string,
        currency: l.currency as string,
      })),
    })),
  });
});

capitalRouter.post('/drawings', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { amount, date, registerId, reason, notes } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof amount !== 'string' || !isValidAmount(amount) || decCmp(amount as Dec, '0') <= 0) {
      res.status(400).json({ error: 'invalid_amount' });
      return;
    }
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 200) {
      res.status(400).json({ error: 'invalid_reason' });
      return;
    }
    const reg =
      registerId !== undefined && registerId !== null
        ? getRegisterRow(db, tenantId, registerId)
        : defaultCashRegister(db, tenantId);
    const drawings = findAccount(db, tenantId, '3200');
    if (!drawings) throw new AccountingError('account_not_found', 404);
    const created = postJournal(db, {
      tenantId,
      date,
      description: typeof notes === 'string' && notes.trim() ? `${reason.trim()} — ${notes.trim()}` : reason.trim(),
      sourceModule: 'drawings',
      createdBy: req.auth!.id,
      lines: [
        { accountId: drawings.id, side: 'debit', amount: amount as Dec, currency: reg.currency },
        { accountId: reg.account_id, side: 'credit', amount: amount as Dec, currency: reg.currency },
      ],
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.drawing_recorded',
      entity: 'journal_entry',
      entityId: created.entryId,
      ip: clientIp(req),
      details: { amount, reason: reason.trim() },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
