import assert from 'node:assert/strict';
import test from 'node:test';
import '../../static/filters.js';
const {matching} = globalThis.PFinderFilters;

test('compact semantic scope preserves eligible IDs and country combinations', () => {
  const full = [
    ['one','2025-06-01',['KR','JP'],['A'],['Control Systems'],['MATLAB'],['JP'],['KR']],
    ['two','2026-06-01',['KR'],['A'],[],['Simulink'],['KR'],['KR']],
    ['three','2026-07-01',['JP'],['B'],['Control Systems'],['MATLAB'],['JP'],[]],
  ].map(([doi,publication_date,countries,universities,fields,products,first_author_countries,corresponding_author_countries]) => ({
    doi,publication_date,countries,universities,fields,products,first_author_countries,corresponding_author_countries,
    discovered_at:'2026-12-23T00:00:00Z', title:'title', quotes:'using MATLAB', authors:['Author'],
  }));
  const scope = full.map(({title, quotes, authors, ...paper}) => paper);
  const summary = rows => rows.map(row => [row.doi, [...row.countries].sort().join(',')]).sort();
  for (const filter of [{},{countries:['KR'], first:true},{countries:['JP'],corresponding:true},
    {topic:'Unclassified'},{account:'A', product:'MATLAB'},{from:'2026-01-01',to:'2026-12-31'},
    {discovered_from:'2026-12-22', discovered_to:'2026-12-23'},{view:'recent'}]) {
    const f = {...filter,query:'',sort:'date_desc'};
    assert.deepEqual(summary(matching(full, f, new Date('2026-12-24'))), summary(matching(scope, f, new Date('2026-12-24'))));
  }
});
