import { getDb, withTransaction } from './db.js';

// Demo data + default credentials are for development only. Refuse to seed a
// production deployment unless an operator explicitly forces it.
if (process.env.NODE_ENV === 'production' && process.env.FORCE_DEMO_SEED !== '1') {
  console.error('Refusing to seed demo data in production. Set FORCE_DEMO_SEED=1 to override.');
  process.exit(1);
}
import { runMigrations } from './migrate.js';
import { hashPassword } from './password.js';
import { generateSecret, otpauthUrl } from './totp.js';

runMigrations();
const db = getDb();

const ownerEmail = (process.env.SEED_OWNER_EMAIL ?? 'owner@demo.local').toLowerCase();
const ownerPassword = process.env.SEED_OWNER_PASSWORD ?? 'ChangeMe123!';
const adminEmail = (process.env.SEED_ADMIN_EMAIL ?? 'admin@office4.local').toLowerCase();
const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? 'ChangeMe123!';

withTransaction((c) => {
  c.prepare(`INSERT OR IGNORE INTO tenants (name, slug) VALUES (?, ?)`).run('Demo Store', 'demo-store');
  const tenant = c.prepare('SELECT id FROM tenants WHERE slug = ?').get('demo-store') as { id: number };

  const existingOwner = c.prepare('SELECT id FROM users WHERE email = ?').get(ownerEmail);
  if (!existingOwner) {
    c.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, ?, ?, 'owner')`,
    ).run(tenant.id, ownerEmail, hashPassword(ownerPassword));
  }

  const existingAdmin = c.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail);
  if (!existingAdmin) {
    const secret = generateSecret();
    c.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role, mfa_secret, mfa_enabled)
       VALUES (NULL, ?, ?, 'platform_admin', ?, 1)`,
    ).run(adminEmail, hashPassword(adminPassword), secret);
    console.log(`Office 4 admin MFA secret (store securely, shown once): ${secret}`);
    console.log(`otpauth URL: ${otpauthUrl(secret, adminEmail)}`);
  }
});

console.log(`Seeded demo tenant + owner (${ownerEmail}) and Office 4 admin (${adminEmail}).`);
console.log('Change the seed passwords immediately after first login.');
void db;
