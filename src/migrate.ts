// Runtime schema bootstrap.
//
// A freshly deployed Worker (especially one deployed straight from GitHub by
// Cloudflare Workers Builds) starts with an empty D1 database. Instead of
// failing the first request with "no such table", we create the schema on
// demand. Every CREATE statement is idempotent, so this is a no-op once the
// tables exist — the cost is a single cheap query per isolate.
//
// It also repairs *partially* migrated databases: a deployment from an older
// version may have `settings` but no `push_state`, so the probe checks for every
// table the schema declares, not just the first one.
//
// ALTER TABLE statements (SCHEMA_UPGRADES) cannot be re-run blindly, so their
// progress is recorded in `settings.schema_upgrades`.
//
// `wrangler d1 migrations apply` still works and stays the canonical path for
// versioned changes; this only guarantees that "deploy and open the URL" works.

import { SCHEMA_STATEMENTS, SCHEMA_UPGRADES } from './schema';
import { chunk, first, run } from './db';

// D1 allows a bounded number of statements per batch; the schema is small, but
// chunking keeps a future large migration from blowing the limit.
const STATEMENTS_PER_BATCH = 25;

const KEY_UPGRADES_APPLIED = 'schema_upgrades';

// Every table the migrations create, derived from the generated schema so this
// list cannot drift out of sync when a migration is added.
export const REQUIRED_TABLES: readonly string[] = [
  ...new Set(
    SCHEMA_STATEMENTS.map(
      (sql) => /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_]+)/i.exec(sql)?.[1]
    ).filter((name): name is string => typeof name === 'string' && name.length > 0)
  ),
];

// Per-isolate memo. A fresh isolate re-checks once, which is what we want after
// a deploy that adds a migration.
let schemaVerified = false;

// Test hook: forget the memoised state.
export function resetSchemaState(): void {
  schemaVerified = false;
}

// True only when *all* declared tables exist (catches old/partial schemas).
export async function schemaIsPresent(db: D1Database): Promise<boolean> {
  if (!REQUIRED_TABLES.length) return false;
  try {
    const placeholders = REQUIRED_TABLES.map(() => '?').join(',');
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`
      )
      .bind(...REQUIRED_TABLES)
      .first<{ n: number }>();
    const found = Number((row as { n?: number } | null)?.n ?? 0);
    return found >= REQUIRED_TABLES.length;
  } catch {
    return false;
  }
}

async function appliedUpgrades(db: D1Database): Promise<number> {
  try {
    const row = await first<{ value: string }>(
      db,
      'SELECT value FROM settings WHERE key = ?',
      [KEY_UPGRADES_APPLIED]
    );
    const n = parseInt(row?.value ?? '0', 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

// Apply the ALTER TABLE steps that have not run yet. A duplicate-column error
// means the column is already there (e.g. applied by `wrangler d1 migrations`
// or by a racing isolate), which is not a failure.
export async function applyUpgrades(db: D1Database): Promise<number> {
  if (!SCHEMA_UPGRADES.length) return 0;

  let done = await appliedUpgrades(db);
  if (done >= SCHEMA_UPGRADES.length) return 0;

  let applied = 0;
  for (let i = done; i < SCHEMA_UPGRADES.length; i++) {
    const sql = SCHEMA_UPGRADES[i];
    try {
      await run(db, sql, []);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/duplicate column name|already exists/i.test(msg)) throw e;
    }
    applied++;
    done = i + 1;
    await run(
      db,
      `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)`,
      [KEY_UPGRADES_APPLIED, String(done)]
    );
  }
  return applied;
}

// Ensure the tables exist. Returns 'created' when this call built the schema,
// which the caller can log once.
export async function ensureSchema(db: D1Database): Promise<'ok' | 'created'> {
  if (schemaVerified) return 'ok';

  if (await schemaIsPresent(db)) {
    // Tables are there; column-level upgrades may still be pending (e.g. the
    // provider column added for Gmail support).
    const applied = await applyUpgrades(db);
    if (applied > 0) console.log(`D1 schema upgraded (${applied} step(s))`);
    schemaVerified = true;
    return applied > 0 ? 'created' : 'ok';
  }

  for (const part of chunk([...SCHEMA_STATEMENTS], STATEMENTS_PER_BATCH)) {
    await db.batch(part.map((sql) => db.prepare(sql)));
  }
  await applyUpgrades(db);

  schemaVerified = true;
  console.log('D1 schema created (auto-migration on first request)');
  return 'created';
}
