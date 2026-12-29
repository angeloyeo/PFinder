import assert from 'node:assert/strict';
import {timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {syncRequest} from '../sync.mjs';

test('replayed batches preserve discovery and replace obsolete search relations', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of ['0001_papers.sql','0002_search.sql','0003_sync.sql','0005_selective_relations.sql','0006_search_trigram.sql','0007_sync_progress.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  const adapter = {
    prepare(sql) {
      const statement = db.prepare(sql);
      const bind = (...args) => ({
        first: () => statement.get(...args),
        run: () => {
          if (statement.columns().length) {
            const results = statement.all(...args);
            return {results, meta:{changes:0, rows_read:results.length, rows_written:0}};
          }
          const before = db.prepare('SELECT total_changes() AS n').get().n;
          const meta = statement.run(...args);
          return {meta:{...meta, rows_written:db.prepare('SELECT total_changes() AS n').get().n - before}};
        },
      });
      return {...bind(), bind};
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const result = statements.map(statement => statement.run());
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const previousTimingSafeEqual = crypto.subtle.timingSafeEqual;
  crypto.subtle.timingSafeEqual = (a,b) => timingSafeEqual(new Uint8Array(a),new Uint8Array(b));
  const env = {DB:adapter, D1_SYNC_TOKEN:'test-only'};
  let day = '2026-12-27';
  const request = (method, body, authenticated = true) => syncRequest(new Request('https://preview.test/internal/sync', {
    method, body:body === undefined ? undefined : JSON.stringify({...body, day}),
    headers:authenticated ? {Authorization:'Bearer test-only'} : {},
  }), env, day);
  try {
    const seed = {
      doi:'https://doi.org/10.1000/test', title:'Original title', publication_date:'2026-01-01',
      discovered_at:'2026-02-01T00:00:00+00:00', fields:['Old field'],
      products:['MATLAB'], universities:['Old university'],
    };
    const revision = 'a'.repeat(40);
    const target = 'b'.repeat(40);
    const newer = 'c'.repeat(40);
    const digest = '0'.repeat(64);
    const batch = (target, offset, paper, search_text) => ({
      target, digest, offset, items:[{paper, search_text, title_key:'title-key'}],
    });
    const plan = (base, target) => ({base, target, digest, total:1, count:1});
    const state = () => request('GET').then(r => r.json());
    const put = target => request('PUT', {target,digest});

    assert.equal((await request('GET', undefined, false)).status, 401);
    assert.equal((await request('PATCH', plan(null, revision))).status, 200);
    assert.equal((await put(revision)).status, 409);
    const inserted = await request('POST', batch(revision, 0, seed, 'original')).then(r => r.json());
    assert.equal(inserted.cursor, 1);
    assert.ok(inserted.rows_written > 0);
    assert.equal((await put(revision)).status, 200);
    assert.equal((await state()).revision, revision);

    // Upgrade a checkpoint left by the earlier Worker.
    db.prepare('UPDATE sync_state SET revision = ?').run('pending:' + revision + ':' + target);
    assert.equal((await state()).pending.target, target);
    assert.equal((await request('PATCH', plan(revision, target))).status, 200);
    assert.equal((await state()).revision, null);
    assert.equal((await request('PATCH', plan(revision, newer))).status, 409);

    const updated = {...seed, title:'Updated title', discovered_at:'2026-03-01T00:00:00+00:00',
      fields:['New field'], products:['Simulink'], universities:['New university'], source:'Manually verified usage evidence'};
    db.exec('UPDATE sync_progress SET charged = 74900');
    assert.equal((await request('POST', batch(target, 0, updated, 'updated')).then(r => r.json())).stop, 'daily_budget');
    assert.equal((await request('PATCH', plan(revision, target)).then(r => r.json())).cursor, 0);
    assert.equal((await request('POST', batch(target, 0, updated, 'updated')).then(r => r.json())).stop, 'daily_budget');
    assert.equal((await state()).pending.cursor, 0);

    day = '2026-12-28';
    const results = await Promise.all([0, 1].map(() =>
      request('POST', batch(target, 0, updated, 'updated')).then(r => r.json())));
    assert.deepEqual(results.map(r => r.cursor), [1, 1]);
    assert.equal(results.filter(r => r.rows_written > 0).length, 1);
    const applied = results.find(r => r.rows_written > 0);
    assert.equal((await state()).pending.charged, applied.rows_written);
    const retry = await request('POST', batch(target, 0, updated, 'updated')).then(r => r.json());
    assert.equal(retry.rows_written, 0);
    assert.equal(retry.cursor, 1);
    assert.equal((await put(target)).status, 200);
    assert.equal((await put(target)).status, 200);
    assert.equal((await state()).revision, target);
    assert.equal((await request('PATCH', {...plan(target, newer), count:0})).status, 200);
    assert.equal((await state()).pending.charged, applied.rows_written + 3);
    assert.equal((await put(newer)).status, 200);


    const next = 'd'.repeat(40);
    const second = {...seed, doi:'https://doi.org/10.1000/second'};
    const third = {...seed, doi:'https://doi.org/10.1000/third'};
    assert.equal((await request('PATCH', {...plan(newer, next), total:3, count:2})).status, 200);
    // Leave enough budget for one paper's reservation.
    db.exec('UPDATE sync_progress SET charged = 74650');
    const pair = {target:next, digest, offset:0, items:[
      ...batch(next, 0, second, 'second').items,
      ...batch(next, 1, third, 'third').items,
    ]};
    assert.equal((await request('POST', pair).then(r => r.json())).cursor, 1);
    assert.equal((await put(next)).status, 409);
    day = '2026-12-29';
    const database = env.DB;
    env.DB = {...database, batch() { throw new Error('Exceeded your daily rows written limit: confidential'); }};
    assert.deepEqual(await request('POST', batch(next, 1, third, 'third')).then(r => r.json()),
      {stop:'cloudflare_daily_quota'});
    env.DB = {...database, batch() { throw new Error('Confidential database failure'); }};
    const failure = await request('POST', batch(next, 1, third, 'third'));
    assert.equal(failure.status, 500);
    assert.deepEqual(await failure.json(), {error:'D1 sync failed'});
    env.DB = database;
    assert.equal((await request('POST', batch(next, 1, third, 'third')).then(r => r.json())).cursor, 2);
    assert.equal((await put(next)).status, 200);
    const records = db.prepare('SELECT discovered_at, record_json FROM papers WHERE doi = ?').all(seed.doi);
    assert.equal(records.length, 1);
    assert.equal(records[0].discovered_at, seed.discovered_at);
    assert.deepEqual(JSON.parse(records[0].record_json), {...updated, discovered_at:seed.discovered_at});
    assert.equal(db.prepare('SELECT university FROM paper_universities WHERE doi = ?').get(seed.doi).university, 'New university');
    assert.equal(db.prepare('SELECT field FROM paper_fields WHERE doi = ?').get(seed.doi).field, 'New field');
    assert.equal(db.prepare('SELECT product FROM paper_products WHERE doi = ?').get(seed.doi).product, 'Simulink');
    assert.equal(db.prepare('SELECT search_text FROM paper_search WHERE doi = ?').get(seed.doi).search_text, 'updated');
    assert.equal(db.prepare("SELECT count(*) AS n FROM paper_search_trigram WHERE paper_search_trigram MATCH 'original'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM paper_search_trigram WHERE paper_search_trigram MATCH 'updated'").get().n, 1);
    const correction = 'e'.repeat(40);
    const withdraw = {target:correction, digest, offset:0, items:[{withdraw_doi:seed.doi}]};
    assert.equal((await state()).review_withdrawals, true);
    assert.equal((await request('PATCH', {...plan(next, correction), total:2, withdrawals:1})).status, 200);
    assert.equal((await request('POST', {...withdraw, items:[{withdraw_doi:second.doi}]})).status, 409);
    assert.equal((await state()).pending.cursor, 0);
    assert.equal((await request('POST', withdraw).then(r => r.json())).cursor, 1);
    assert.equal((await request('POST', withdraw).then(r => r.json())).rows_written, 0);
    assert.equal((await put(correction)).status, 200);
    for (const table of ['papers','paper_search','paper_fields','paper_products','paper_universities']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE doi=?`).get(seed.doi).n, 0);
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM paper_search_trigram WHERE paper_search_trigram MATCH 'updated'").get().n, 0);
  } finally {
    if (previousTimingSafeEqual) crypto.subtle.timingSafeEqual = previousTimingSafeEqual;
    else delete crypto.subtle.timingSafeEqual;
    db.close();
  }
});
