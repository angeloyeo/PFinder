import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {handleRequest} from '../worker.mjs';

test('feed visits each matching row once across tied discovery timestamps', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE papers(doi TEXT PRIMARY KEY, discovered_at TEXT, record_json TEXT)');
  const insert = db.prepare('INSERT INTO papers VALUES (?,?,?)');
  for (let i = 0; i <= 401; i++) {
    const row = {doi:'https://doi.org/10.1234/'+i, title:'Test', publication_date:'2026-01-01',
      discovered_at:i ? '2026-12-21T00:00:00Z' : '2026-01-01T00:00:00Z',
      countries:[], universities:[], fields:[], authors:[], products:[]};
    insert.run(row.doi, row.discovered_at, JSON.stringify(row));
  }
  const pages = [];
  const DB = {prepare(sql) {
    assert.doesNotMatch(sql, /OFFSET/i);
    return {bind: (...args) => ({all() {
      const results = db.prepare(sql).all(...args);
      pages.push(results.length);
      return {results};
    }})};
  }};
  const response = await handleRequest(new Request('https://example.org/feed'), {DB}, new Date('2026-12-23'));
  assert.equal(response.status, 200);
  const xml = await response.text();
  assert.deepEqual(pages, [200,200,1]);
  assert.equal(new Set(xml.match(/<guid[^>]*>[^<]+/g)).size, 401);
  db.close();
});
