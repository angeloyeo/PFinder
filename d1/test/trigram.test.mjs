import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {handleRequest} from '../worker.mjs';

const migration = (db, file) => db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
const revision = 'a'.repeat(40);

test('trigram search preserves exact substring filters, pages and CSV; stays synchronized', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of ['0001_papers.sql','0002_search.sql','0003_sync.sql','0005_selective_relations.sql']) migration(db, file);
  const insert = (i, text) => {
    const doi = 'https://doi.org/10.1000/' + i;
    const paper = {doi, title:text, publication_date:'2026-01-01', discovered_at:'2026-12-21T00:00:00Z',
      journal:'Example', authors:[], universities:['School'], fields:['Control Systems'], products:['MATLAB'],
      countries:[i === 1 ? 'JP' : 'KR'], first_author_countries:[], corresponding_author_countries:[]};
    db.prepare('INSERT INTO papers VALUES (?,?,?,?)').run(doi, paper.publication_date, paper.discovered_at, JSON.stringify(paper));
    db.prepare('INSERT INTO paper_search VALUES (?,?,?,?)').run(doi, text, text, doi);
  };
  for(let i=1;i<=11;i++) insert(i, 'microgrid battery state of charge αβ c++ r2 system');
  insert(12, 'unrelated paper');
  // Rebuild indexes rows already present before migration.
  migration(db, '0006_search_trigram.sql');
  insert(13, 'battery state of charge 한국 c++ r2');
  db.prepare('INSERT INTO sync_state VALUES (1,?,?)').run(revision, '2026-12-22');
  const queries = [];
  const DB = {
    prepare(sql) {
      queries.push(sql);
      const bind = (...params) => ({
        first: () => db.prepare(sql).get(...params),
        all: () => ({results:db.prepare(sql).all(...params)}),
      });
      return {...bind(), bind};
    },
    batch(statements) { return statements.map(statement => statement.all()); },
  };
  const request = async (path, query, enabled, extra = {}, page=1, rev=revision, sort='date_desc') => {
    const url = new URL('https://example.org' + path);
    url.searchParams.set('filters', JSON.stringify({query, ...extra}));
    url.searchParams.set('sort', sort);
    url.searchParams.set('page', String(page));
    url.searchParams.set('revision', rev);
    return handleRequest(new Request(url), {DB, PFINDER_TRIGRAM_SEARCH:String(enabled)}, new Date('2026-12-23'));
  };
  for (const query of ['battery state of charge','micro','r2','한국','αβ c++ battery','bat c++','grid OR', 'battery "state"','no results']) {
    for (const page of [1,2]) {
      const expected = await request('/api/papers', query, false, {countries:['KR'], product:'MATLAB'}, page);
      const optimized = await request('/api/papers', query, true, {countries:['KR'], product:'MATLAB'}, page);
      assert.equal(optimized.status, 200);
      assert.deepEqual(await optimized.json(), await expected.json(), query);
    }
  }
  for (const sort of ['date_desc', 'date_asc', 'title', 'seen_desc']) {
    const original = await request('/api/export.csv','battery',false,{},1,revision,sort);
    const indexed = await request('/api/export.csv','battery',true,{},1,revision,sort);
    assert.equal(await indexed.text(), await original.text());
  }
  assert.equal((await request('/api/papers','battery',true,{},1,'b'.repeat(40))).status,409);
  const hydration = new URL('https://example.org/api/semantic-papers');
  const ranked = ['https://doi.org/10.1000/13','https://doi.org/10.1000/1'];
  hydration.searchParams.set('dois', JSON.stringify(ranked));
  hydration.searchParams.set('revision', revision);
  const details = await handleRequest(new Request(hydration), {DB}).then(r => r.json());
  assert.deepEqual(details.papers.map(paper => paper.doi), ranked);
  hydration.searchParams.set('dois', JSON.stringify(Array(11).fill(ranked[0])));
  assert.equal((await handleRequest(new Request(hydration), {DB})).status,400);
  hydration.searchParams.set('dois', JSON.stringify(ranked));
  hydration.searchParams.set('revision', 'b'.repeat(40));
  assert.equal((await handleRequest(new Request(hydration), {DB})).status,409);
  const before = await request('/api/papers','unrelated',true).then(r => r.json());
  assert.equal(before.total,1);
  db.prepare('UPDATE paper_search SET search_text = ? WHERE doi = ?').run('new battery', 'https://doi.org/10.1000/12');
  assert.equal((await request('/api/papers','unrelated',true).then(r => r.json())).total,0);
  assert.equal((await request('/api/papers','new battery',true).then(r => r.json())).total,1);
  db.prepare('DELETE FROM papers WHERE doi = ?').run('https://doi.org/10.1000/12');
  assert.equal((await request('/api/papers','new battery',true).then(r => r.json())).total,0);
  for (let i=0; i<512; i++) insert(100+i, 'model fixture');
  for (const total of [512, 513]) {
    queries.length = 0;
    assert.equal((await request('/api/papers','model',true).then(r => r.json())).total, total);
    const count = queries.find(sql => sql.startsWith('SELECT count(*)'));
    assert.equal(count.includes('paper_search_trigram'), total === 512);
    if (total === 512) insert(612, 'model fixture');
  }
  db.close();
});
