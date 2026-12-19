import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb, withTransaction } from './db.js';

export function runMigrations(migrationsDir = join(process.cwd(), 'db/migrations')): string[] {
  const conn = getDb();
  conn.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name TEXT PRIMARY KEY,
       applied_at TEXT NOT NULL DEFAULT (datetime('now'))
     )`,
  );
  const applied = new Set(
    (conn.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name),
  );
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const newlyApplied: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    withTransaction((c) => {
      c.exec(sql);
      c.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(file);
    });
    newlyApplied.push(file);
  }
  return newlyApplied;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const applied = runMigrations();
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'No pending migrations.');
}
