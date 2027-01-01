import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {handleRequest} from '../worker.mjs';

test('the Unclassified publication bar and its paper list use the same scoped papers', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const file of ['0001_papers.sql', '0002_search.sql']) {
      db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
    }
    function add(doi, country, products, fields, releases) {
      const paper = {doi, publication_date:'2025-01-10', countries:[country], products, fields,
        matlab_releases:releases};
      db.prepare('INSERT INTO papers VALUES (?, ?, ?, ?)').run(doi, paper.publication_date, '2025-02-01', JSON.stringify(paper));
      db.prepare('INSERT INTO paper_search VALUES (?, ?, ?, ?)').run(doi, '', '', doi);
      for (const field of fields) db.prepare('INSERT INTO paper_fields VALUES (?, ?)').run(doi, field);
      for (const product of products) db.prepare('INSERT INTO paper_products VALUES (?, ?)').run(doi, product);
    }
    add('both', 'KR', ['MATLAB', 'Simulink'], [], ['R2019a', 'R2019b']);
    add('sim', 'KR', ['Simulink'], []);
    add('other-country', 'US', ['MATLAB'], [], ['R2019b']);
    add('classified', 'KR', ['MATLAB'], ['Energy & Power', 'Control Systems'], ['R2019b']);
    const DB = {
      prepare(sql) {
        return {bind: (...params) => () => ({results:db.prepare(sql).all(...params)})};
      },
      batch: queries => queries.map(query => query()),
    };
    async function get(path, filters) {
      const url = new URL(path, 'https://example.org');
      url.searchParams.set('filters', JSON.stringify({countries:['KR'], ...filters}));
      const response = await handleRequest(new Request(url), {DB});
      assert.equal(response.status, 200);
      return response.json();
    }
    const dashboard = await get('/api/university', {});
    assert.equal(dashboard.published[0].papers, 3);
    assert.deepEqual(dashboard.field_months.published.find(row => row.field === 'Unclassified'),
      {month:'2025-01', field:'Unclassified', papers:2, matlab:1, simulink:2});
    const all = await get('/api/papers', {topic:'Unclassified'});
    assert.equal(all.total, 2);
    assert.deepEqual(all.papers.map(paper => paper.doi).sort(), ['both', 'sim']);
    const matlab = await get('/api/papers', {topic:'Unclassified', product:'MATLAB'});
    assert.deepEqual(matlab.papers.map(paper => paper.doi), ['both']);
    const releases = await get('/api/papers', {matlab_releases:['R2019a', 'R2019b'], from:'2025-01-01'});
    assert.equal(releases.total, 2);
    assert.deepEqual(releases.papers.map(paper => paper.doi).sort(), ['both', 'classified']);
    const beforePublication = await get('/api/papers', {matlab_releases:['R2019a'], to:'2024-12-31'});
    assert.equal(beforePublication.total, 0);
  } finally {
    db.close();
  }
});
