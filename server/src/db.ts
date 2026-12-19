import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import './env.js';

export type Db = DatabaseSync;

let db: Db | null = null;

export function getDb(): Db {
  if (db) return db;
  const path = process.env.DATABASE_PATH ?? './data/nsc.db';
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Run fn inside a single ACID transaction; rolls back on any error. */
let txDepth = 0;

export function withTransaction<T>(fn: (db: Db) => T): T {
  const conn = getDb();
  if (txDepth > 0) {
    // nested call joins the outer transaction (single COMMIT/ROLLBACK at top)
    return fn(conn);
  }
  txDepth++;
  conn.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(conn);
    conn.exec('COMMIT');
    return result;
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  } finally {
    txDepth--;
  }
}
