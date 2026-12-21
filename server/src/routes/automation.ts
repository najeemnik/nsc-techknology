import { Router } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { getAutomation, setAutomation, businessTimeZone, sanitizeAutomation } from '../automation.js';
import { runDueJobs, schedulerState, jobNames } from '../scheduler.js';
import { AccountingError } from '../accounting.js';

export const automationRouter = Router();

function tenantIdOf(req: AuthedRequest): number {
  const t = req.auth?.tenantId;
  if (t == null) throw new AccountingError('tenant_required', 403);
  return t;
}

automationRouter.use(requireAuth);

/** Effective automation configuration (owner/manager only). */
automationRouter.get('/config', requireRole('owner', 'manager'), requireModule('notifications'), (req: AuthedRequest, res) => {
  res.json({ config: getAutomation(getDb(), tenantIdOf(req)), timeZone: businessTimeZone(getDb()) });
});

automationRouter.put('/config', requireRole('owner', 'manager'), requireModule('notifications'), (req: AuthedRequest, res) => {
  const db = getDb();
  const next = setAutomation(db, tenantIdOf(req), req.body, req.auth!.id);
  withTransaction((c) => {
    audit(c, {
      tenantId: tenantIdOf(req),
      userId: req.auth!.id,
      action: 'automation.config_updated',
      entity: 'automation',
      details: { enabled: next.enabled },
    });
  });
  res.json({ config: next });
});

/** Re-validate stored config (used by tests to assert sanitization rules). */
automationRouter.post('/validate', requireRole('owner', 'manager'), requireModule('notifications'), (req: AuthedRequest, res) => {
  const cfg = sanitizeAutomation(req.body, getAutomation(getDb(), tenantIdOf(req)));
  res.json({ config: cfg });
});

/**
 * Manual scheduler run (owner). `at` time-travels the scheduler for tests;
 * `job` restricts to one job. Due jobs also run from the server ticker.
 */
automationRouter.post('/run', requireRole('owner'), requireModule('notifications'), async (req: AuthedRequest, res) => {
  const body = (req.body ?? {}) as { job?: unknown; at?: unknown };
  let job: string | undefined;
  if (body.job !== undefined && body.job !== null && body.job !== '') {
    job = String(body.job);
    if (!jobNames().includes(job)) throw new AccountingError('unknown_job', 400);
  }
  let at = new Date();
  if (body.at !== undefined && body.at !== null && body.at !== '') {
    const t = Date.parse(String(body.at));
    if (Number.isNaN(t)) throw new AccountingError('invalid_at', 400);
    at = new Date(t);
  }
  const results = await runDueJobs(getDb(), at, { force: true, ...(job ? { job } : {}) });
  res.json({ results, at: at.toISOString() });
});

automationRouter.get('/state', requireRole('owner', 'manager'), requireModule('notifications'), (req: AuthedRequest, res) => {
  res.json({ state: schedulerState(getDb()), jobs: jobNames() });
});
