// Node 24: node --test scripts/test_sampling.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sampleBlindMatch } from '../src/sampling.ts';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  sql.exec(`
    INSERT INTO participants (id,display_name,kind,in_default_pool,active,created_at) VALUES
      ('A','A','model',1,1,''),('B','B','model',1,1,''),('C','C','model',1,1,''),
      ('L','local','model',0,1,''),('X','inactive','model',1,0,''),
      ('T','TW','tw_translator',1,1,''),('T2','TW2','tw_translator',1,1,'');
    INSERT INTO passages VALUES
      ('1',1,'Book1','书1','','','T','other','','[]','[]',1,1,''),
      ('2',2,'Book2','书2','','','T','other','','[]','[]',1,1,'');
    INSERT INTO translations
      SELECT p.id||m.id,p.id,m.id,'["text"]','' FROM passages p CROSS JOIN participants m
      WHERE m.id != 'T2' AND NOT (p.id='2' AND m.id='C');
    INSERT INTO annotators VALUES ('u','u','hash',0,'','');
  `);
  const statements = new Map();
  const db = {
    prepare(query) {
      if (!statements.has(query)) statements.set(query, sql.prepare(query));
      const stmt = statements.get(query);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        first() { return stmt.get(...args) ?? null; },
        all() { return { results: stmt.all(...args) }; },
      };
    },
  };
  let random = 0, branch;
  t.mock.method(Math, 'random', () => {
    if (branch !== undefined) {
      const draw = branch;
      branch = undefined;
      return draw;
    }
    return random;
  });
  const next = (ids, session = 's', books = null) => sampleBlindMatch(db, 'u', session, ids, books);
  // Sweep evenly spaced quantiles of the pair draw to avoid statistical flakes.
  async function distribution(ids, session = 's', books = null) {
    const result = {};
    for (let i = 0; i < 300; i++) {
      // Interleave both default branches while sweeping all pair quantiles.
      branch = ids ? undefined : (i % 2 === 0 ? 0.25 : 0.75);
      random = ids ? (i + 0.5) / 300 : (Math.floor(i / 2) + 0.5) / 150;
      const { match } = await next(ids, session, books);
      const key = [match.leftParticipant.id, match.rightParticipant.id].sort().join('');
      result[key] = (result[key] ?? 0) + 1;
      if (key.includes('C')) assert.equal(match.passage.id, '1');
    }
    return result;
  }
  return { sql, next, distribution };
}

test('new and rare pairs get more draws, even with reversed sides and identical individual totals', async (t) => {
  const { sql, distribution } = fixture(t);
  const ids = ['A', 'B', 'C'];
  assert.deepEqual(await distribution(ids), { AB: 100, AC: 100, BC: 100 });
  sql.prepare("INSERT INTO system_kv VALUES ('leaderboard_meta',?,'')").run(JSON.stringify({
    headToHead: [{ a: 'B', b: 'A', total: 30 }, { a: 'A', b: 'C', total: 4 }],
  }));
  const { AB, AC, BC } = await distribution(ids);
  assert(BC > AC && AC > AB && AB > 0);
  assert(BC <= 4 * AB + 1);
});

test('skips affect only recent exposure for this reader in this session', async (t) => {
  const { sql, distribution } = fixture(t);
  const ids = ['A', 'B', 'C'];
  sql.exec("INSERT INTO match_assignments VALUES ('1','s','u','1','B','A','custom','assigned','1')");
  const counts = await distribution(ids);
  assert(counts.AB > 0 && counts.AB < counts.AC / 3);
  assert.deepEqual(await distribution(ids, 'other'), { AB: 100, AC: 100, BC: 100 });
  const insert = sql.prepare("INSERT INTO match_assignments VALUES (?, 's','u','1','C','L','custom','assigned',?)");
  for (const id of ['2', '3', '4', '5']) insert.run(id, id);
  const recovered = await distribution(ids);
  assert(recovered.AB > recovered.AC && recovered.AC > 0);
});

test('preserves default split, opt-in scope, shared passages and voted passage priority', async (t) => {
  const { sql, next, distribution } = fixture(t);
  const draws = await distribution(null);
  assert.equal(draws.AT + draws.BT + draws.CT, 150);
  assert.equal(draws.AB + draws.AC + draws.BC, 150);
  assert.deepEqual(await distribution(['C','L','X']), { CL: 300 });
  assert((await next(['A','X'])).error);
  sql.exec("INSERT INTO match_assignments VALUES ('1','s','u','2','B','A','custom','voted','1')");
  const { match } = await next(['A','B']);
  assert.equal(match.passage.id, '1');
  assert.equal(match.filterMode, 'custom');

  // Revoked post-reveal votes ('skipped') also remain marked as seen so revealed passages aren't immediately re-drawn
  sql.exec("UPDATE match_assignments SET status = 'skipped' WHERE id = '1'");
  const { match: afterRevoke } = await next(['A','B']);
  assert.equal(afterRevoke.passage.id, '1');
});

test('supports book series filtering in both default and custom participant modes', async (t) => {
  const { next, distribution } = fixture(t);
  // Restricting to Book2 (where C has no translation): default mode only draws A, B, and T on passage 2
  const drawsBook2 = await distribution(null, 'sb', ['Book2']);
  assert.equal((drawsBook2.AT ?? 0) + (drawsBook2.BT ?? 0), 150);
  assert.equal(drawsBook2.AB, 150);
  assert.equal(drawsBook2.AC ?? 0, 0);

  const { match } = await next(null, 'sb', ['Book2']);
  assert.equal(match.passage.id, '2');
  assert.equal(match.filterMode, 'custom');

  // Empty intersection between selected book (translated by T) and another translator T2
  const emptyCross = await next(['A', 'T2'], 'sb', ['Book1']);
  assert(emptyCross.error && emptyCross.error.includes('书籍'));

  // Non-existent book returns clear error
  const unknownBook = await next(null, 'sb', ['NonExistent']);
  assert(unknownBook.error && unknownBook.error.includes('所选书籍'));
});
