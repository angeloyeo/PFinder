import {universityQueries} from './university.mjs';
import {syncRequest} from './sync.mjs';
import {parseFilters, renderFeed, retentionDays} from '../rss/worker.mjs';
import '../static/filters.js';

const {recentPublicationWindow, csvLines, unclassified} = globalThis.PFinderFilters;
const sorts = new Map([
  ['date_desc', 'p.publication_date DESC, s.original_doi DESC'],
  ['date_asc', 'p.publication_date, s.original_doi'],
  ['seen_desc', 'p.discovered_at DESC, s.original_doi DESC'],
  ['title', 's.title_key, p.doi'],
]);
const source = 'FROM papers p JOIN paper_search s ON p.doi = s.doi';
const pageSize = 6;
const batchSize = 200;
const pagesUrl = 'https://angeloyeo.github.io/PFinder/';

function conditions(filters, today, indexedQuery) {
  const f = {...filters};
  const clauses = [];
  const values = [];
  const add = (sql, ...params) => { clauses.push(sql); values.push(...params); };
  if (f.view === 'recent') {
    const recent = recentPublicationWindow(today);
    f.from = [f.from, recent.from].sort().pop();
    f.to = f.to && f.to < recent.to ? f.to : recent.to;
  }
  if (f.rolling_days) {
    const cutoff = new Date(today);
    cutoff.setUTCDate(cutoff.getUTCDate() - f.rolling_days);
    f.from = [f.from, cutoff.toISOString().slice(0, 10)].sort().pop();
  }
  if (f.from) add('p.publication_date >= ?', f.from);
  if (f.to) add('p.publication_date <= ?', f.to);
  if (f.matlab_releases?.length) {
    add(`EXISTS (SELECT 1 FROM json_each(p.record_json, '$.matlab_releases')
      WHERE value IN (SELECT value FROM json_each(?)))`, JSON.stringify(f.matlab_releases));
  }
  if (f.discovered_from) add('p.discovered_at >= ?', f.discovered_from);
  if (f.discovered_to) add("p.discovered_at <> '' AND substr(p.discovered_at, 1, 10) <= ?", f.discovered_to);
  if (f.topic === unclassified) {
    add('NOT EXISTS (SELECT 1 FROM paper_fields f WHERE f.doi = p.doi)');
  } else if (f.topic) {
    add('p.doi IN (SELECT doi FROM paper_fields WHERE field = ?)', f.topic);
  }
  for (const [key, table, column] of [
    ['product', 'paper_products', 'product'],
    ['account', 'paper_universities', 'university'],
  ]) {
    if (f[key]) add(`p.doi IN (SELECT doi FROM ${table} WHERE ${column} = ?)`, f[key]);
  }
  const rowCountries = "json_each(p.record_json, '$.countries')";
  const selected = JSON.stringify(f.countries);
  if (f.countries.length) {
    add(`EXISTS (SELECT 1 FROM ${rowCountries} WHERE value IN (SELECT value FROM json_each(?)))`, selected);
  }
  for (const [key, field] of [['first', 'first_author_countries'], ['corresponding', 'corresponding_author_countries']]) {
    if (!f[key]) continue;
    const countries = f.countries.length ? 'json_each(?)' : rowCountries;
    add(`EXISTS (SELECT 1 FROM json_each(p.record_json, '$.${field}') WHERE value IN (SELECT value FROM ${countries}))`,
      ...(f.countries.length ? [selected] : []));
  }
  if (f.query) {
    if (indexedQuery) {
      add('s.rowid IN (SELECT rowid FROM paper_search_trigram WHERE paper_search_trigram MATCH ?)',
        indexedQuery);
    }
    add('NOT EXISTS (SELECT 1 FROM json_each(?) WHERE instr(s.search_text, value) = 0)',
      JSON.stringify(f.query.split(' ')));
  }
  return {where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', values};
}

function searchPlan(db, filters, sort, now, indexedQuery) {
  const {where, values} = conditions(filters, now, indexedQuery);
  const order = sorts.get(sort);
  return {
    count: db.prepare(`SELECT count(*) AS total ${source} ${where}`).bind(...values),
    page: (limit, offset) => db.prepare(
      `SELECT p.record_json ${source} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`
    ).bind(...values, limit, offset),
  };
}

class SnapshotMismatch extends Error {}

function checkpoint(db) {
  return db.prepare('SELECT revision FROM sync_state WHERE id = 1');
}

function assertRevision(state, expected) {
  if (state.results[0]?.revision !== expected) throw new SnapshotMismatch();
}

async function* allMatches(plan, db, revision) {
  for (let offset = 0; ; offset += batchSize) {
    const query = plan.page(batchSize, offset);
    let results;
    if (revision) {
      const [state, batch] = await db.batch([checkpoint(db), query]);
      assertRevision(state, revision);
      results = batch.results;
    } else {
      ({results} = await query.all());
    }
    yield* results.map(row => JSON.parse(row.record_json));
    if (results.length < batchSize) return;
  }
}

export async function handleRequest(request, env, now = new Date()) {
  const url = new URL(request.url);
  if (url.pathname === '/internal/sync') return syncRequest(request, env);
  const headers = {'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'};
  const reply = (data, status = 200) => Response.json(data, {headers, status});
  if (request.method !== 'GET') return reply({error: 'Use GET.'}, 405);
  if (!['/api/papers', '/api/export.csv', '/api/university', '/api/semantic-papers', '/feed'].includes(url.pathname)) return reply({error: 'Not found.'}, 404);

  const revision = url.searchParams.get('revision');
  let filters, sort, page;
  try {
    filters = parseFilters(url);
    sort = url.searchParams.get('sort') ?? 'date_desc';
    page = Number(url.searchParams.get('page') ?? '1');
    if (revision !== null && !/^[a-f0-9]{40}$/.test(revision)) throw new Error();
    if (!sorts.has(sort) || !Number.isInteger(page) || page < 1 || page > 1000000) throw new Error();
  } catch {
    return reply({error: 'Invalid search parameters.'}, 400);
  }

  try {
    // Abort stale clients before expensive scans. The batch still checks for races.
    let indexedQuery = '';
    if (env.PFINDER_TRIGRAM_SEARCH === 'true' && filters.query &&
        (url.pathname === '/api/papers' || url.pathname === '/api/export.csv')) {
      const tokens = filters.query.split(' ').filter(token => /^[a-z0-9]{3,}$/.test(token));
      indexedQuery = [...new Set(tokens)].map(token => '"' + token + '"').join(' AND ');
    }
    if (indexedQuery) {
      // Stop after 513 hits. A broad match costs more to materialize and sort
      // than the existing scan. Check the snapshot in the same D1 round trip.
      const probe = await env.DB.prepare(`SELECT (SELECT revision FROM sync_state WHERE id = 1) AS revision,
        EXISTS(SELECT 1 FROM paper_search_trigram WHERE paper_search_trigram MATCH ?
               LIMIT 1 OFFSET 512) AS broad`).bind(indexedQuery).first();
      if (revision && probe.revision !== revision) throw new SnapshotMismatch();
      if (probe.broad) indexedQuery = '';
    } else if (revision && (await checkpoint(env.DB).first())?.revision !== revision) {
      throw new SnapshotMismatch();
    }
    if (url.pathname === '/api/semantic-papers') {
      // Hydrate only bounded, already-ranked IDs from the public archive.
      // The snapshot must match the static scope used by the client.
      let dois;
      try {
        dois = JSON.parse(url.searchParams.get('dois') || 'null');
        if (!revision || !Array.isArray(dois) || dois.length > 10 ||
            !dois.every(doi => typeof doi === 'string' && doi.startsWith('https://doi.org/') && doi.length <= 512)) throw new Error();
      } catch {
        return reply({error: 'Invalid paper IDs or revision.'}, 400);
      }
      const ids = [...new Set(dois.map(doi => doi.toLowerCase()))];
      const query = env.DB.prepare('SELECT record_json FROM papers WHERE doi IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(ids));
      const [state, result] = await env.DB.batch([checkpoint(env.DB), query]);
      assertRevision(state, revision);
      const papers = new Map(result.results.map(row => {
        const paper = JSON.parse(row.record_json);
        return [paper.doi.toLowerCase(), paper];
      }));
      return reply({papers: ids.filter(id => papers.has(id)).map(id => papers.get(id))});
    }
    if (url.pathname === '/api/university') {
      const {account:university, countries} = filters;
      if ((!university && !countries.length) || countries.length > 1) return reply({error:'Select one country or university.'}, 400);
      const queries = universityQueries(env.DB, filters);
      if (revision) queries.push(checkpoint(env.DB));
      const [published, discovered, fields, publishedFields, discoveredFields, state] = await env.DB.batch(queries);
      if (revision) assertRevision(state, revision);
      return reply({university, published:published.results, discovered:discovered.results, fields:fields.results,
        field_months:{published:publishedFields.results, discovered:discoveredFields.results}});
    }
    if (url.pathname === '/feed') {
      const earliest = new Date(now.getTime() - retentionDays * 86400000).toISOString().slice(0,10);
      const {where, values} = conditions({...filters,
        discovered_from: [filters.discovered_from || '', earliest].sort().pop()}, now);
      // renderFeed sorts the final list. Seek by rowid to avoid rescanning
      // previous pages even when thousands share a discovery timestamp.
      const feedSource = filters.query ? source : 'FROM papers p';
      const scan = env.DB.prepare(`SELECT p.rowid AS cursor, p.record_json ${feedSource}
        ${where} AND p.rowid > ? ORDER BY p.rowid LIMIT ?`);
      const papers = [];
      const cutoff = now.getTime() - retentionDays * 86400000;
      let cursor = 0;
      for (;;) {
        const {results} = await scan.bind(...values, cursor, batchSize).all();
        for (const item of results) {
          const row = JSON.parse(item.record_json);
          const discovered = Date.parse(row.discovered_at);
          if (discovered >= cutoff && discovered <= now.getTime()) papers.push(row);
          cursor = item.cursor;
        }
        if (results.length < batchSize) break;
      }
      url.search = '';
      url.searchParams.set('filters', JSON.stringify(filters));
      return new Response(renderFeed({papers}, filters, url, pagesUrl, now), {
        headers: {...headers, 'Content-Type': 'application/rss+xml; charset=utf-8'},
      });
    }
    const plan = searchPlan(env.DB, filters, sort, now, indexedQuery);
    if (url.pathname === '/api/export.csv') {
      const encoder = new TextEncoder();
      const matches = allMatches(plan, env.DB, revision);
      const first = await matches.next();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode([...csvLines(first.done ? [] : [first.value])].join('')));
        },
        async pull(controller) {
          const next = await matches.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode([...csvLines([next.value], false)].join('')));
        },
        cancel() { return matches.return(); },
      });
      return new Response(stream, {headers: {...headers, 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="pfinder-papers.csv"'}});
    }
    const queries = [plan.count, plan.page(pageSize, (page - 1) * pageSize)];
    if (revision) queries.push(checkpoint(env.DB));
    const [count, result, state] = await env.DB.batch(queries);
    if (revision) assertRevision(state, revision);
    return reply({total: count.results[0].total, page, page_size: pageSize,
      papers: result.results.map(row => JSON.parse(row.record_json))});
  } catch (error) {
    if (error instanceof SnapshotMismatch) return reply({error:'The requested snapshot is not synchronized.'}, 409);
    console.error('D1 query failed', error);
    return reply({error: 'The preview archive is temporarily unavailable.'}, 503);
  }
}

export default {fetch: (request, env) => handleRequest(request, env)};
