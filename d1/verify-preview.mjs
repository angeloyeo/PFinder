import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {renderFeed} from '../rss/worker.mjs';

const [base, snapshot] = process.argv.slice(2);
assert(base && snapshot, 'Usage: node d1/verify-preview.mjs <worker-url> <papers.json>');
const {papers} = JSON.parse(readFileSync(snapshot, 'utf8'));
const {matching, csvLines} = globalThis.PFinderFilters;
const cases = [
  {},
  {sort:'title'},
  {sort:'seen_desc'},
  {sort:'date_asc', from:'2024-01-01', to:'2024-12-31'},
  {countries:['KR','US'], first:true, corresponding:true},
  {first:true, corresponding:true},
  {countries:['KR'], product:'Simulink', view:'recent'},
  {rolling_days:180, product:'MATLAB', query:'model CONTROL'},
  {account:papers.find(row => row.universities.length).universities[0]},
  {topic:papers.find(row => row.fields.length).fields[0]},
  {query:'研究'},
  {query:"%_' no match"},
];
const urlFor = (path, filters) => {
  const {sort, ...f} = filters;
  const url = new URL(path, base);
  url.searchParams.set('filters', JSON.stringify(f));
  if (sort) url.searchParams.set('sort', sort);
  return url;
};
async function get(url) {
  const response = await fetch(url);
  assert.equal(response.status, 200, `${url}: ${await response.clone().text().then(text => text.slice(0, 200))}`);
  return response;
}
for (const filters of cases) {
  const expected = matching(papers, filters);
  for (const page of [1, 2]) {
    const url = urlFor('/api/papers', filters);
    url.searchParams.set('page', String(page));
    const actual = await (await get(url)).json();
    assert.deepEqual(actual, {total:expected.length, page, page_size:6, papers:expected.slice((page-1)*6, page*6)}, String(url));
  }
}
for (const filters of [cases[6], cases[11]]) {
  const csv = await (await get(urlFor('/api/export.csv', filters))).text();
  assert.equal(csv, [...csvLines(matching(papers, filters))].join('').slice(1));
  const url = urlFor('/feed', filters);
  const actual = await (await get(url)).text();
  const expected = renderFeed({papers}, filters, url, 'https://angeloyeo.github.io/PFinder/');
  const items = xml => xml.match(/<item>.*?<\/item>/gs) || [];
  assert.deepEqual(items(actual), items(expected));
}
const invalid = urlFor('/api/papers', {});
invalid.searchParams.set('page', '0');
assert.equal((await fetch(invalid)).status, 400);
console.log(`Verified ${cases.length * 2} search pages, two CSV exports, two RSS feeds and invalid pagination.`);
