import { describe, it, expect } from 'vitest';
import { draftWithTrace } from '../src/propose';
import { resolveSiteConfig } from '../src/config';
import { realDeps } from './sqlite-d1';

// storedPageText is private, so this reaches it through its only caller,
// draftWithTrace (description lane, no article API), against REAL SQLite built
// from schema.sql. The fake-D1 tests in propose.test.ts sort rows themselves
// and so cannot catch a wrong ORDER BY / WHERE in the actual SQL.
// These would fail if the SQL lost `ORDER BY id DESC` (returns the oldest row),
// became `ORDER BY id ASC`, or dropped `WHERE path = ?` (returns another page).
const cfg = resolveSiteConfig({ SITE_URL: 'https://example.com' });
const CLEAN = 'A dependable index of the pages that answer engines actually read, kept current by an automated crawl.';

const excerptFor = async (sqlite: any, deps: any, path: string): Promise<string | null> => {
  const calls: string[] = [];
  const ai = {
    run: async (_m: string, inputs: any) => {
      calls.push(inputs.messages.at(-1).content);
      return { response: CLEAN };
    },
  } as any;
  await draftWithTrace({ ai, config: cfg, db: deps.db } as any, { path, title: 'T', current: null });
  const part = calls[0].split('Page content excerpt:\n')[1];
  return part === undefined ? null : part.split('\n')[0];
};

describe('stored page text — real SQL', () => {
  const insert = (sqlite: any, id: number, path: string, text: string | null) =>
    sqlite
      .prepare(`INSERT INTO page_snapshots (id, run_id, path, status, text, fetched_at) VALUES (?, 1, ?, 200, ?, 't')`)
      .run(id, path, text);

  it('uses the highest-id snapshot of the path, ignoring other paths', async () => {
    const { sqlite, deps } = realDeps();
    insert(sqlite, 1, '/a', 'Old body about gadgets.');
    insert(sqlite, 3, '/a', 'Newest body about sprockets.');
    insert(sqlite, 2, '/a', 'Middle body about widgets.'); // inserted last, id in between
    insert(sqlite, 9, '/other', 'Other page body about llamas.'); // highest id overall, wrong path
    expect(await excerptFor(sqlite, deps, '/a')).toBe('Newest body about sprockets.');
  });

  it('returns no excerpt for a path with no snapshot', async () => {
    const { sqlite, deps } = realDeps();
    insert(sqlite, 1, '/other', 'Other page body.');
    expect(await excerptFor(sqlite, deps, '/a')).toBeNull();
  });

  it('returns no excerpt when the newest snapshot text is NULL (no fallback to an older row)', async () => {
    const { sqlite, deps } = realDeps();
    insert(sqlite, 1, '/a', 'Older body that must not resurface.');
    insert(sqlite, 2, '/a', null);
    expect(await excerptFor(sqlite, deps, '/a')).toBeNull();
  });
});
