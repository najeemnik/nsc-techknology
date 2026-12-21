import express from 'express';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { authRouter } from './routes/auth.js';
import { office4Router } from './routes/office4.js';
import { office4DashboardRouter } from './routes/office4-dashboard.js';
import { office4BusinessesRouter } from './routes/office4-businesses.js';
import { office4ModulesRouter } from './routes/office4-modules.js';
import { office4SettingsRouter } from './routes/office4-settings.js';
import { settingsPublicRouter } from './routes/settings-public.js';
import { ownerRouter } from './routes/owner.js';
import { accountingRouter } from './routes/accounting.js';
import { cashRouter } from './routes/cash.js';
import { capitalRouter } from './routes/capital.js';
import { expensesRouter } from './routes/expenses.js';
import { inventoryRouter } from './routes/inventory.js';
import { suppliersRouter } from './routes/suppliers.js';
import { purchasesRouter } from './routes/purchases.js';
import { customersRouter } from './routes/customers.js';
import { salesRouter } from './routes/sales.js';
import { returnsRouter } from './routes/returns.js';
import { tradingRouter } from './routes/trading.js';
import { employeesRouter } from './routes/employees.js';
import { warrantyRouter } from './routes/warranty.js';
import { repairsRouter } from './routes/repairs.js';
import { pcbuilderRouter } from './routes/pcbuilder.js';
import { dashboardRouter } from './routes/dashboard.js';
import { reportsRouter } from './routes/reports.js';
import { invoicesRouter } from './routes/invoices.js';
import { notificationsRouter } from './routes/notifications.js';
import { automationRouter } from './routes/automation.js';
import { syncRouter } from './routes/sync.js';
import { aboutRouter } from './routes/about.js';
import { biRouter } from './routes/bi.js';
import { securityHeaders } from './middleware.js';
import { AccountingError } from './accounting.js';
import { SettingsError } from './settings.js';
import type { NextFunction, Request, Response } from 'express';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'nik-smart-count', version: '0.1.0' });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/settings', settingsPublicRouter);
  app.use('/api/office4', office4Router);
  app.use('/api/office4', office4DashboardRouter);
  app.use('/api/office4', office4BusinessesRouter);
  app.use('/api/office4', office4ModulesRouter);
  app.use('/api/office4', office4SettingsRouter);
  app.use('/api/owner', ownerRouter);
  app.use('/api/accounting', accountingRouter);
  app.use('/api/accounting', cashRouter);
  app.use('/api/accounting', capitalRouter);
  app.use('/api/accounting', expensesRouter);
  app.use('/api/inventory', inventoryRouter);
  app.use('/api/suppliers', suppliersRouter);
  app.use('/api/purchases', purchasesRouter);
  app.use('/api/customers', customersRouter);
  app.use('/api/sales', salesRouter);
  app.use('/api/returns', returnsRouter);
  app.use('/api/trading', tradingRouter);
  app.use('/api/employees', employeesRouter);
  app.use('/api/warranties', warrantyRouter);
  app.use('/api/repairs', repairsRouter);
  app.use('/api/pc-builds', pcbuilderRouter);
  app.use('/api/dashboard', dashboardRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api/invoices', invoicesRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/automation', automationRouter);
  app.use('/api/sync', syncRouter);
  app.use('/api/about', aboutRouter);
  app.use('/api/bi', biRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // JSON error handler: thrown domain errors keep their status + code, and
  // unexpected failures become a clean 500 instead of an HTML stack page.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AccountingError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof SettingsError) {
      res.status(400).json({ error: 'validation_failed', fields: err.fields });
      return;
    }
    const e = err as { status?: unknown; message?: unknown };
    const status = typeof e?.status === 'number' && e.status >= 400 && e.status < 500 ? e.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'internal_error' : String(e?.message ?? 'bad_request') });
  });

  // Serve the built SPA in production; API-only in development (Vite dev server proxies /api).
  const clientDist = join(process.cwd(), 'dist-client');
  if (existsSync(clientDist)) {
    app.use(express.static(clientDist));
    // SPA fallback for app routes only — missing assets must return 404, not HTML.
    app.get(/^(?!\/api\/|\/assets\/).*/, (_req, res) => {
      res.sendFile(join(clientDist, 'index.html'));
    });
  }

  return app;
}
