import { Router, type NextFunction, type Response } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import {
  AccountingError,
  ensureAccountingDefaults,
  findAccount,
  getFunctionalCurrency,
  lookupFx,
  postJournal,
} from '../accounting.js';
import { decAdd, decCmp, decMul, decSub, isValidAmount, isValidDec, type Dec } from '../decimal.js';

export const cashRouter = Router();
cashRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('cash_bank'));

cashRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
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

interface RegisterRow {
  id: number;
  account_id: number;
  kind: string;
  name: string;
  currency: string;
  bank_name: string | null;
}

function getRegister(db: ReturnType<typeof getDb>, tenantId: number, id: unknown): RegisterRow {
  const reg = db
    .prepare('SELECT * FROM registers WHERE id = ? AND tenant_id = ?')
    .get(Number(id), tenantId) as unknown as RegisterRow | undefined;
  if (!reg) throw new AccountingError('register_not_found', 404);
  return reg;
}

function registerBalance(db: ReturnType<typeof getDb>, tenantId: number, accountId: number, to: string): Dec {
  const rows = db
    .prepare(
      `SELECT jl.side, jl.amount_func FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE je.tenant_id = ? AND jl.account_id = ? AND je.entry_date <= ?
         AND je.status IN ('posted','reversed')`,
    )
    .all(tenantId, accountId, to) as unknown as { side: string; amount_func: string }[];
  let debit: Dec = '0';
  let credit: Dec = '0';
  for (const r of rows) {
    if (r.side === 'debit') debit = decAdd(debit, r.amount_func);
    else credit = decAdd(credit, r.amount_func);
  }
  return decSub(debit, credit);
}

/* -------------------------------- Registers -------------------------------- */

cashRouter.get('/registers', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const today = new Date().toISOString().slice(0, 10);
  const regs = db
    .prepare('SELECT * FROM registers WHERE tenant_id = ? ORDER BY id')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    registers: regs.map((r) => {
      const id = Number(r.id);
      const accountId = Number(r.account_id);
      const balance = registerBalance(db, tenantId, accountId, today);
      return {
        id,
        accountId,
        kind: r.kind as string,
        name: r.name as string,
        currency: r.currency as string,
        bankName: (r.bank_name as string | null) ?? null,
        balance,
        accountCode: (db.prepare('SELECT code FROM accounts WHERE id = ?').get(accountId) as { code: string } | undefined)?.code ?? null,
      };
    }),
  });
});

