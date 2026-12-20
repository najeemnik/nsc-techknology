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
import { securityHeaders } from './middleware.js';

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

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' });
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
