import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError } from '../accounting.js';
import { dashboardSeries, ownerDashboard, type Granularity } from '../dashboard.js';

/** Business Owner Dashboard — owner/manager only (financial totals). */
export const dashboardRouter = Router();
dashboardRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('reports'));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(res: import('express').Response, e: unknown): boolean {
  if (e instanceof AccountingError) {
    res.status(e.status).json({ error: e.message });
    return true;
  }
  return false;
}

dashboardRouter.get('/', (req: AuthedRequest, res) => {
  try {
    const tenantId = req.auth!.tenantId;
    if (tenantId === null) throw new AccountingError('forbidden', 403);
    res.json(ownerDashboard(getDb(), tenantId));
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/** Chart series with daily/weekly/monthly/yearly buckets over a custom range. */
dashboardRouter.get('/series', (req: AuthedRequest, res) => {
  try {
    const tenantId = req.auth!.tenantId;
    if (tenantId === null) throw new AccountingError('forbidden', 403);
    const granularity: Granularity =
      req.query.granularity === 'weekly' || req.query.granularity === 'monthly' || req.query.granularity === 'yearly'
        ? req.query.granularity
        : 'daily';
    const to = typeof req.query.to === 'string' && DATE_RE.test(req.query.to)
      ? req.query.to
      : new Date().toISOString().slice(0, 10);
    const defaultFrom =
      granularity === 'yearly'
        ? `${new Date().getUTCFullYear()}-01-01`
        : granularity === 'monthly'
          ? `${to.slice(0, 7)}-01`
          : granularity === 'weekly'
            ? (() => {
                const d = new Date(`${to}T00:00:00Z`);
                const day = d.getUTCDay() || 7;
                d.setUTCDate(d.getUTCDate() - (day - 1));
                return d.toISOString().slice(0, 10);
              })()
            : (() => {
                const d = new Date(`${to}T00:00:00Z`);
                d.setUTCDate(d.getUTCDate() - 29);
                return d.toISOString().slice(0, 10);
              })();
    const from = typeof req.query.from === 'string' && DATE_RE.test(req.query.from)
      ? req.query.from
      : defaultFrom;
    res.json(dashboardSeries(getDb(), tenantId, { from, to, granularity }));
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
