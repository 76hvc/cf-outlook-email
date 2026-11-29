import { describe, it, expect, beforeEach } from 'vitest';
import { ensureSchema, schemaIsPresent, resetSchemaState, REQUIRED_TABLES, applyUpgrades } from '../src/migrate';
import { SCHEMA_STATEMENTS, SCHEMA_UPGRADES, SCHEMA_SOURCE_FILES } from '../src/schema';

// Minimal D1 stand-in. The probe does prepare(...).bind(...).first() and reads
// { n }: returning REQUIRED_TABLES.length means "schema complete". Settings are
// kept in a map so the upgrade bookkeeping can be exercised.
function createDB(
  presentTables: string[],
  opts: { batchThrows?: string; upgradesApplied?: number; upgradeThrows?: string } = {}
) {
  const batches: string[][] = [];
  const state = {
    tables: [...presentTables],
    settings: new Map<string, string>(),
    alters: [] as string[],
  };
  if (opts.upgradesApplied !== undefined) {
    state.settings.set('schema_upgrades', String(opts.upgradesApplied));
  }

  const makeStmt = (sql: string) => {
    const stmt = {
      sql,
      params: [] as unknown[],
      bind(...p: unknown[]) {
        stmt.params = p;
        return stmt;
      },
      async first() {
        if (/sqlite_master/i.test(sql)) return { n: state.tables.length };
        if (/FROM settings WHERE key = \?/i.test(sql)) {
          const key = String(stmt.params[0]);
          return state.settings.has(key) ? { value: state.settings.get(key) } : null;
        }
        return null;
      },
      async all() {
        return { results: [], meta: {} };
      },
      async run() {
        if (/^ALTER TABLE/i.test(sql)) {
          if (opts.upgradeThrows) throw new Error(opts.upgradeThrows);
          state.alters.push(sql);
        }
        if (/INSERT OR REPLACE INTO settings/i.test(sql)) {
          state.settings.set(String(stmt.params[0]), String(stmt.params[1]));
        }
        return { results: [], meta: {} };
      },
    };
    return stmt;
  };

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async (stmts: { sql: string }[]) => {
      if (opts.batchThrows) throw new Error(opts.batchThrows);
      batches.push(stmts.map((s) => s.sql));
      state.tables = [...REQUIRED_TABLES];
      return stmts.map(() => ({ results: [], meta: {} }));
    },
  };

  return { db, batches, state };
}

beforeEach(() => resetSchemaState());

describe('generated schema', () => {
  it('comes from the migration files', () => {
    expect(SCHEMA_SOURCE_FILES).toEqual([
      '0001_init.sql',
      '0002_tags.sql',
      '0003_push_state.sql',
      '0004_provider.sql',
    ]);
    expect(SCHEMA_STATEMENTS.length).toBeGreaterThanOrEqual(9);
  });

  // The whole auto-migration design rests on being able to re-run this safely.
  it('keeps CREATE statements idempotent', () => {
    for (const sql of SCHEMA_STATEMENTS) {
      expect(sql).toMatch(/^(CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|INSERT OR IGNORE)/);
    }
  });

  it('separates ALTER TABLE statements into upgrades', () => {
    expect(SCHEMA_UPGRADES).toEqual([
      "ALTER TABLE accounts ADD COLUMN provider TEXT NOT NULL DEFAULT 'microsoft'",
    ]);
    // An ALTER must never leak into the blindly re-run batch
    for (const sql of SCHEMA_STATEMENTS) expect(sql).not.toMatch(/^ALTER TABLE/i);
  });

  it('declares every expected table', () => {
    expect(REQUIRED_TABLES).toEqual(
      expect.arrayContaining([
        'settings',
        'groups',
        'accounts',
        'temp_emails',
        'tags',
        'account_tags',
        'push_state',
      ])
    );
  });
});

