import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { listProposals } from '../src/actions';

// A fake D1 cannot express a JOIN, so this runs the real query against a real
// SQLite (node:sqlite) built from schema.sql, behind a minimal D1 shim.
const realDeps = () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const db = {
    prepare: (sql: string) => {
      const mk = (binds: unknown[]): any => ({
        bind: (...b: unknown[]) => mk(b),
        all: async () => ({ results: sqlite.prepare(sql).all(...(binds as any[])) }),
      });
      return mk([]);
    },
  };
  return { sqlite, deps: { db } as any };
};

describe('listProposals — finding_rule', () => {
  it('returns the rule of the finding a proposal came from, and null without one', async () => {
    const { sqlite, deps } = realDeps();
    sqlite.exec(`INSERT INTO findings (id, created_at, run_id, path, rule, severity) VALUES (7, 't', 1, '/a', 'long_description', 'low')`);
    const ins = `INSERT INTO proposals (created_at, finding_id, path, field, proposed_value, status) VALUES ('t', ?, ?, 'description', 'x', 'proposed')`;
    sqlite.prepare(ins).run(7, '/a');
    sqlite.prepare(ins).run(null, '/b');
    sqlite.prepare(ins).run(999, '/c'); // finding row gone
    const rows: any[] = await listProposals(deps);
    expect(rows.map((r) => [r.path, r.finding_rule])).toEqual([['/a', 'long_description'], ['/b', null], ['/c', null]]);
    expect(rows[0]).toMatchObject({ id: 1, field: 'description', proposed_value: 'x', status: 'proposed' });
  });
});
