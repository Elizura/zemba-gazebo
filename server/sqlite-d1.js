// The small part of Cloudflare D1's API the app uses, on top of node:sqlite.
// Lets the same app code run on a plain server with a local SQLite file.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export function openDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  return db;
}

/** D1-style wrapper: prepare(sql).bind(...).first() / .all() / .run() */
export function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const stmt = () => db.prepare(sql);
      const api = {
        bind: (...a) => ((args = a.map((v) => (v === undefined ? null : v))), api),
        first: async () => stmt().get(...args) ?? null,
        all: async () => ({ results: stmt().all(...args), success: true }),
        run: async () => {
          const r = stmt().run(...args);
          return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        },
      };
      return api;
    },
  };
}

/**
 * Apply migrations/*.sql in name order, each once, each in a transaction.
 * Uses the same bookkeeping table name as wrangler (d1_migrations).
 */
export function migrate(db, dir, log = console.log) {
  db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  const done = new Set(db.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name));
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const applied = [];
  for (const f of files) {
    if (done.has(f)) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(f);
      db.exec('COMMIT');
      applied.push(f);
      log(`migration applied: ${f}`);
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${f} failed: ${e.message}`);
    }
  }
  return applied;
}

/** Consistent copy of the live database to <dir>/zemba-YYYY-MM-DD.sqlite; keeps the newest `keep`. */
export function backup(db, dir, keep = 30, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `zemba-${now.toISOString().slice(0, 10)}.sqlite`);
  if (!existsSync(file)) {
    db.prepare('VACUUM INTO ?').run(file);
    console.log('backup written', file);
  }
  const old = readdirSync(dir).filter((f) => /^zemba-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f)).sort().reverse().slice(keep);
  for (const f of old) unlinkSync(join(dir, f));
  return file;
}