cashRouter.post('/registers', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { name, kind, currency, bankName } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (kind !== 'cash' && kind !== 'bank') {
      res.status(400).json({ error: 'invalid_kind' });
      return;
    }
    const cur = typeof currency === 'string' ? currency : getFunctionalCurrency(db, tenantId);
    if (!db.prepare('SELECT code FROM currencies WHERE code = ? AND active = 1').get(cur)) {
      res.status(400).json({ error: 'invalid_currency' });
      return;
    }
    if (kind === 'bank' && (typeof bankName !== 'string' || !bankName.trim())) {
      res.status(400).json({ error: 'invalid_bank_name' });
      return;
    }
    const dup = db.prepare('SELECT id FROM registers WHERE tenant_id = ? AND name = ?').get(tenantId, name.trim()) as
      | { id: number }
      | undefined;
    if (dup) {
      res.status(409).json({ error: 'name_taken' });
      return;
    }
    const created = withTransaction((c) => {
      // next free 4-digit asset code in the cash/bank band
      const used = c
        .prepare(
          `SELECT code FROM accounts WHERE tenant_id = ? AND subtype IN ('cash','bank')
           ORDER BY CAST(code AS INTEGER) DESC LIMIT 1`,
        )
        .get(tenantId) as { code: string } | undefined;
      let next = used ? Number(used.code) + 1 : 1011;
      if (!Number.isInteger(next) || next > 9999) throw new AccountingError('too_many_registers', 409);
      let code = String(next);
      while (findAccount(c, tenantId, code)) {
        next += 1;
        code = String(next);
      }
      const accInfo = c
        .prepare(
          `INSERT INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
           VALUES (?, ?, ?, 'asset', ?, 0, 1)`,
        )
        .run(tenantId, code, name.trim(), kind === 'bank' ? 'bank' : 'cash');
      const accountId = Number(accInfo.lastInsertRowid);
      const info = c
        .prepare(
          `INSERT INTO registers (tenant_id, account_id, kind, name, currency, bank_name, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(tenantId, accountId, kind, name.trim(), cur, kind === 'bank' ? bankName.trim() : null, req.auth!.id);
      const registerId = Number(info.lastInsertRowid);
      audit(c, {
        tenantId,
        userId: req.auth!.id,
        action: 'accounting.register_created',
        entity: 'register',
        entityId: registerId,
        ip: clientIp(req),
        details: { kind, currency: cur, code },
      });
      return { id: registerId, accountId, code };
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Movements -------------------------------- */

cashRouter.get('/registers/:id/movements', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const reg = getRegister(db, tenantId, req.params.id);
  const from = typeof req.query.from === 'string' && DATE_RE.test(req.query.from) ? req.query.from : '0000-01-01';
  const to = typeof req.query.to === 'string' && DATE_RE.test(req.query.to) ? req.query.to : '9999-12-31';
  const entries = db
    .prepare(
      `SELECT DISTINCT je.* FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id
       WHERE je.tenant_id = ? AND jl.account_id = ?
         AND je.entry_date >= ? AND je.entry_date <= ?
       ORDER BY je.entry_date DESC, je.entry_no DESC LIMIT 500`,
    )
    .all(tenantId, reg.account_id, from, to) as unknown as Record<string, unknown>[];
  res.json({
    register: { id: reg.id, name: reg.name, currency: reg.currency },
    movements: entries.map((e) => ({
      id: Number(e.id),
      entryNo: Number(e.entry_no),
      date: e.entry_date as string,
      description: e.description as string,
      sourceModule: e.source_module as string,
      status: e.status as string,
    })),
  });
});

cashRouter.post('/registers/:id/movements', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const source = getRegister(db, tenantId, req.params.id);
    const { kind, date, amount, currency, accountCode, accountId, targetRegisterId, partnerId, memo, targetAmount } =
      req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof amount !== 'string' || !isValidAmount(amount) || decCmp(amount as Dec, '0') <= 0) {
      res.status(400).json({ error: 'invalid_amount' });
      return;
    }
    const cur = currency === undefined || currency === null ? source.currency : currency;
    if (cur !== source.currency) {
      res.status(400).json({ error: 'currency_mismatch' });
      return;
    }

    let lines;
    let sourceModule = 'journal';
    if (kind === 'receipt') {
      // Dr cash/bank register; Cr AR when a customer is tagged, else other income
      const ar = findAccount(db, tenantId, '1100');
      const other = findAccount(db, tenantId, '4900');
      if (!ar || !other) throw new AccountingError('account_not_found', 404);
      const hasPartner = partnerId !== undefined && partnerId !== null;
      if (hasPartner) {
        const p = db.prepare('SELECT id FROM partners WHERE id = ? AND tenant_id = ?').get(Number(partnerId), tenantId);
        if (!p) {
          res.status(400).json({ error: 'invalid_partner' });
          return;
        }
      }
      lines = [
        { accountId: source.account_id, side: 'debit' as const, amount: amount as Dec, currency: cur },
        {
          accountId: hasPartner ? ar.id : other.id,
          side: 'credit' as const,
          amount: amount as Dec,
          currency: cur,
          ...(hasPartner ? { partyType: 'customer' as const, partyId: Number(partnerId) } : {}),
        },
      ];
      sourceModule = 'receipt';
    } else if (kind === 'payment') {
      const targetId = accountId ?? (typeof accountCode === 'string' ? findAccount(db, tenantId, accountCode)?.id : undefined);
      if (typeof targetId !== 'number') {
        res.status(400).json({ error: 'invalid_account' });
        return;
      }
      const acc = db
        .prepare('SELECT id, active FROM accounts WHERE id = ? AND tenant_id = ?')
        .get(targetId, tenantId) as { id: number; active: number } | undefined;
      if (!acc || acc.active !== 1) {
        res.status(400).json({ error: 'invalid_account' });
        return;
      }
      if (partnerId !== undefined && partnerId !== null) {
        const p = db.prepare('SELECT id FROM partners WHERE id = ? AND tenant_id = ?').get(Number(partnerId), tenantId);
        if (!p) {
          res.status(400).json({ error: 'invalid_partner' });
          return;
        }
      }
      lines = [
        {
          accountId: targetId,
          side: 'debit' as const,
          amount: amount as Dec,
          currency: cur,
          ...(partnerId !== undefined && partnerId !== null
            ? { partyType: 'supplier' as const, partyId: Number(partnerId) }
            : {}),
        },
        { accountId: source.account_id, side: 'credit' as const, amount: amount as Dec, currency: cur },
      ];
      sourceModule = 'payment';
    } else if (kind === 'transfer' || kind === 'deposit' || kind === 'withdrawal') {
      const target = getRegister(db, tenantId, targetRegisterId);
      if (target.currency !== source.currency) {
        res.status(400).json({ error: 'currency_mismatch' });
        return;
      }
      lines = [
        { accountId: target.account_id, side: 'debit' as const, amount: amount as Dec, currency: cur },
        { accountId: source.account_id, side: 'credit' as const, amount: amount as Dec, currency: cur },
      ];
      sourceModule = 'transfer';
    } else if (kind === 'exchange') {
      const target = getRegister(db, tenantId, targetRegisterId);
      if (target.currency === source.currency) {
        res.status(400).json({ error: 'same_currency' });
        return;
      }
      if (typeof targetAmount !== 'string' || !isValidAmount(targetAmount) || decCmp(targetAmount as Dec, '0') <= 0) {
        res.status(400).json({ error: 'invalid_target_amount' });
        return;
      }
      const functional = getFunctionalCurrency(db, tenantId);
      const rateSrc = lookupFx(db, tenantId, source.currency, date);
      const amountFuncSource = rateSrc === null ? (amount as Dec) : decMul(amount as Dec, rateSrc);
      if (target.currency === functional && decCmp(targetAmount as Dec, amountFuncSource) !== 0) {
        res.status(400).json({ error: 'exchange_rate_mismatch' });
        return;
      }
      if (target.currency !== functional) {
        lookupFx(db, tenantId, target.currency, date); // throws fx_rate_required when missing
      }
      lines = [
        { accountId: source.account_id, side: 'credit' as const, amount: amount as Dec, currency: source.currency },
        {
          accountId: target.account_id,
          side: 'debit' as const,
          amount: targetAmount as Dec,
          currency: target.currency,
          ...(target.currency !== functional ? { amountFunc: amountFuncSource } : {}),
        },
      ];
      sourceModule = 'exchange';
    } else {
      res.status(400).json({ error: 'invalid_kind' });
      return;
    }

    const created = postJournal(db, {
      tenantId,
      date,
      description: typeof memo === 'string' && memo.trim() ? memo.trim() : `${kind} — ${source.name}`,
      sourceModule,
      createdBy: req.auth!.id,
      lines: lines as never,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: `accounting.${kind}`,
      entity: 'journal_entry',
      entityId: created.entryId,
      ip: clientIp(req),
      details: { amount, currency: cur, registerId: source.id },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ Daily closings ------------------------------ */

cashRouter.get('/closings', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const registerId = Number(req.query.registerId);
  if (!Number.isInteger(registerId)) {
    res.status(400).json({ error: 'invalid_register' });
    return;
  }
  getRegister(db, tenantId, registerId);
  const rows = db
    .prepare(
      'SELECT * FROM cash_closings WHERE tenant_id = ? AND register_id = ? ORDER BY date DESC LIMIT 366',
    )
    .all(tenantId, registerId) as unknown as Record<string, unknown>[];
  res.json({
    closings: rows.map((r) => ({
      id: Number(r.id),
      registerId: Number(r.register_id),
      date: r.date as string,
      openingBalance: r.opening_balance as string,
      computedBalance: r.computed_balance as string,
      countedBalance: (r.counted_balance as string | null) ?? null,
      variance: (r.variance as string | null) ?? null,
      status: r.status as string,
      lockedAt: (r.locked_at as string | null) ?? null,
    })),
  });
});

cashRouter.post('/closings', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { registerId, date, counted } = req.body ?? {};
    const reg = getRegister(db, tenantId, registerId);
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    // counted is a BALANCE: zero is a legitimate count (empty cash box), negatives are not
    if (
      counted !== undefined &&
      counted !== null &&
      (typeof counted !== 'string' || !isValidDec(counted) || decCmp(counted as Dec, '0') < 0)
    ) {
      res.status(400).json({ error: 'invalid_counted' });
      return;
    }
    const prevDay = new Date(Date.parse(date + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
    const opening = registerBalance(db, tenantId, reg.account_id, prevDay);
    const computed = registerBalance(db, tenantId, reg.account_id, date);
    const existing = db
      .prepare('SELECT * FROM cash_closings WHERE register_id = ? AND date = ?')
      .get(reg.id, date) as Record<string, unknown> | undefined;
    if (existing && existing.status === 'locked') {
      res.status(409).json({ error: 'closing_locked' });
      return;
    }
    const variance =
      counted !== undefined && counted !== null ? decSub(counted as Dec, computed) : null;
    let id: number;
    if (existing) {
      db.prepare(
        `UPDATE cash_closings SET opening_balance = ?, computed_balance = ?, counted_balance = ?, variance = ?
         WHERE id = ?`,
      ).run(opening, computed, counted ?? null, variance, Number(existing.id));
      id = Number(existing.id);
    } else {
      const info = db
        .prepare(
          `INSERT INTO cash_closings (tenant_id, register_id, date, opening_balance, computed_balance, counted_balance, variance, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(tenantId, reg.id, date, opening, computed, counted ?? null, variance, req.auth!.id);
      id = Number(info.lastInsertRowid);
    }
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.cash_closing',
      entity: 'cash_closing',
      entityId: id,
      ip: clientIp(req),
      details: { registerId: reg.id, date, variance },
    });
    res.status(existing ? 200 : 201).json({ id, opening, computed, variance });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

cashRouter.post('/closings/:id/lock', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const row = db
      .prepare('SELECT * FROM cash_closings WHERE id = ? AND tenant_id = ?')
      .get(Number(req.params.id), tenantId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (row.status === 'locked') {
      res.status(409).json({ error: 'closing_locked' });
      return;
    }
    db.prepare(`UPDATE cash_closings SET status = 'locked', locked_by = ?, locked_at = ? WHERE id = ?`).run(
      req.auth!.id,
      new Date().toISOString(),
      Number(row.id),
    );
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.cash_closing_locked',
      entity: 'cash_closing',
      entityId: Number(row.id),
      ip: clientIp(req),
      details: { date: row.date },
    });
    res.json({ id: Number(row.id), status: 'locked' });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ Reconciliation ------------------------------ */

cashRouter.get('/reconciliation', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const registerId = Number(req.query.registerId);
  if (!Number.isInteger(registerId)) {
    res.status(400).json({ error: 'invalid_register' });
    return;
  }
  getRegister(db, tenantId, registerId);
  const recons = db
    .prepare('SELECT * FROM bank_reconciliations WHERE tenant_id = ? AND register_id = ? ORDER BY date DESC LIMIT 120')
    .all(tenantId, registerId) as unknown as Record<string, unknown>[];
  const itemStmt = db.prepare('SELECT * FROM reconciliation_items WHERE reconciliation_id = ?');
  res.json({
    reconciliations: recons.map((r) => ({
      id: Number(r.id),
      date: r.date as string,
      statementBalance: r.statement_balance as string,
      ledgerBalance: r.ledger_balance as string,
      status: r.status as string,
      items: (itemStmt.all(Number(r.id)) as unknown as Record<string, unknown>[]).map((i) => ({
        type: i.type as string,
        description: (i.description as string | null) ?? null,
        amount: i.amount as string,
        journalLineId: (i.journal_line_id as number | null) ?? null,
      })),
    })),
  });
});

cashRouter.post('/reconciliation', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { registerId, date, statementBalance, items } = req.body ?? {};
    const reg = getRegister(db, tenantId, registerId);
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    // statement balance is a BALANCE: zero is valid (empty account), negatives are not
    if (
      typeof statementBalance !== 'string' ||
      !isValidDec(statementBalance) ||
      decCmp(statementBalance as Dec, '0') < 0
    ) {
      res.status(400).json({ error: 'invalid_statement_balance' });
      return;
    }
    if (!Array.isArray(items)) {
      res.status(400).json({ error: 'invalid_items' });
      return;
    }
    const ledger = registerBalance(db, tenantId, reg.account_id, date);
    let outstandingDeposits: Dec = '0';
    let outstandingWithdrawals: Dec = '0';
    const parsed: { type: string; description: string | null; amount: Dec }[] = [];
    for (const raw of items) {
      const item = raw as Record<string, unknown>;
      const type = item.type;
      if (type !== 'matched' && type !== 'outstanding_deposit' && type !== 'outstanding_withdrawal') {
        res.status(400).json({ error: 'invalid_item_type' });
        return;
      }
      const amt = String(item.amount ?? '');
      if (!isValidAmount(amt) || decCmp(amt as Dec, '0') <= 0) {
        res.status(400).json({ error: 'invalid_item_amount' });
        return;
      }
      if (type === 'outstanding_deposit') outstandingDeposits = decAdd(outstandingDeposits, amt as Dec);
      if (type === 'outstanding_withdrawal') outstandingWithdrawals = decAdd(outstandingWithdrawals, amt as Dec);
      parsed.push({ type, description: typeof item.description === 'string' ? item.description : null, amount: amt as Dec });
    }
    const adjusted = decSub(decAdd(ledger, outstandingDeposits), outstandingWithdrawals);
    if (decCmp(adjusted, statementBalance as Dec) !== 0) {
      res.status(400).json({ error: 'recon_out_of_balance', adjusted, statement: statementBalance });
      return;
    }
    const created = withTransaction((c) => {
      const info = c
        .prepare(
          `INSERT INTO bank_reconciliations (tenant_id, register_id, date, statement_balance, ledger_balance, status, created_by)
           VALUES (?, ?, ?, ?, ?, 'reconciled', ?)`,
        )
        .run(tenantId, reg.id, date, statementBalance, ledger, req.auth!.id);
      const reconId = Number(info.lastInsertRowid);
      const ins = c.prepare(
        `INSERT INTO reconciliation_items (reconciliation_id, journal_line_id, type, description, amount)
         VALUES (?, NULL, ?, ?, ?)`,
      );
      for (const p of parsed) ins.run(reconId, p.type, p.description, p.amount);
      audit(c, {
        tenantId,
        userId: req.auth!.id,
        action: 'accounting.reconciliation',
        entity: 'reconciliation',
        entityId: reconId,
        ip: clientIp(req),
        details: { registerId: reg.id, date, statementBalance },
      });
      return reconId;
    });
    res.status(201).json({ id: created, adjusted });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
