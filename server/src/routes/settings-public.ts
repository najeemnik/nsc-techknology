import { Router } from 'express';
import { getDb } from '../db.js';
import { getDesign } from '../settings.js';

export const settingsPublicRouter = Router();

/** Public branding/design of the login page — no session required, no secrets. */
settingsPublicRouter.get('/public', (_req, res) => {
  res.json({ design: getDesign(getDb()) });
});
