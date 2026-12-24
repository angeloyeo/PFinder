import assert from 'node:assert/strict';
import {timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {syncRequest} from '../sync.mjs';

test('replayed batches preserve discovery and replace obsolete search relations', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of ['0001_papers.sql','0002_search.sql','0003_sync.sql','0005_selective_relations.sql','0006_search_trigram.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  const adapter = {
    prepare(sql) {
      const statement = db.prepare(sql);
      const bind = (...args) => ({
        first: () => statement.get(...args),
        run: () => ({meta:statement.run(...args)}),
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
  const request = (method, body, authenticated = true, extra = {}) => syncRequest(new Request('https://preview.test/internal/sync', {
    method, body:body === undefined ? undefined : JSON.stringify(body),
    headers:authenticated ? {Authorization:'Bearer test-only', ...extra} : {},
  }), env);
  try {
    const seed = {
      doi:'https://doi.org/10.1000/test', title:'Original title', publication_date:'2026-01-01',
      discovered_at:'2026-02-01T00:00:00+00:00', fields:['Old field'],
      products:['MATLAB'], universities:['Old university'],
    };
    const revision = 'a'.repeat(40);
    const batch = (paper, search_text) => [{paper, search_text, title_key:'title-key'}];
    assert.equal((await request('POST', batch(seed, 'original'), false)).status, 401);
    assert.equal((await request('PUT', {revision,total:1})).status, 409);
    assert.equal((await request('POST', batch(seed, 'original'))).status, 200);
    assert.equal((await request('PUT', {revision,total:1})).status, 200);
    assert.equal((await request('GET').then(r => r.json())).revision, revision);
    const target = 'b'.repeat(40);
    const headers = {'X-Sync-Base':revision, 'X-Sync-Target':target};
    assert.equal((await request('PATCH', undefined, true, headers)).status, 200);
    const interrupted = await request('GET').then(r => r.json());
    assert.equal(interrupted.revision, null);
    assert.equal(interrupted.resume, revision + ':' + target);
    assert.equal((await request('PATCH', undefined, true, headers)).status, 200);
    assert.equal((await request('PATCH')).status, 200);
    assert.equal((await request('GET').then(r => r.json())).revision, null);

    const updated = {...seed, title:'Updated title', discovered_at:'2026-03-01T00:00:00+00:00',
      fields:['New field'], products:['Simulink'], universities:['New university']};
    for (let i = 0; i < 2; i++) {
      assert.equal((await request('POST', batch(updated, 'updated'))).status, 200);
    }
    const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
    const before = changes();
    await request('POST', batch(updated, 'updated'));
    assert.equal(changes(), before);
    const records = db.prepare('SELECT discovered_at, record_json FROM papers').all();
    assert.equal(records.length, 1);
    assert.equal(records[0].discovered_at, seed.discovered_at);
    assert.deepEqual(JSON.parse(records[0].record_json), {...updated, discovered_at:seed.discovered_at});
    assert.equal(db.prepare('SELECT university FROM paper_universities').get().university, 'New university');
    assert.equal(db.prepare('SELECT field FROM paper_fields').get().field, 'New field');
    assert.equal(db.prepare('SELECT product FROM paper_products').get().product, 'Simulink');
    assert.equal(db.prepare('SELECT search_text FROM paper_search').get().search_text, 'updated');
    assert.equal(db.prepare("SELECT count(*) AS n FROM paper_search_trigram WHERE paper_search_trigram MATCH 'original'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM paper_search_trigram WHERE paper_search_trigram MATCH 'updated'").get().n, 1);
  } finally {
    if (previousTimingSafeEqual) crypto.subtle.timingSafeEqual = previousTimingSafeEqual;
    else delete crypto.subtle.timingSafeEqual;
    db.close();
  }
});
