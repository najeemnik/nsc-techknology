import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { AccountingError } from '../accounting.js';
import { getSetting, setSetting } from '../settings.js';

export const aboutRouter = Router();
aboutRouter.use(requireAuth);

const HERE = path.dirname(fileURLToPath(import.meta.url));

function readPackageVersion(): string {
  try {
    // server/src/routes → repo root
    const pkgPath = path.resolve(HERE, '../../../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * "About the Developer" — final navigation item. Facts come only from the
 * shipped package metadata and the fixed developer block; LinkedIn stays
 * empty until a profile URL is configured (nothing is invented).
 */
aboutRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = req.auth!.tenantId;
  const linkedinUrl = getSetting<string>(db, 'tenant', tenantId, 'about.linkedinUrl') ?? '';
  res.json({
    app: {
      name: 'Nik SmartCount',
      version: readPackageVersion(),
      mission: 'A complete, transparent and intelligent accounting, sales and store-management system.',
    },
    copyright: `© ${new Date().getFullYear()} Nik SmartCount. All rights reserved.`,
    developer: {
      name: 'Ahmad Najeem Nik',
      nameFa: 'احمد نجیم نیک',
      roles: [
        'Business Software Developer',
        'Integrated Financial Systems Developer',
        'Business Management Automation Specialist',
      ],
      descriptionFa: 'توسعه‌دهنده نرم‌افزارهای تجاری، برنامه‌های مالی یکپارچه و هوشمندسازی اداره تجارت.',
      logoUrl: '/logo-creator.png',
      linkedinUrl,
    },
    readOnly: true,
  });
});

const LINKEDIN_RE = /^https:\/\/(www\.)?linkedin\.com\/.+/i;

aboutRouter.put('/linkedin', requireRole('owner', 'manager'), (req: AuthedRequest, res) => {
  const raw = (req.body as { linkedinUrl?: unknown } | undefined)?.linkedinUrl;
  if (typeof raw !== 'string') throw new AccountingError('invalid_linkedin_url', 400);
  const url = raw.trim();
  if (url !== '' && !LINKEDIN_RE.test(url)) throw new AccountingError('invalid_linkedin_url', 400);
  if (url.length > 300) throw new AccountingError('invalid_linkedin_url', 400);
  withTransaction((c) => {
    setSetting(c, 'tenant', req.auth!.tenantId, 'about.linkedinUrl', url, req.auth!.id);
    audit(c, {
      tenantId: req.auth!.tenantId,
      userId: req.auth!.id,
      action: 'about.linkedin_updated',
      entity: 'settings',
      details: { configured: url !== '' },
    });
  });
  res.json({ linkedinUrl: url });
});
