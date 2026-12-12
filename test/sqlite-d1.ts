import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

// A fake D1 cannot express a JOIN or an ORDER BY, so tests that depend on real
// SQL run against a real SQLite (node:sqlite) built from schema.sql, behind a
// minimal D1-style shim (prepare/bind/all/first).
export const realDeps = () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const db = {
    prepare: (sql: string) => {
      const mk = (binds: unknown[]): any => ({
        bind: (...b: unknown[]) => mk(b),
        all: async () => ({ results: sqlite.prepare(sql).all(...(binds as any[])) }),
        first: async () => (sqlite.prepare(sql).get(...(binds as any[])) as any) ?? null,
      });
      return mk([]);
    },
  };
  return { sqlite, deps: { db } as any };
};
