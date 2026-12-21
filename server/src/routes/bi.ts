import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { getAutomation } from '../automation.js';
import {
  biAssistant,
  biCashflow,
  biDeadStock,
  biExpenseAnomalies,
  biProfitability,
  biPurchasing,
  biRisk,
  biSupplierPrices,
  biTrends,
  biTurnover,
} from '../bi.js';
import { AccountingError } from '../accounting.js';

export const biRouter = Router();

function tenantIdOf(req: AuthedRequest): number {
  const t = req.auth?.tenantId;
  if (t == null) throw new AccountingError('tenant_required', 403);
  return t;
}

biRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('reports'));

biRouter.get('/profitability', (req: AuthedRequest, res) => res.json(biProfitability(getDb(), tenantIdOf(req))));
biRouter.get('/turnover', (req: AuthedRequest, res) => res.json(biTurnover(getDb(), tenantIdOf(req))));
biRouter.get('/dead-stock', (req: AuthedRequest, res) => res.json(biDeadStock(getDb(), tenantIdOf(req))));
biRouter.get('/purchasing', (req: AuthedRequest, res) => res.json(biPurchasing(getDb(), tenantIdOf(req))));
biRouter.get('/supplier-prices', (req: AuthedRequest, res) => res.json(biSupplierPrices(getDb(), tenantIdOf(req))));
biRouter.get('/trends', (req: AuthedRequest, res) => res.json(biTrends(getDb(), tenantIdOf(req))));
biRouter.get('/cashflow', (req: AuthedRequest, res) => res.json(biCashflow(getDb(), tenantIdOf(req))));
biRouter.get('/risk', (req: AuthedRequest, res) => res.json(biRisk(getDb(), tenantIdOf(req))));
biRouter.get('/expense-anomalies', (req: AuthedRequest, res) => {
  const cfg = getAutomation(getDb(), tenantIdOf(req));
  res.json(biExpenseAnomalies(getDb(), tenantIdOf(req), cfg.alerts.unusualExpenseMultiplier));
});

/**
 * Read-only Business Assistant (GET only — it can never mutate anything).
 * Rule-based over recorded data; no AI keys and no invented records.
 */
biRouter.get('/assistant', (req: AuthedRequest, res) => {
  const question = String(req.query.q ?? '').trim();
  if (!question) throw new AccountingError('missing_question', 400);
  if (question.length > 500) throw new AccountingError('question_too_long', 400);
  res.json(biAssistant(getDb(), tenantIdOf(req), question));
});