describe('schema detection', () => {
  it('reports a fresh database as not present', async () => {
    const { db } = createDB([]);
    await expect(schemaIsPresent(db as any)).resolves.toBe(false);
  });

  it('reports a complete schema as present', async () => {
    const { db } = createDB([...REQUIRED_TABLES]);
    await expect(schemaIsPresent(db as any)).resolves.toBe(true);
  });

  // Regression: an older deployment has `settings` but not `push_state`.
  it('treats a partial schema as incomplete', async () => {
    const { db } = createDB(['settings', 'groups', 'accounts']);
    await expect(schemaIsPresent(db as any)).resolves.toBe(false);
  });
});

describe('ensureSchema', () => {
  it('creates the schema on an empty database', async () => {
    const { db, batches, state } = createDB([]);

    await expect(ensureSchema(db as any)).resolves.toBe('created');

    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(SCHEMA_STATEMENTS.length);
    // Column upgrades run right after the tables
    expect(state.alters).toHaveLength(SCHEMA_UPGRADES.length);
    expect(state.settings.get('schema_upgrades')).toBe(String(SCHEMA_UPGRADES.length));
  });

  it('repairs a partial (older) schema', async () => {
    const { db, batches } = createDB(['settings', 'accounts']);
    await expect(ensureSchema(db as any)).resolves.toBe('created');
    expect(batches).toHaveLength(1);
  });

  it('applies a pending column upgrade on an already-migrated database', async () => {
    // Tables exist but the provider column was never added
    const { db, batches, state } = createDB([...REQUIRED_TABLES], { upgradesApplied: 0 });

    await expect(ensureSchema(db as any)).resolves.toBe('created');

    expect(batches).toHaveLength(0); // no CREATE needed
    expect(state.alters).toHaveLength(SCHEMA_UPGRADES.length);
    expect(state.settings.get('schema_upgrades')).toBe(String(SCHEMA_UPGRADES.length));
  });

  it('does nothing when tables and upgrades are already in place', async () => {
    const { db, batches, state } = createDB([...REQUIRED_TABLES], {
      upgradesApplied: SCHEMA_UPGRADES.length,
    });

    await expect(ensureSchema(db as any)).resolves.toBe('ok');
    expect(batches).toHaveLength(0);
    expect(state.alters).toHaveLength(0);
  });

  it('memoises per isolate instead of querying every call', async () => {
    const { db, batches } = createDB([]);
    await ensureSchema(db as any);
    await ensureSchema(db as any);
    await ensureSchema(db as any);
    expect(batches).toHaveLength(1);
  });

  it('re-checks after a reset (e.g. new isolate)', async () => {
    const { db, batches } = createDB([]);
    await ensureSchema(db as any);
    resetSchemaState();
    await expect(ensureSchema(db as any)).resolves.toBe('ok');
    expect(batches).toHaveLength(1);
  });

  it('propagates a failure so the caller can surface it', async () => {
    const { db } = createDB([], { batchThrows: 'D1_ERROR: database is locked' });
    await expect(ensureSchema(db as any)).rejects.toThrow('database is locked');
  });

  it('does not memoise a failed attempt', async () => {
    const { db } = createDB([], { batchThrows: 'D1_ERROR: database is locked' });
    await expect(ensureSchema(db as any)).rejects.toThrow();
    await expect(ensureSchema(db as any)).rejects.toThrow();
  });
});

describe('applyUpgrades', () => {
  // A racing isolate (or `wrangler d1 migrations apply`) may have added the
  // column already; that must not break the bootstrap.
  it('tolerates a duplicate column error', async () => {
    const { db, state } = createDB([...REQUIRED_TABLES], {
      upgradesApplied: 0,
      upgradeThrows: 'duplicate column name: provider',
    });

    await expect(applyUpgrades(db as any)).resolves.toBe(SCHEMA_UPGRADES.length);
    expect(state.settings.get('schema_upgrades')).toBe(String(SCHEMA_UPGRADES.length));
  });

  it('rethrows anything that is not a duplicate-column error', async () => {
    const { db } = createDB([...REQUIRED_TABLES], {
      upgradesApplied: 0,
      upgradeThrows: 'D1_ERROR: no such table: accounts',
    });
    await expect(applyUpgrades(db as any)).rejects.toThrow('no such table');
  });
});
