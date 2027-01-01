const $ = id => document.getElementById(id);
const esc = value => String(value || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function safeUrl(value) { try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) ? u.href : ''; } catch { return ''; } }
const csrf = document.querySelector('meta[name=csrf-token]').content;
let meta, page = 1, view = 'all', total = 0, searchVersion = 0, pageSize = 6, debounce, toastTimer;
let archivePromise;
let chartLibrary;
function loadChartLibrary() {
  chartLibrary ??= new Promise((resolve,reject) => {
    const script = document.createElement('script');
    script.src = $('pfinder-app').dataset.d3;
    script.onload = resolve;
    script.onerror = () => {
      script.remove();
      reject(new Error('Chart library unavailable.'));
    };
    document.head.append(script);
  }).catch(error => { chartLibrary = undefined; throw error; });
  return chartLibrary;
}
let discoveryWindow = {};
let paperScope;
let researcherPaperScope;
let detailTopic = '', topicPeriod = '';
let syncDashboardScope;
let ignoredCountries = [], ignoreProduct = false;
const defaultPeriod = $('dashboard-period').querySelector('option[selected]').value;
const monthKey = date => date.toISOString().slice(0,7);
const monthDate = key => new Date(key + '-01T00:00:00Z');
const monthOffset = (date, offset) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth()+offset, 1));
function lastMonths(length, today = new Date()) {
  return Array.from({length}, (_, index) => monthKey(monthOffset(today,index-length+1)));
}
function monthRange(first, last) {
  const end = monthOffset(monthDate(last),1);
  end.setUTCDate(0);
  return {from:first + '-01',to:end.toISOString().slice(0,10)};
}
function defaultPublicationRange() {
  const today = new Date();
  return monthRange(monthKey(monthOffset(today,1-Number(defaultPeriod))),monthKey(today));
}
let distributionPromise;
function archiveDistribution() {
  distributionPromise ??= fetch('data/dashboard.json', {cache:'no-cache',signal:AbortSignal.timeout(15000)})
    .then(response => {
      if (!response.ok) throw new Error('Archive distribution unavailable.');
      return response.json();
    }).catch(error => { distributionPromise = undefined; throw error; });
  return distributionPromise;
}
async function archive() {
  if(!archivePromise) archivePromise=fetch('data/papers.json',{cache:'no-cache'}).then(async response=>{
    if(!response.ok) throw new Error('The paper archive could not be loaded. Please try again.');
    return response.json();
  }).catch(error => { archivePromise = undefined; throw error; });
  return archivePromise;
}
const countryArchives = new Map();
function hasCountryArchive(filters) {
  return filters.countries?.length === 1 && meta.country_archives?.includes(filters.countries[0]);
}
const countryPageFiles = new Map();
function countryPageFile(code, file) {
  const url = `data/country-pages/${encodeURIComponent(meta.dataset_sha256)}/${encodeURIComponent(code)}/${file}.json`;
  if (!countryPageFiles.has(url)) {
    if (countryPageFiles.size >= 96) countryPageFiles.delete(countryPageFiles.keys().next().value);
    countryPageFiles.set(url, fetch(url, {signal:AbortSignal.timeout(10000)}).then(response => {
      if (!response.ok) throw new Error('Country page unavailable.');
      return response.json();
    }).catch(error => {
      countryPageFiles.delete(url);
      throw error;
    }));
  }
  return countryPageFiles.get(url);
}

async function countryPaperPage(filters, page) {
  const {countries, sort, view, from, to, rolling_days, ...selection} = filters;
  const all = !countries?.length && meta.monthly_pages;
  if ((!all && !hasCountryArchive(filters)) || sort !== 'date_desc' || view !== 'all' ||
      Object.values(selection).some(Boolean)) return null;
  const code = all ? '_all' : countries[0];
  const index = await countryPageFile(code, 'index');
  const window = publicationWindow(filters);
  let start = 0, total = 0;
  for (const [date, count] of index.days) {
    if (window.to && date > window.to) start += count;
    else if (!window.from || date >= window.from) total += count;
    else break;
  }
  const first = start + (page - 1) * 6;
  const last = Math.min(first + 6, start + total);
  const papers = index.first.slice(first, last);
  const chunkSize = index.chunk_size;
  if (last > Math.max(first, 6)) {
    const firstChunk = Math.floor((Math.max(first, 6) - 6) / chunkSize);
    const lastChunk = Math.floor((last - 7) / chunkSize);
    if (all && (!index.chunks.includes(firstChunk) || !index.chunks.includes(lastChunk))) return null;
    const chunks = await Promise.all(Array.from({length:lastChunk - firstChunk + 1},
      (_, i) => countryPageFile(code, firstChunk + i)));
    chunks.forEach((chunk, i) => {
      const offset = 6 + (firstChunk + i) * chunkSize;
      papers.push(...chunk.slice(Math.max(0, first - offset), last - offset));
    });
  }
  return {total, page, page_size:6, papers};
}

async function recentlyAddedPage(filters, page) {
  const {countries, sort, view, from, to, rolling_days, discovered_from, discovered_to, ...selection} = filters;
  if (!meta.recent_pages || sort !== 'seen_desc' || view !== 'all' ||
      discovered_from || discovered_to ||
      (countries?.length && !hasCountryArchive(filters)) ||
      Object.values(selection).some(Boolean)) return null;

  const code = countries?.[0] || '_all';
  const index = await countryPageFile(code, 'recent/index');
  const window = publicationWindow(filters);
  const includes = date => (!window.from || date >= window.from) && (!window.to || date <= window.to);
  const total = index.days.reduce((sum, [date, count]) => sum + (includes(date) ? count : 0), 0);
  const start = (page - 1) * 6;
  const needed = Math.max(0, Math.min(6, total - start));
  if (!needed) return {total, page, page_size:6, papers:[]};

  const positions = index.chunks.flatMap((dates, chunk) =>
    dates.flatMap((date, position) => includes(date) ? [{chunk, position}] : []));
  const requested = positions.slice(start, start + needed);
  // Older ranges and pages beyond the cached prefix use the complete search.
  if (requested.length < needed) return null;
  const chunks = new Map(await Promise.all([...new Set(requested.map(({chunk}) => chunk))]
    .map(async chunk => [chunk, await countryPageFile(code, `recent/${chunk}`)])));
  return {total, page, page_size:6, papers:requested.map(({chunk, position}) => chunks.get(chunk)[position])};
}

async function archiveRows(filters) {
  if (hasCountryArchive(filters) && !archivePromise) {
    const [code] = filters.countries;
    if (!countryArchives.has(code)) {
      countryArchives.set(code, fetch(`data/papers-${encodeURIComponent(code)}.json`, {cache:'no-cache'})
        .then(async response => {
          if (!response.ok) throw new Error('Country archive unavailable.');
          const data = await response.json();
          if (data.source_revision !== meta.source_revision || !Array.isArray(data.papers)) {
            throw new Error('Country archive version mismatch.');
          }
          return data.papers;
        }).catch(error => {
          countryArchives.delete(code);
          throw error;
        }));
    }
    try { return await countryArchives.get(code); } catch { /* Use the complete archive. */ }
  }
  return (await archive()).papers;
}
const {matching, paperPredicate, sortPapers, matchesProduct, fieldGroups, unclassified, recentPublicationWindow, publicationWindow, semanticConstraints, csvLines} = globalThis.PFinderFilters;
let semanticQuery = '', semanticRequest;
const searchWorker = 'https://pfinder-d1-preview.angeloyeo.workers.dev';
const localPreview = ['localhost','127.0.0.1','[::1]'].includes(location.hostname);

const exactProducts = ['MATLAB only','Simulink only','Both MATLAB and Simulink'];

async function searchResponse(path, filters, page) {
  if (meta.d1_search_enabled !== true) throw new Error('Use the Pages archive.');
  if (localPreview || archivePromise || (hasCountryArchive(filters) && !filters.query && path !== '/api/export.csv') || exactProducts.includes(filters.product)) throw new Error('Use the Pages archive.');
  const {sort, ...selection} = filters;
  const url = new URL(path, searchWorker);
  url.searchParams.set('filters', JSON.stringify(selection));
  url.searchParams.set('sort', sort);
  url.searchParams.set('revision', meta.d1_revision || meta.source_revision);
  if(page !== undefined) url.searchParams.set('page', String(page));
  const response = await fetch(url, {signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw new Error('Search service unavailable.');
  return response;
}

// Reuse only the latest local result. Archive arrays are immutable for this page.
let localResult;
async function localMatches(rows, filters, version) {
  const {query, first, corresponding, ...scope} = filters;
  const today = new Date();
  const key = JSON.stringify([scope, today.toISOString().slice(0,10)]);
  const term = (query || '').trim().toLowerCase();
  const previous = localResult;
  if (version !== searchVersion) return [];
  // Extending the final token or adding tokens can only narrow an AND search.
  const refine = previous?.rows === rows && previous.key === key && term.startsWith(previous.term) &&
    (!previous.first || first) && (!previous.corresponding || corresponding);
  const sameQuery = refine && term === previous.term;
  if (sameQuery && first === previous.first && corresponding === previous.corresponding) return previous.matches;

  const candidates = refine ? previous.matches : rows;
  const accepts = paperPredicate(sameQuery ? {...filters,query:''} : filters,today);
  const matches = [];
  let deadline = performance.now() + 10;
  for (let i = 0; i < candidates.length; i++) {
    if (accepts(candidates[i])) matches.push(candidates[i]);
    if (i % 512 === 511 && performance.now() >= deadline) {
      // Give input, painting and ongoing animations time during a large scan.
      if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve,0));
      if (version !== searchVersion) return [];
      deadline = performance.now() + 10;
    }
  }
  if (!refine) sortPapers(matches,filters);
  localResult = {rows,key,term,first,corresponding,matches};
  return matches;
}

// Topic indexes are already in descending publication date and DOI order.
const filterIndexes = new Map(), textIndexes = new Map();
function topicIndex(key) {
  const topicIndexes = key.startsWith('text-') ? textIndexes : filterIndexes;
  if (!topicIndexes.has(key)) {
    const url = `data/research-topics/${encodeURIComponent(meta.source_revision)}/papers/${key}.bin`;
    const request = fetch(url, {cache:'force-cache', signal:AbortSignal.timeout(60000), priority:'high'}).then(response => {
      if (!response.ok) throw new Error('Topic index unavailable.');
      return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).json();
    });
    topicIndexes.set(key, request);
    request.catch(() => {
      if (topicIndexes.get(key) === request) topicIndexes.delete(key);
    });
    if (topicIndexes.size > (topicIndexes === textIndexes ? 6 : 4)) topicIndexes.delete(topicIndexes.keys().next().value);
  }
  return topicIndexes.get(key);
}

async function topicPaper([code, position]) {
  if (!code) return position; // Papers outside the supported country archives are inline.
  if (position < 6) return (await countryPageFile(code, 'index')).first[position];
  const offset = position - 6;
  const chunk = await countryPageFile(code, Math.floor(offset / meta.topic_page_size));
  return chunk[offset % meta.topic_page_size];
}

// Bound concurrent downloads for search blocks and multi-page exports.
async function mapLimited(items, run, version) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      if (version !== undefined && version !== searchVersion) throw new Error('Search superseded');
      const i = next++;
      results[i] = await run(items[i]);
    }
  }
  await Promise.all(Array.from({length:Math.min(6,items.length)}, worker));
  return results;
}

function scopeIndexKey(filters) {
  const account = filters.account || filters.researcherGroup?.account;
  if (account) return 'university-' + (meta.universities.indexOf(account) % meta.university_buckets);
  if (hasCountryArchive(filters)) return 'country-' + filters.countries[0];
  return 'all';
}

let lastIndexedSearch;
async function indexedMatches(filters, version) {
  const group = filters.researcherGroup;
  const fields = [...meta.fields, unclassified];
  const field = fields.indexOf(filters.topic || group?.topic);
  const account = filters.account || group?.account;
  const university = meta.universities.indexOf(account);
  const groupUniversity = group?.account ? meta.universities.indexOf(group.account) : -1;
  if ((account && university < 0) || (filters.detailTopic && !/^T[0-9]+$/.test(filters.detailTopic)))
    return {matches:[]};
  const key = filters.detailTopic || (group?.dois ? 'network' :
    field >= 0 && !account ? 'field-' + field : scopeIndexKey(filters));
  const cacheKey = JSON.stringify([filters,publicationWindow(filters)]);
  if (lastIndexedSearch?.key === cacheKey && lastIndexedSearch.group === group) return lastIndexedSearch;
  const index = await topicIndex(key);
  const accepts = paperPredicate({...filters, query:'', topic:'', account:''});
  let matches = index.rows.filter(([, , publication_date, products, countries, ids, universities,
      first_author_countries, corresponding_author_countries, discovered_at, , , doi, , , matlab_releases]) =>
    (!filters.topicPeriod || publication_date.startsWith(filters.topicPeriod)) &&
    (!(filters.topic || group?.topic) || ids.includes(field)) &&
    (!group?.topic || ids.includes(fields.indexOf(group.topic))) &&
    (!account || universities.includes(university)) &&
    (!group?.account || universities.includes(groupUniversity)) &&
    (!group?.dois || group.dois.has(doi.toLowerCase())) &&
    accepts({publication_date, products, countries, first_author_countries, corresponding_author_countries,
      discovered_at, matlab_releases}));
  const tokens = filters.query?.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens?.length) {
    const blocks = new Map();
    for (const ref of matches) {
      const block = Math.floor(ref[13] / meta.text_block);
      if (!blocks.has(block)) blocks.set(block, []);
      blocks.get(block).push(ref);
    }
    // Publication order makes date-limited searches touch only intersecting blocks.
    matches = (await mapLimited([...blocks], async ([block,refs]) => {
      if (refs.length <= 2) {
        const papers = await Promise.all(refs.map(topicPaper));
        const test = paperPredicate({query:filters.query});
        return refs.filter((_, i) => test(papers[i]));
      }
      const text = await topicIndex('text-' + block);
      return refs.filter(ref => tokens.every(token => text[ref[13] % meta.text_block].includes(token)));
    }, version)).flat();
  }
  if (filters.sort === 'date_asc') matches.reverse();
  if (filters.sort === 'title' || filters.sort === 'seen_desc') {
    const rank = filters.sort === 'title' ? 10 : 11;
    matches.sort((a,b) => a[rank] - b[rank]);
  }
  return lastIndexedSearch = {matches, label:index.label, key:cacheKey, group};
}

async function topicPaperPage(filters, page, version) {
  const {matches,label} = await indexedMatches(filters,version);
  const papers = await mapLimited(matches.slice((page-1)*6, page*6), topicPaper, version);
  if (papers.some(row => !row)) throw new Error('Incomplete paper page.');
  return {total:matches.length, page, page_size:6, papers, topicLabel:label};
}

// Keep a few successful, revision-specific API pages for back/forward navigation.
const servicePages = new Map();
async function searchPapers(filters, requestedPage, version = searchVersion) {
  if (semanticQuery) {
    const result = await semanticPapers(filters, requestedPage);
    return {...result, page:requestedPage, page_size:6};
  }
  // If a legacy network has already loaded the archive, reuse that same snapshot.
  if (archivePromise && !filters.detailTopic && !filters.researcherGroup) {
    const rows = await localMatches((await archivePromise).papers, filters, version);
    return {total:rows.length, page:requestedPage, page_size:6,
      papers:rows.slice((requestedPage-1)*6, requestedPage*6)};
  }
  const group = filters.researcherGroup;
  const direct = group?.chunks?.length <= 8 && group.chunks.every(Number.isInteger);
  if (meta.text_block && (filters.detailTopic || (group ? !direct && !group.legacy : filters.topic && !filters.query))) {
    return topicPaperPage(filters, requestedPage, version);
  }
  if (filters.researcherGroup || filters.detailTopic) {
    const rows = await matchingScopedPapers(filters,version);
    return {total:rows.length, page:requestedPage, page_size:6,
      papers:rows.slice((requestedPage-1)*6, requestedPage*6)};
  }
  const {sort, view, from, to, ...selection} = filters;
  if (requestedPage === 1 && sort === 'date_desc' && view === 'all' && meta.first_page &&
      Object.values(selection).every(value => !value || (Array.isArray(value) && value.length === 0))) {
    if (!from && !to) return {total:meta.total, page:1, page_size:6, papers:meta.first_page};
    const defaults = defaultPublicationRange();
    if (from === defaults.from && to === defaults.to) {
      // Use the same monthly totals as the chart so the landing page can skip the full archive.
      const data = await archiveDistribution().catch(() => null);
      if (data) {
        const first = from.slice(0,7), last = to.slice(0,7);
        const total = data.published.reduce((sum,row) => sum+(row.month >= first && row.month <= last ? row.papers : 0),0);
        const papers = meta.first_page.filter(row => row.publication_date >= from && row.publication_date <= to);
        if (papers.length === Math.min(6,total)) return {total,page:1,page_size:6,papers};
      }
    }
  }
  const recentPage = await recentlyAddedPage(filters, requestedPage).catch(() => null);
  if (recentPage) return recentPage;
  const countryPage = await countryPaperPage(filters, requestedPage).catch(() => null);
  if (countryPage) return countryPage;
  try {
    const key = JSON.stringify([meta.d1_revision || meta.source_revision, filters, requestedPage,
      new Date().toISOString().slice(0,10)]);
    if (servicePages.has(key)) return servicePages.get(key);
    const response = await searchResponse('/api/papers', filters, requestedPage);
    const result = await response.json();
    if (servicePages.size >= 8) servicePages.delete(servicePages.keys().next().value);
    servicePages.set(key,result);
    return result;
  } catch {
    if (version !== searchVersion) throw new Error('Search superseded');
    if (meta.text_block) return topicPaperPage(filters,requestedPage,version);
    const rows = await localMatches(await archiveRows(filters), filters, version);
    return {total:rows.length, page:requestedPage, page_size:6,
      papers:rows.slice((requestedPage-1)*6, requestedPage*6)};
  }
}

async function searchMetadata() {
  try {
    const response = await fetch('data/metadata.json', {cache:'no-cache'});
    if(!response.ok) throw new Error('Search metadata unavailable.');
    return await response.json();
  } catch {
    throw new Error('Search metadata unavailable. Please reload.');
  }
}

async function exportPapers(filters) {
  if (semanticQuery) {
    const {papers} = await semanticPapers(semanticConstraints(filters,meta.countries));
    return new Blob([...csvLines(papers)], {type:'text/csv;charset=utf-8'});
  }
  if (meta.text_block && (filters.researcherGroup || filters.detailTopic)) return indexedExport(filters);
  if (filters.researcherGroup || filters.detailTopic) {
    return new Blob([...csvLines(await matchingScopedPapers(filters))], {type:'text/csv;charset=utf-8'});
  }
  try {
    const response = await searchResponse('/api/export.csv', filters);
    return await response.blob();
  } catch {
    if (meta.text_block) return indexedExport(filters);
    const rows = matching(await archiveRows(filters), filters);
    return new Blob([...csvLines(rows)], {type:'text/csv;charset=utf-8'});
  }
}

async function indexedExport(filters) {
  const {matches} = await indexedMatches(filters);
  // Visit each source chunk once, even when the export is sorted by title.
  const groups = new Map();
  matches.forEach(([code,position], i) => {
    const key = code ? code + '/' + Math.floor((position-6)/meta.topic_page_size) : 'inline';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  const lines = [...csvLines([])];
  await mapLimited([...groups.values()], async indices => {
    for (const i of indices) {
      const paper = await topicPaper(matches[i]);
      lines[i+1] = csvLines([paper],false).next().value;
    }
  });
  return new Blob(lines, {type:'text/csv;charset=utf-8'});
}

let semanticScopePromise;
async function semanticScope() {
  if (!semanticScopePromise) semanticScopePromise = fetch('data/semantic-scope.json', {
    cache:'no-cache', signal:AbortSignal.timeout(15000),
  }).then(async response => {
    if (!response.ok) throw new Error('Semantic scope unavailable.');
    const scope = await response.json();
    if (scope.source_revision !== meta.source_revision || !Array.isArray(scope.papers)) throw new Error('Semantic scope mismatch.');
    return scope.papers;
  }).catch(error => { semanticScopePromise = undefined; throw error; });
  return semanticScopePromise;
}
async function hydrateSemanticPapers(ids) {
  const papers = [];
  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10);
    const url = new URL('/api/semantic-papers', searchWorker);
    url.searchParams.set('revision', meta.source_revision);
    url.searchParams.set('dois', JSON.stringify(batch));
    const response = await fetch(url, {signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error('Semantic paper details unavailable.');
    const result = await response.json();
    if (!Array.isArray(result.papers) || result.papers.length !== batch.length ||
        result.papers.some((paper, index) => paper.doi.toLowerCase() !== batch[index])) {
      throw new Error('Semantic paper details mismatch.');
    }
    papers.push(...result.papers);
  }
  return papers;
}

async function semanticPapers(filters, page) {
  if (localPreview) throw new Error('Natural language search is available on the published PFinder site.');
  if (filters.conflicts?.length) {
    throw new Error(`Your search conflicts with the selected ${filters.conflicts.join(' and ')} filter. Change the filter in Prospect your account or edit your search.`);
  }
  const selection = {...filters, query:''};
  let compact = false;
  let rows;
  if (meta.text_block) {
    const {matches} = await indexedMatches(selection);
    rows = matches.map(ref => ({countries:ref[4], doi:ref[12], ref}));
  } else if (filters.researcherGroup || filters.detailTopic) {
    rows = await matchingScopedPapers(selection);
  } else if (meta.d1_search_enabled === true && !archivePromise) {
    try {
      // Sort order is irrelevant for the sets below; relevance order comes
      // from Vectorize, and the compact scope intentionally omits titles.
      rows = matching(await semanticScope(), {...selection, sort:'date_desc'});
      compact = true;
    } catch {
      rows = matching(await archiveRows(selection), selection);
    }
  } else {
    rows = matching(await archiveRows(selection), selection);
  }
  if (!rows.length) return {total:0, papers:[]};
  const countrySets = filters.countries.length
    ? [...new Set(rows.map(row=>[...row.countries].sort().join(',')))].sort()
    : [];
  const body = JSON.stringify({query:filters.query, product:exactProducts.includes(filters.product) ? '' : filters.product,
    ...publicationWindow(filters), countrySets:countrySets.length <= 512 && JSON.stringify(countrySets).length <= 9000
      ? countrySets : []});
  if (semanticRequest?.body !== body) {
    const promise = fetch(new URL('/search',meta.semantic_url), {
      method:'POST', headers:{'Content-Type':'application/json'}, body,
      signal:AbortSignal.timeout(15000),
    }).then(async response=>{
      const result = await response.json();
      if (!response.ok || !Array.isArray(result.matches)) {
        throw new Error(result.error || 'Natural language search is temporarily unavailable.');
      }
      return result.matches;
    }).catch(error=>{
      if (semanticRequest?.promise === promise) semanticRequest = undefined;
      throw error;
    });
    semanticRequest = {body,promise};
  }
  const matches = [...new Set(await semanticRequest.promise)];
  const eligible = new Map(rows.map(row => [row.doi.toLowerCase(),row]));
  const ids = matches.filter(doi => eligible.has(doi));
  const forPage = ranked => page === undefined ? ranked : ranked.slice((page-1)*6, page*6);
  if (meta.text_block) return {total:ids.length, papers:await mapLimited(forPage(ids), id => topicPaper(eligible.get(id).ref))};
  if (compact) {
    try {
      return {total:ids.length, papers:await hydrateSemanticPapers(forPage(ids))};
    } catch {
      // Older or unsynchronized D1 deployments retain the existing path.
      const full = new Map(matching(await archiveRows(selection), selection).map(row => [row.doi.toLowerCase(), row]));
      const ranked = matches.filter(doi => full.has(doi));
      return {total:ranked.length, papers:forPage(ranked).map(doi => full.get(doi))};
    }
  }
  return {total:ids.length, papers:forPage(ids).map(doi=>eligible.get(doi))};
}

const networkPaperFiles = new Map();
function networkPaperFile(revision, chunk) {
  const url = `data/researcher-networks/${encodeURIComponent(revision)}/papers/${chunk}.json`;
  if (!networkPaperFiles.has(url)) {
    const request = fetch(url, {priority:'high', signal:AbortSignal.timeout(10000)})
      .then(response => {
        if (!response.ok) throw new Error('Researcher papers unavailable.');
        return response.json();
      });
    networkPaperFiles.set(url, request);
    request.catch(() => {
      if (networkPaperFiles.get(url) === request) networkPaperFiles.delete(url);
    });
    if (networkPaperFiles.size > 64) networkPaperFiles.delete(networkPaperFiles.keys().next().value);
  }
  return networkPaperFiles.get(url);
}

async function scopedArchive(group) {
  const revision = meta.researcher_networks?.revision;
  if (!revision || !group?.chunks?.every(Number.isInteger)) return archive();
  try {
    const batches = await Promise.all(group.chunks.map(chunk => networkPaperFile(revision,chunk)));
    const papers = batches.flat().filter(([, row]) => group.dois.has(row.doi.toLowerCase()))
      .sort(([a],[b]) => a-b).map(([, row]) => row);
    if (papers.length === group.dois.size) return {papers};
  } catch { /* Missing files during deployment use the original search path. */ }
  if (meta.text_block) {
    const {matches} = await indexedMatches({researcherGroup:group});
    return {papers:await mapLimited(matches, topicPaper)};
  }
  return archive();
}

let lastScope;
async function matchingScopedPapers(filters, version) {
  const {account,topic,dois} = filters.researcherGroup || {};
  const {researcherGroup, detailTopic, topicPeriod} = filters;
  // A group can contain a Set of DOIs. Compare its identity, never its JSON encoding.
  if (lastScope && lastScope.researcherGroup === researcherGroup &&
      lastScope.detailTopic === detailTopic && lastScope.topicPeriod === topicPeriod) {
    return version === undefined ? matching(lastScope.rows,filters) : localMatches(lastScope.rows,filters,version);
  }
  const [data, topicData] = await Promise.all([
    scopedArchive(filters.researcherGroup), filters.detailTopic ? loadResearchTopicArchive() : null,
  ]);
  if (version !== undefined && version !== searchVersion) return [];
  const topicDois = topicData && new Set(topicData.papers
    .filter(paper => paper.topics.includes(filters.detailTopic) && paper.date.startsWith(filters.topicPeriod || ''))
    .map(paper => paper.doi.toLowerCase()));
  const rows = data.papers.filter(row =>
    (!account || row.universities.includes(account)) &&
    (!topic || fieldGroups(row.fields).includes(topic)) &&
    (!dois || dois.has(row.doi.toLowerCase())) &&
    (!topicDois || topicDois.has(row.doi.toLowerCase())));
  lastScope = {researcherGroup,detailTopic,topicPeriod,rows};
  return version === undefined ? matching(rows,filters) : localMatches(rows,filters,version);
}

function toast(message) { $('toast').textContent = message; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer=setTimeout(()=>$('toast').classList.remove('show'),5000); }
const paperDateFormat = new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'UTC'});
function formatDate(value) {
  if(!value) return '';
  return paperDateFormat.format(new Date(value+'T00:00:00Z'));
}

let selectedReleases = [];
let releaseOptions = [];

function releaseLabel(releases = []) {
  if (!releases.length) return '';
  const first = releases[0], last = releases.at(-1);
  if (first === last) return first;
  const span = releaseOptions.indexOf(last) - releaseOptions.indexOf(first) + 1;
  return span === releases.length ? `${first}–${last}` : releases.join(', ');
}

function showReleaseEndpoints(first, last, active) {
  const highest = Math.max(1, releaseOptions.length - 1);
  const track = $('release-min').parentElement;
  track.classList.toggle('active', active);
  track.style.setProperty('--release-start', `${100 * first / highest}%`);
  track.style.setProperty('--release-end', `${100 * last / highest}%`);
  for (const [slider, select, index] of [
    ['release-min', 'release-from', first], ['release-max', 'release-through', last],
  ]) {
    $(slider).value = $(select).value = String(index);
    $(slider).setAttribute('aria-valuetext', releaseOptions[index] || '');
  }
}

function updateReleaseControls() {
  const first = selectedReleases.length ? releaseOptions.indexOf(selectedReleases[0]) : 0;
  const last = selectedReleases.length ? releaseOptions.indexOf(selectedReleases.at(-1)) : releaseOptions.length - 1;
  showReleaseEndpoints(first, Math.max(0, last), Boolean(selectedReleases.length));
  $('release-count').textContent = selectedReleases.length ? ` (${releaseLabel(selectedReleases)})` : '';
  $('release-all').disabled = selectedReleases.length === releaseOptions.length;
  $('release-clear').disabled = selectedReleases.length === 0;
}

function initReleaseFilter() {
  const dropdown = $('release-filter');
  releaseOptions = [...(meta.matlab_releases || [])].sort();
  dropdown.hidden = !releaseOptions.length;
  const lower = $('release-min'), upper = $('release-max');
  const from = $('release-from'), through = $('release-through');
  lower.max = upper.max = Math.max(0, releaseOptions.length - 1);
  for (const select of [from, through]) {
    releaseOptions.forEach((release, index) => select.add(new Option(release, index)));
  }
  const apply = releases => {
    selectedReleases = releases;
    updateReleaseControls();
    changed();
  };
  const commit = () => apply(releaseOptions.slice(Number(lower.value), Number(upper.value) + 1));
  for (const slider of [lower, upper]) {
    slider.addEventListener('input', () => {
      const first = Number(lower.value), last = Number(upper.value);
      if (slider === lower) showReleaseEndpoints(Math.min(first, last), last, true);
      else showReleaseEndpoints(first, Math.max(first, last), true);
    });
    slider.addEventListener('change', commit);
  }
  from.addEventListener('change', () => {
    const first = Number(from.value);
    showReleaseEndpoints(first, Math.max(first, Number(upper.value)), true);
    commit();
  });
  through.addEventListener('change', () => {
    const last = Number(through.value);
    showReleaseEndpoints(Math.min(last, Number(lower.value)), last, true);
    commit();
  });
  $('release-all').addEventListener('click', () => apply(releaseOptions));
  $('release-clear').addEventListener('click', () => apply([]));
  dropdown.addEventListener('keydown', event => {
    if (event.key === 'Escape' && dropdown.open) {
      dropdown.open = false;
      dropdown.querySelector('summary').focus();
    }
  });
}

function filters() {
  return {...paperScope, ...discoveryWindow, topic:paperScope.topic || researcherPaperScope?.topic || '',
    ...(selectedReleases.length ? {matlab_releases:selectedReleases} : {}),
    ...(detailTopic ? {detailTopic,topicPeriod} : {}),
    ...(semanticQuery ? {ignoredCountries,ignoreProduct} : {}),
    researcherGroup:researcherPaperScope, query:$('semantic-mode').checked ? semanticQuery : $('query').value, first:$('first').checked,
    corresponding:$('corresponding').checked, sort:$('sort').value, view};
}
function countryName(code) { return meta.countries.find(c=>c.code===code)?.name || code; }
function summary(f) {
  const values = [f.countries.length ? f.countries.map(countryName).join(', ') : 'All countries in the list', f.topic || 'All application areas'];
  if(f.product) values.push(f.product);
  if(f.matlab_releases?.length) values.push(`MATLAB ${releaseLabel(f.matlab_releases)}`);
  if(f.account) values.push(f.account);
  if(f.query) values.push(`Search: ${f.query}`);
  if(f.from || f.to) values.push(`Publication dates: ${f.from || 'any'} to ${f.to || 'any'}`);
  if(f.discovered_from || f.discovered_to) values.push(`Discovered ${f.discovered_from || 'any'} to ${f.discovered_to || 'any'}`);
  if(f.rolling_days) values.push(`Rolling publication window: last ${f.rolling_days} days`);
  if(f.first) values.push('First author in selected countries');
  if(f.corresponding) values.push('Corresponding author in selected countries');
  values.push(f.view==='recent' ? 'Published in the last 3 months' : 'All archived papers');
  return values.join(' · ');
}
function contactBlock(row) {
  const contacts=row.corresponding_authors || [];
  const names=[...new Set([...(row.corresponding_names || []),...contacts.map(c=>c.name).filter(Boolean)])];
  if(!names.length) return '<div class="correspondence"><h3>Corresponding author</h3><div class="contact"><span class="unavailable">No corresponding-author contact details available in the archived sources.</span></div></div>';
  const lines=names.map(name=>{
    const owned=contacts.filter(c=>c.name===name && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(c.email));
    if(!owned.length) return `<div class="contact"><strong>${esc(name)}</strong><span class="unavailable">No email available in the archived sources</span></div>`;
    return owned.map(c=>{const source=safeUrl(c.source_url); return `<div class="contact"><strong>${esc(name)}</strong><a href="mailto:${encodeURIComponent(c.email)}">${esc(c.email)}</a>${source?`<a class="contact-source" href="${esc(source)}" target="_blank" rel="noopener noreferrer">Email source ↗</a>`:''}</div>`;}).join('');
  }).join('');
  return `<div class="correspondence"><h3>Corresponding ${names.length>1?'authors':'author'}</h3>${lines}</div>`;
}
function mentionBlock(quote) {
  if (!quote?.trim()) return '';
  const keywords = /\b(?:MATLAB|Simulink|MathWorks|Simscape|Stateflow)(?=\b|R?\d|TM\b)/gi;
  const highlighted = esc(quote).replace(keywords, '<mark>$&</mark>');
  return `<details class="paper-mention"><summary>How is MATLAB/Simulink mentioned? (click to expand)</summary><blockquote>${highlighted}</blockquote></details>`;
}
function card(row, index) {
  const doi=safeUrl(row.doi);
  const evidence=(row.evidence_urls || []).map(safeUrl).filter(Boolean);
  const correspondence=contactBlock(row);
  const notice = /^\s*\[?(?:retracted|retraction|withdrawn)\b/i.test(row.title)
    ? '<strong class="paper-notice">Retraction or withdrawal indicated in title</strong>'
    : /^\s*(?:corrigendum|erratum|correction)\b/i.test(row.title)
      ? '<strong class="paper-notice">Correction notice</strong>' : '';
  const discoveryCredit = row.source?.startsWith('Discovered via Softcite Extractions')
    ? '<br>Discovery data: <a href="https://doi.org/10.5281/zenodo.18273457" target="_blank" rel="noopener noreferrer">Softcite Extractions</a> (Howison, Lopez, Karthik, Beason &amp; Pulsakar; <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>). DOI and product candidates filtered by PFinder.'
    : '';

  return `<article class="paper"><div class="paper-top"><div>${notice}<h2 class="paper-title">${doi?`<a href="${esc(doi)}" target="_blank" rel="noopener noreferrer">${esc(row.title)}</a>`:esc(row.title)}</h2><div class="paper-meta">${esc(formatDate(row.publication_date))} · ${esc(row.journal || 'Journal unavailable')}</div></div><span class="paper-number">${String(index).padStart(2,'0')}</span></div><div class="paper-chips">${(row.products || []).map(p=>`<span class="chip product">${esc(p)}</span>`).join('')}${(row.matlab_releases || []).map(release=>`<span class="chip product">MATLAB ${esc(release)}</span>`).join('')}${(row.fields || []).map(p=>`<span class="chip">${esc(p)}</span>`).join('')}${(row.countries || []).map(p=>`<span class="chip">${esc(countryName(p))}</span>`).join('')}</div><div class="universities">${esc((row.universities || []).join(' · '))}</div><p class="authors">${esc((row.authors || []).join(', '))}</p>${correspondence}${mentionBlock(row.quotes)}<div class="paper-links">${doi?`<a href="${esc(doi)}" target="_blank" rel="noopener noreferrer">Read paper ↗</a>`:''}${evidence.length?`<a href="${esc(evidence[0])}" target="_blank" rel="noopener noreferrer">View source excerpt ↗</a>`:''}</div><details><summary>Affiliations & source details</summary><p>${esc(row.affiliations)}<br><br>Source accessed: ${esc(row.checked_date)} · ${esc(row.source)}${discoveryCredit}<br>First-author university countries: ${esc((row.first_author_countries || []).map(countryName).join(', ') || 'Not established')}<br>Corresponding-author university countries: ${esc((row.corresponding_author_countries || []).map(countryName).join(', ') || 'Not established')}</p></details></article>`;
}
function showAppliedFilters(f, selection) {
  const inferred = [
    ...(!f.countries.length ? selection.countries.map(code=>[`Country · ${countryName(code)}`,'inferredCountry',code]) : []),
    ...(!f.product && selection.product ? [[`Product · ${selection.product}`,'inferredProduct']] : []),
  ];
  const labels = [
    ...f.countries.map(code=>[countryName(code), 'country', code]),
    [f.matlab_releases?.length ? `MATLAB ${releaseLabel(f.matlab_releases)}` : '', 'matlabRelease'],
    [f.account, 'account'], [paperScope.topic, 'topic'], [f.product, 'product'],
    [f.researcherGroup?.label, 'researcherGroup'],
    [f.detailTopic ? topicLabel : '', 'detailTopic'],
    [f.topicPeriod, 'topicPeriod'],
    [
    f.from && f.to ? `Published ${formatDate(f.from)} to ${formatDate(f.to)}`
      : f.from ? `Published from ${formatDate(f.from)}` : f.to ? `Published through ${formatDate(f.to)}` : '',
    'period'],
    [f.rolling_days ? `Last ${f.rolling_days} days` : '', 'rolling_days'],
    [f.view === 'recent' ? 'Published in the last 3 months' : '', 'view'],
    [f.discovered_from || f.discovered_to
      ? `Added ${formatDate(f.discovered_from) || 'any date'} to ${formatDate(f.discovered_to) || 'any date'}` : '', 'discovery'],
    [f.query ? `Search: ${f.query}` : '', 'query'],
    [f.first ? 'First author' : '', 'first'],
    [f.corresponding ? 'Corresponding author' : '', 'corresponding'],
  ].filter(([label])=>Boolean(label));
  const applied = $('applied-filters');
  const focusedLabel = applied.contains(document.activeElement) && document.activeElement.getAttribute('aria-label');
  const chip = ([label,key,value])=>{
    const item = document.createElement('span');
    const text = document.createElement('bdi');
    text.textContent = label;
    item.append(text);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${label} filter`);
    remove.textContent = '×';
    remove.addEventListener('click', ()=>{
      const index = [...applied.querySelectorAll('button')].indexOf(remove);
      removeFilter(key, value);
      const next = filters();
      showAppliedFilters(next, semanticQuery ? semanticConstraints(next,meta.countries) : next);
      const buttons = applied.querySelectorAll('button');
      (buttons[Math.min(index, buttons.length - 1)] || $('share-filters')).focus();
    });
    item.className = 'removable-filter';
    item.append(remove);
    return item;
  };
  applied.replaceChildren(...labels.map(chip));
  if (inferred.length) {
    const group = document.createElement('div');
    group.className = 'inferred-filters';
    const heading = document.createElement('strong');
    heading.textContent = 'Filters from your search';
    group.append(heading, ...inferred.map(chip));
    applied.append(group);
  }
  applied.hidden = !labels.length && !inferred.length;
  if (focusedLabel) [...applied.querySelectorAll('button')]
    .find(button=>button.getAttribute('aria-label') === focusedLabel)?.focus({preventScroll:true});
}

let topicLabel = '';
function removeFilter(key, value) {
  if (key === 'country') paperScope.countries = paperScope.countries.filter(code=>code!==value);
  else if (key === 'matlabRelease') {
    selectedReleases = [];
    updateReleaseControls();
  }
  else if (key === 'period') paperScope.from = paperScope.to = '';
  else if (key === 'query') {
    $('query').value = semanticQuery = '';
    ignoredCountries = [];
    ignoreProduct = false;
  }
  else if (key === 'inferredCountry') ignoredCountries = [...ignoredCountries,value];
  else if (key === 'inferredProduct') ignoreProduct = true;
  else if (key === 'view') view = 'all';
  else if (key === 'discovery') setDiscoveryWindow();
  else if (key === 'researcherGroup') researcherPaperScope = undefined;
  else if (key === 'topicPeriod') topicPeriod = '';
  else if (key !== 'detailTopic') {
    if (key === 'first' || key === 'corresponding') $(key).checked = false;
    else paperScope[key] = key === 'rolling_days' ? 0 : '';
  }
  if (key === 'topic' || key === 'detailTopic') detailTopic = topicPeriod = '';
  syncDashboardScope?.(key);
  changed(0);
}

async function search() {
  const version=++searchVersion;
  updatePagination(false);
  $('search-error').hidden=true;
  $('result-count').textContent='Finding papers…';
  try {
    const f=filters();
    if(f.from && f.to && f.from>f.to) throw new Error('Publication date from must be on or before publication date to.');
    const selection=semanticQuery ? semanticConstraints(f,meta.countries) : f;
    const result=await searchPapers(selection,page);
    let label = result.topicLabel;
    if (f.detailTopic && label == null) {
      label = meta.text_block ? (await topicIndex(f.detailTopic)).label
        : (await loadResearchTopicArchive()).catalog[f.detailTopic]?.name;
    }
    if(version!==searchVersion) return;
    topicLabel = label || f.detailTopic;
    showAppliedFilters(f,selection);
    total=result.total; pageSize=result.page_size;
    updateRss(f);
    $('papers').innerHTML=result.papers.map((row,i)=>card(row,(page-1)*pageSize+i+1)).join('');
    $('empty').hidden=total>0;
    $('result-count').textContent=semanticQuery
      ? `${total.toLocaleString()} ${total===1?'paper':'papers'} ranked by relevance`
      : `${total.toLocaleString()} ${total===1?'paper':'papers'} in this view`;
    $('view-description').hidden = view !== 'recent';
    $('view-description').textContent = view === 'recent' ? 'Published '+formatDate(recentPublicationWindow().from)+' to '+formatDate(recentPublicationWindow().to) : '';
    updatePagination(true);
    const {researcherGroup, ...savedFilters} = f;
    try {sessionStorage.setItem('pfinder-filters',JSON.stringify({...savedFilters, semantic:$('semantic-mode').checked}));} catch {}
  } catch(error) {
    if(version!==searchVersion) return;
    $('rss-updates').disabled=true;
    $('search-error').textContent=error.message;
    $('search-error').hidden=false;
    showAppliedFilters(filters(), {countries:[],product:''});
    $('result-count').textContent='Search could not be completed';
    $('papers').innerHTML=''; $('empty').hidden=true;
  }
}

function updatePagination(ready) {
  for (const suffix of ['', '-top']) {
    $(`page-info${suffix}`).textContent = ready ? `Page ${page} of ${Math.max(1,Math.ceil(total/pageSize))}` : '';
    $(`previous${suffix}`).disabled = !ready || page <= 1;
    $(`next${suffix}`).disabled = !ready || page * pageSize >= total;
  }
}
function updateRss(f) {
  if(f.from && f.to && f.from>f.to) throw new Error('Publication date from must be on or before publication date to.');
  $('rss-updates').disabled=!meta.rss_url || Boolean(semanticQuery || f.detailTopic || exactProducts.includes(f.product));
  if(!meta.rss_url || semanticQuery || f.detailTopic || exactProducts.includes(f.product)) return;
  const {sort, researcherGroup, detailTopic, topicPeriod, ...subscription}=f;
  const url=new URL('/feed',meta.rss_url);
  url.searchParams.set('filters',JSON.stringify(subscription));
  $('rss-url').value=url.href;
  $('rss-summary').textContent=summary(f);
  $('rss-open').href=url.href;
  $('rss-date-note').hidden=!f.to;
}
function changed(delay = 0) { page=1; searchVersion++; clearTimeout(debounce); debounce=setTimeout(search,typeof delay === 'number' ? delay : 0); }
function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}

function setDiscoveryWindow(from, to) {
  from = validDate(from) ? from : '';
  to = validDate(to) ? to : '';
  discoveryWindow = {};
  if(from) discoveryWindow.discovered_from = from;
  if(to) discoveryWindow.discovered_to = to;
}
function restore(f) {
  setDiscoveryWindow(f.discovered_from, f.discovered_to);
  selectedReleases = releaseOptions
    .filter(release => Array.isArray(f.matlab_releases) && f.matlab_releases.includes(release));
  updateReleaseControls();
  const text = key => typeof f[key] === 'string' ? f[key] : '';
  detailTopic = /^T\d+$/i.test(text('detailTopic')) ? text('detailTopic') : '';
  topicPeriod = detailTopic && /^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/.test(text('topicPeriod')) ? text('topicPeriod') : '';
  const group = f.researcherGroup;
  researcherPaperScope = group && typeof group.label === 'string' ? {
    label:group.label,
    account:typeof group.account === 'string' ? group.account : '',
    topic:typeof group.topic === 'string' ? group.topic : '',
    dois:Array.isArray(group.dois) ? new Set(group.dois.filter(doi=>typeof doi === 'string')) : undefined,
  } : undefined;
  const hasPeriod = 'from' in f || 'to' in f || f.rolling_days || ['recent','latest'].includes(f.view);
  paperScope = {
    countries:[...new Set((Array.isArray(f.countries) ? f.countries : []).filter(code => meta.countries.some(item => item.code === code)))].sort(),
    account:text('account'), topic:text('topic'), product:text('product'),
    ...(hasPeriod ? {from:validDate(f.from) ? f.from : '', to:validDate(f.to) ? f.to : ''} : defaultPublicationRange()),
    rolling_days:[30,90,365,730].includes(f.rolling_days) ? f.rolling_days : 0,
  };
  $('query').value = text('query');
  $('semantic-mode').checked = Boolean(meta.semantic_url &&
    (f.semantic === true || (f.semantic === undefined && !text('query'))));
  semanticQuery = $('semantic-mode').checked ? $('query').value.trim() : '';
  ignoredCountries = Array.isArray(f.ignoredCountries) ? f.ignoredCountries : [];
  ignoreProduct = f.ignoreProduct === true;
  updateSearchMode();
  $('sort').value = text('sort') || 'date_desc';
  for(const id of ['first','corresponding']) $(id).checked = f[id] === true;
  view = ['recent','latest'].includes(f.view) ? 'recent' : 'all';
}

function updateSearchMode() {
  const semantic = $('semantic-mode').checked;
  $('sort').disabled = semantic;
  $('query').placeholder = semantic ? 'Studies that simulate battery cooling in electric vehicles'
    : 'Title, author, institution, or usage context';
}

let networkFieldAverages;

async function loadNetworkFieldAverages() {
  // The dashboard already counts each paper once per field and month.
  const dashboard = await archiveDistribution().catch(() => null);
  if (!dashboard) return;
  const lastYear = new Date().getFullYear();
  const totals = new Map();
  for (const {month, field, papers} of dashboard.field_months.published) {
    const year = Number(month.slice(0,4));
    if (year >= lastYear - 4 && year <= lastYear) totals.set(field,(totals.get(field) ?? 0) + papers);
  }
  for (const [field,count] of totals) totals.set(field,count/5);
  return totals;
}

function packNetworkFields(hierarchy, averages, width, height) {
  const fields = d3.hierarchy({children:hierarchy.children.map(group => ({
    group, average:averages.get(group.data.name)
  }))}).sum(item => item.average || 0).sort((a,b) => b.value-a.value);
  d3.pack().size([width,height]).padding(9)(fields);
  for (const {data:{group},x,y,r} of fields.children) {
    const local = d3.hierarchy({children:group.children})
      .sum(leaf => leaf.data?.paperCount || 0);
    const diameter = r*1.88;
    d3.pack().size([diameter,diameter]).padding(r*.05)(local);
    for (const leaf of local.children) {
      Object.assign(leaf.data,{x:x-r*.94+leaf.x,y:y-r*.94+leaf.y,r:leaf.r});
    }
    Object.assign(group,{x,y,r});
  }
}

function spreadPackedResearchers(group) {
  const children = group.children;
  if (children.length === 1) {
    children[0].x = group.x;
    children[0].y = group.y;
    return;
  }

  const positions = children.map(({x,y,r}) => ({x,y,r,dx:0,dy:0}));
  let best = positions.map(({x,y}) => ({x,y}));
  let bestScore = -Infinity;
  for (let step = 0; step <= 90; step++) {
    const nearest = positions.map(() => Infinity);
    for (let i = 0; i < positions.length; i++) {
      for (let j = i+1; j < positions.length; j++) {
        const a = positions[i], b = positions[j];
        const x = b.x-a.x, y = b.y-a.y;
        const distance = Math.max(0.01,Math.sqrt(x*x+y*y));
        const gap = distance-a.r-b.r;
        nearest[i] = Math.min(nearest[i],gap);
        nearest[j] = Math.min(nearest[j],gap);
        const push = Math.min(2,18/Math.max(3,gap+4)**2);
        a.dx -= x/distance*push;
        a.dy -= y/distance*push;
        b.dx += x/distance*push;
        b.dy += y/distance*push;
      }
    }
    const minimum = Math.min(...nearest);
    const score = minimum + d3.mean(nearest);
    if (minimum >= -0.01 && score > bestScore) {
      bestScore = score;
      best = positions.map(({x,y}) => ({x,y}));
    }
    for (const position of positions) {
      const x = position.x+position.dx-group.x;
      const y = position.y+position.dy-group.y;
      const limit = Math.max(0,group.r-position.r-3);
      const scale = Math.min(1,limit/Math.max(0.01,Math.hypot(x,y)));
      position.x = group.x+x*scale;
      position.y = group.y+y*scale;
      position.dx = position.dy = 0;
    }
  }
  children.forEach((child,index) => Object.assign(child,best[index]));
}

let researcherHintTimer;
function showResearcherZoomHint(text, event) {
  const hint = $('researcher-zoom-hint');
  clearTimeout(researcherHintTimer);
  hint.textContent = text;
  hint.hidden = false;
  const panel = document.querySelector('.researcher-chart-inspector').getBoundingClientRect();
  const {width,height} = hint.getBoundingClientRect();
  const pointer = event?.detail > 0;
  const x = pointer ? event.clientX : panel.left;
  const y = pointer ? event.clientY : panel.bottom;
  let left = x+14;
  let top = y+18;
  if (pointer && left+width > panel.left && left < panel.right &&
      top < panel.bottom && top+height > panel.top) left = x-width-14;
  if (top+height > innerHeight-8) top = y-height-12;
  hint.style.left = `${Math.max(8,Math.min(innerWidth-width-8,left))}px`;
  hint.style.top = `${Math.max(8,Math.min(innerHeight-height-8,top))}px`;
  researcherHintTimer = setTimeout(() => { hint.hidden = true; },4300);
}

const researchFieldColors = ['#e56e34','#4b6d8a','#4e7666','#755f8a','#a95d54','#547c87','#806632','#5269a2','#88677a','#36807b','#825d49','#7a7848'];
function indexedChartColor(index) {
  return researchFieldColors[index] || `hsl(${Math.round(index*137.508)%360} 33% ${[38,48,53][index%3]}%)`;
}
function researchFieldColor(field) {
  if (field === 'Mathematics & Optimization') return '#c47c06';
  const index = meta.fields.indexOf(field);
  if (index !== -1) return indexedChartColor(index);
  return field === unclassified ? indexedChartColor(meta.fields.length) : '#64748b';
}

function sampleNetworkResearchers(researchers, limit, marks, pinnedId, focusedGroup) {
  const ranked = [...researchers].sort((a,b) => b.paperCount - a.paperCount);
  const byField = new Map();
  for (const researcher of ranked) {
    if (!byField.has(researcher.field)) byField.set(researcher.field,[]);
    byField.get(researcher.field).push(researcher);
  }
  const fieldSamples = [...byField.values()];
  const selected = [];
  for (let rank = 0; rank < 6 && selected.length < limit; rank++) {
    for (const sample of fieldSamples) {
      if (sample[rank]) selected.push(sample[rank]);
      if (selected.length === limit) break;
    }
  }
  const included = new Set(selected.map(researcher => researcher.id));
  for (const researcher of ranked) {
    if (selected.length >= limit) break;
    if (!included.has(researcher.id)) {
      selected.push(researcher);
      included.add(researcher.id);
    }
  }
  const keepVisible = researcher => marks.has(researcher.id) || researcher.id === pinnedId;
  const missing = marks.size || pinnedId
    ? ranked.filter(researcher => keepVisible(researcher) && !included.has(researcher.id)) : [];
  if (!focusedGroup && missing.length) {
    for (let index = selected.length-1; index >= 0 && selected.length+missing.length > limit; index--) {
      if (!keepVisible(selected[index])) selected.splice(index,1);
    }
  }
  selected.push(...missing);
  return selected;
}

function visibleCoauthorship(groupById, fields, paperAuthors) {
  const papersByGroup = new Map(fields.map(name => [name,new Set()]));
  const coauthors = new Map();
  for (const id of groupById.keys()) coauthors.set(id,new Map());
  for (const {authors,doi} of paperAuthors) {
    const displayed = authors.filter(id => groupById.has(id));
    for (const id of displayed) {
      papersByGroup.get(groupById.get(id)).add(doi);
      const neighbors = coauthors.get(id);
      for (const other of displayed) {
        if (other !== id) neighbors.set(other,(neighbors.get(other) || 0)+1);
      }
    }
  }
  return {papersByGroup,coauthors};
}

function researcherPublication(researcher, field) {
  const detail = document.createElement('span');
  const paper = field ? researcher.fieldPaper : researcher;
  if (field) detail.append(`${researcher.paperCount} ${researcher.paperCount === 1 ? 'paper' : 'papers'} in ${field} · `);
  const link = document.createElement('a');
  link.href = safeUrl(paper.doi);
  link.textContent = paper.title;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const date = document.createElement('time');
  date.dateTime = paper.published;
  date.textContent = formatDate(paper.published);
  detail.append(date,' · ',link);
  return detail;
}

async function renderResearcherPacking(researchers, paperAuthors, signal, {
  grouping, animate, openGroup, zoomFrom, openCoauthorGroup, camera, focusedGroup, marks, pinnedId, selectResearcher, layouts, overviewCache, limit, commitNavigation, registerFieldView
}) {
  const plot = $('researcher-network-plot');
  const zoomHint = $('researcher-zoom-hint');
  zoomHint.hidden = true;
  const network = $('researcher-network');
  const chartSummary = $('researcher-chart-summary');
  const tip = $('researcher-network-tip');
  const groupTip = $('researcher-group-tip');
  network.hidden = !researchers.length;
  if (network.hidden) {
    commitNavigation?.();
    plot.inert = false;
    plot.removeAttribute('aria-busy');
    $('researcher-network-nodes').replaceChildren();
    $('researcher-field-labels').replaceChildren();
    return;
  }

  const selected = overviewCache?.sample ?? sampleNetworkResearchers(researchers,limit,marks,pinnedId,focusedGroup);
  if (overviewCache) overviewCache.sample = selected;
  const byAccount = grouping === 'account';
  // Rebuild cached overview labels synchronously so Back can restore keyboard focus.
  const fieldAverages = !byAccount && !focusedGroup
    ? (networkFieldAverages ??= await loadNetworkFieldAverages()) : undefined;
  if (signal.aborted) return;
  const nodeLayer = $('researcher-network-nodes');
  const duration = 680;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const motion = animate && !zoomFrom && !reducedMotion;
  let transitioning = false;
  const previous = new Map();
  if (motion) {
    for (const button of nodeLayer.querySelectorAll('.researcher-network-node')) {
      previous.set(button.dataset.researcher,button.getBoundingClientRect());
    }
  }
  const canvas = $('researcher-network-lines');
  const {width, height} = canvas;
  const category = researcher => byAccount ? researcher.institutions[0] : researcher.field;
  const nodes = selected.map((researcher,index) => ({...researcher,index,group:focusedGroup || category(researcher)}));
  const nodeById = new Map(nodes.map(node => [node.id,node]));
  const groupMarks = d3.group(nodes.filter(node => marks.has(node.id)),node => node.group);
  function setGroupLabel(label,name,text) {
    const stars = (groupMarks.get(name) || []).map(node => {
      const star = document.createElement('span');
      star.className = 'researcher-mark-star';
      star.style.setProperty('--mark-color',marks.get(node.id).color);
      star.textContent = '★';
      star.setAttribute('aria-hidden','true');
      return star;
    });
    label.replaceChildren(...stars,text);
  }
  const fields = [...new Set(nodes.map(node => node.group))].sort();
  const colorFields = focusedGroup ? [...new Set(nodes.map(category))].sort() : fields;
  const accounts = byAccount ? [...new Set([...meta.universities,...fields,...colorFields])] : [];
  const palette = new Map([...fields,...colorFields].map(field =>
    [field, byAccount ? indexedChartColor(accounts.indexOf(field)) : researchFieldColor(field)]));
  const context = canvas.getContext('2d');
  const groupById = new Map(nodes.map(node => [node.id,node.group]));
  const connections = overviewCache?.connections ?? visibleCoauthorship(groupById,fields,paperAuthors);
  if (overviewCache) overviewCache.connections = connections;
  const {papersByGroup,coauthors} = connections;
  const links = [];
  if (!openGroup) {
    const indexById = new Map(nodes.map((node,index) => [node.id,index]));
    nodes.forEach((node,index) => {
      for (const [id,weight] of coauthors.get(node.id)) {
        const other = indexById.get(id);
        if (other > index) links.push({source:node,target:nodes[other],weight});
      }
    });
  }

  const grouped = d3.group(nodes,node => node.group);
  const hierarchy = d3.hierarchy({children:[...grouped].map(([name,children]) => ({name,children}))})
    .sum(item => item.paperCount || 0)
    .sort((a,b) => b.value-a.value);
  const scaleByField = fieldAverages && hierarchy.children.every(group => fieldAverages.get(group.data.name) > 0);
  if (overviewCache?.circles && overviewCache.scaled === scaleByField) {
    hierarchy.each((circle,index) => Object.assign(circle,overviewCache.circles[index]));
  } else {
    if (scaleByField) {
      packNetworkFields(hierarchy,fieldAverages,width-32,height-32);
    } else {
      d3.pack().size([width-32,height-32]).padding(9)(hierarchy);
      if (!links.length) hierarchy.children.forEach(spreadPackedResearchers);
    }
    if (overviewCache) {
      overviewCache.scaled = scaleByField;
      overviewCache.circles = hierarchy.descendants().map(({x,y,r}) => ({x,y,r}));
    }
  }
  for (const leaf of hierarchy.leaves()) {
    Object.assign(leaf.data,{x:leaf.x+16,y:leaf.y+16,r:leaf.r});
  }
  if (links.length) {
    const group = hierarchy.children[0];
    const cx = group.x+16, cy = group.y+16;
    const key = JSON.stringify([width,height,nodes.map(n => [n.id,n.paperCount]),
      links.map(link => [link.source.index,link.target.index,link.weight])]);
    const cached = layouts.get(key);
    if (cached) {
      nodes.forEach((node,index) => Object.assign(node,cached[index]));
    } else {
      for (const node of nodes) node.r *= .85;
      const simulation = d3.forceSimulation(nodes).stop()
        .force('links',d3.forceLink(links)
          .distance(({source,target,weight}) => source.r+target.r+58/Math.sqrt(weight))
          .strength(({source,target,weight}) => Math.min(.5,.18*Math.sqrt(weight)) /
            Math.sqrt(Math.max(coauthors.get(source.id).size,coauthors.get(target.id).size))))
        .force('charge',d3.forceManyBody().strength(-48))
        .force('collision',d3.forceCollide(node => node.r+9).iterations(3))
        .force('x',d3.forceX(cx).strength(.018))
        .force('y',d3.forceY(cy).strength(.018));
      let remaining = links.length > 1500 ? 100 : 130;
      let sliceStart = performance.now();
      while (remaining-- > 0) {
        simulation.tick();
        if (remaining && performance.now()-sliceStart >= 8) {
          if (!plot.inert) {
            plot.inert = true;
            plot.setAttribute('aria-busy','true');
            tip.hidden = groupTip.hidden = true;
            chartSummary.textContent = 'Updating network…';
          }
          if (globalThis.scheduler?.yield) await scheduler.yield();
          else await new Promise(resolve => setTimeout(resolve,0));
          if (signal.aborted) return;
          sliceStart = performance.now();
        }
      }
      const extent = d3.max(nodes,node => Math.hypot(node.x-cx,node.y-cy)+node.r);
      const scale = Math.min(1.35,group.r*.86/extent);
      for (const node of nodes) {
        node.x = cx+(node.x-cx)*scale;
        node.y = cy+(node.y-cy)*scale;
        node.r *= scale;
      }
      if (layouts.size >= 3) layouts.delete(layouts.keys().next().value);
      layouts.set(key,nodes.map(({x,y,r}) => ({x,y,r})));
    }
  }
  // Read the outgoing dot before the detail controls change the plot's bounds.
  const sourceBounds = zoomFrom?.preview && zoomFrom.sourceButton.getBoundingClientRect();
  const sourcePlotWidth = sourceBounds && plot.getBoundingClientRect().width;
  const sourceMagnification = sourceBounds
    ? new DOMMatrixReadOnly(getComputedStyle(zoomFrom.sourceButton,'::after').transform).a : 1;
  zoomFrom?.preview?.cancel();
  if (zoomFrom) delete zoomFrom.sourceButton;
  commitNavigation?.();
  plot.inert = false;
  plot.removeAttribute('aria-busy');
  $('researcher-zoom-out-hint').hidden = !focusedGroup;
  plot.setAttribute('aria-label',byAccount ? 'Researchers grouped by university' : 'Researchers grouped by research field');
  $('researcher-legend').open = false;
  $('researcher-legend').hidden = Boolean(focusedGroup);
  function updateCameraHint() {
    plot.classList.toggle('researcher-plot-pannable',Boolean(camera));
    $('researcher-zoom-out-hint').textContent = camera
      ? 'Double-click a researcher or a coauthor link to zoom further. Drag to pan. Press Esc or double-click the empty background to zoom out.'
      : 'Press Esc or double-click the empty background to zoom out.';
  }
  updateCameraHint();
  const fieldKeyContainer = $('researcher-field-key');
  fieldKeyContainer.hidden = !focusedGroup;
  const fieldKeyToggle = $('researcher-field-key-toggle');
  $('researcher-field-key-title').textContent = byAccount ? 'University affiliation' : 'Primary research field';
  const fieldKey = $('researcher-field-key-items');
  fieldKey.setAttribute('aria-label',byAccount ? 'University colors' : 'Research field colors');
  function updateColorKeyDisclosure() {
    if (!fieldKey.clientWidth) return;
    const lineHeight = parseFloat(getComputedStyle(fieldKey).lineHeight);
    fieldKeyToggle.disabled = fieldKey.clientHeight <= Math.ceil(lineHeight);
    const expanded = fieldKeyToggle.getAttribute('aria-expanded') === 'true';
    $('researcher-field-key-hint').textContent = expanded ? '(click to collapse)' : '(click to expand)';
    const items = [...fieldKey.children];
    const firstRow = items[0]?.offsetTop;
    const clipped = items.map(item => !expanded && item.offsetTop !== firstRow);
    items.forEach((item,index) => { item.inert = clipped[index]; });
  }
  fieldKeyToggle.addEventListener('click',() => {
    fieldKeyToggle.setAttribute('aria-expanded',String(fieldKeyToggle.getAttribute('aria-expanded') !== 'true'));
    updateColorKeyDisclosure();
  },{signal});
  function renderColorKey(researchers) {
    const counts = d3.rollups(researchers,items => items.length,category)
      .sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b));
    fieldKey.replaceChildren();
    for (const [field, count] of counts) {
      const item = document.createElement('li');
      const swatch = document.createElement('span');
      swatch.style.backgroundColor = palette.get(field);
      swatch.setAttribute('aria-hidden','true');
      item.append(swatch,`${field} (${count})`);
      fieldKey.append(item);
    }
    if (focusedGroup) updateColorKeyDisclosure();
  }
  if (!camera && !nodes.some(node => node.id === pinnedId)) renderColorKey(focusedGroup ? nodes : []);
  $('researcher-legend-heading').textContent = byAccount ? 'University legend' : 'Research field legend';
  $('researcher-network-legend').setAttribute('aria-label',byAccount ? 'Universities' : 'Research fields');
  $('researcher-grouping-description').textContent = focusedGroup
    ? byAccount
      ? 'Colors show university affiliations. Purple lines mark coauthorship across universities. Thicker lines indicate more papers written together.'
      : 'Colors show each researcher’s primary field. Purple lines mark coauthorship across fields. Thicker lines indicate more papers written together.'
    : byAccount
    ? 'Researchers are grouped by university affiliation on their latest matching paper. Circle area represents the number of matching papers.'
    : scaleByField
    ? 'Field circle area shows the archive’s annual average paper count over the latest five calendar years. Within a field, larger researcher circles show more matching papers.'
    : 'Researchers are grouped by research field. Circle area represents the number of matching papers.';
  let active = null;
  let highlightedGroup;
  let pinned = null;
  tip.hidden = true;
  groupTip.hidden = true;

  function showGroupTip(group) {
    highlightGroup(group.data.name);
    const {name,children} = group.data;
    const title = document.createElement('strong');
    title.textContent = name;
    const counts = document.createElement('span');
    const papers = papersByGroup.get(name).size;
    counts.textContent = `${children.length} ${children.length === 1 ? 'researcher' : 'researchers'} shown · ${papers} distinct ${papers === 1 ? 'paper' : 'papers'}`;
    const breakdown = d3.rollups(children,items => items.length,node => byAccount ? node.field : node.institutions[0])
      .sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]));
    const summary = document.createElement('span');
    summary.textContent = `${byAccount ? 'Top research fields' : 'Top university affiliations'}: ${breakdown.slice(0,3).map(([label,count]) => `${label} (${count})`).join(' · ')}`;
    groupTip.replaceChildren(title,counts,summary);
    if (scaleByField) {
      const average = document.createElement('span');
      average.textContent = `${fieldAverages.get(name).toLocaleString('en-US',{maximumFractionDigits:1})} papers per year · Latest 5 calendar years`;
      groupTip.insertBefore(average,counts);
    }
    if (openGroup) {
      const hint = document.createElement('span');
      hint.textContent = 'Click to zoom in and explore researchers.';
      groupTip.append(hint);
    }
    groupTip.hidden = false;
    tip.hidden = true;

  }

  const fieldLabels = $('researcher-field-labels');
  const chartTitle = $('researcher-chart-title');
  chartTitle.hidden = !focusedGroup;
  if (focusedGroup) setGroupLabel(chartTitle,focusedGroup,focusedGroup);
  function exploreGroup(group, researcher) {
    const {x,y,r} = geometry.get(group);
    if (researcher && !reducedMotion) {
      researcher.button.setAttribute('aria-pressed','true');
      researcher.button.classList.add('researcher-related');
      show(researcher);
    }
    openGroup(group.data.name,{
      x: x/width,
      y: y/height,
      scale: r/((width-32)/2),
      researcherId: researcher?.id,
      sourceButton: researcher?.button
    });
  }
  fieldLabels.replaceChildren(...(focusedGroup ? [] : hierarchy.children).map(group => {
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'researcher-field-label';
    label.classList.toggle('researcher-search-mark',groupMarks.has(group.data.name));
    setGroupLabel(label,group.data.name,group.data.name);
    label.setAttribute('aria-label',`${openGroup ? 'Explore' : 'About'} ${group.data.name}`);
    if (byAccount) {
      label.classList.add('researcher-account-label');
      label.style.width = `${Math.min(160,group.r*1.8)/width*100}%`;
    }
    label.style.left = `${(group.x+16)/width*100}%`;
    label.style.top = `${(group.y-group.r+16)/height*100}%`;
    label.style.setProperty('--field-color',palette.get(group.data.name));
    label.dataset.group = group.data.name;
    for (const event of ['pointerenter','focus']) {
      label.addEventListener(event,() => showGroupTip(group));
    }
    label.addEventListener('click',() => openGroup ? exploreGroup(group) : showGroupTip(group));
    return label;
  }));

  let labelConnectors = [];
  let labelWidth, labelHeight;
  let frame;
  let expandedGroup;
  let ambientVisible = false;
  const geometry = new Map(hierarchy.children.map(group => [group,{x:group.x+16,y:group.y+16,r:group.r}]));
  const groupByName = new Map(hierarchy.children.map(group => [group.data.name,group]));
  const groupLayers = new Map();
  const clusterById = new Map();
  const drifting = !openGroup && !reducedMotion;
  const clusters = [];
  let hoveredCluster;
  let driftFrame;
  function syncDrift() {
    cancelAnimationFrame(driftFrame);
    if (ambientVisible && clusters.length && !camera && !lensMoving) driftFrame = requestAnimationFrame(drift);
  }
  if (drifting) {
    for (const node of nodes) {
      if (clusterById.has(node.id) || !coauthors.get(node.id).size) continue;
      const cluster = {members:[node],dx:0,dy:0,scale:1,phase:clusters.length*2.4};
      clusterById.set(node.id,cluster);
      for (const member of cluster.members) {
        for (const id of coauthors.get(member.id).keys()) {
          if (clusterById.has(id)) continue;
          clusterById.set(id,cluster);
          cluster.members.push(nodeById.get(id));
        }
      }
      cluster.x = d3.mean(cluster.members,member => member.x);
      cluster.y = d3.mean(cluster.members,member => member.y);
      cluster.halfWidth = d3.max(cluster.members,member => Math.abs(member.x-cluster.x)+member.r);
      cluster.halfHeight = d3.max(cluster.members,member => Math.abs(member.y-cluster.y)+member.r);
      cluster.period = 3900+(clusters.length*733)%2500;
      clusters.push(cluster);
    }
  }
  function separateClusters() {
    for (let pass = 0; pass < 3; pass++) {
      let moved = false;
      for (let i = 0; i < clusters.length; i++) {
        const a = clusters[i];
        for (let j = i+1; j < clusters.length; j++) {
          const b = clusters[j];
          const dx = b.x+b.dx-a.x-a.dx;
          const dy = b.y+b.dy-a.y-a.dy;
          if (Math.abs(dx) > a.halfWidth*a.scale+b.halfWidth*b.scale+2 ||
              Math.abs(dy) > a.halfHeight*a.scale+b.halfHeight*b.scale+2) continue;
          let overlap = 0, pushX = 0, pushY = 0;
          for (const first of a.members) {
            for (const second of b.members) {
              const x = dx+(second.x-b.x)*b.scale-(first.x-a.x)*a.scale;
              const y = dy+(second.y-b.y)*b.scale-(first.y-a.y)*a.scale;
              const distance = Math.hypot(x,y);
              const gap = first.r*a.scale+second.r*b.scale+2-distance;
              if (gap <= overlap) continue;
              overlap = gap;
              pushX = distance ? x/distance : 1;
              pushY = distance ? y/distance : 0;
            }
          }
          if (!overlap) continue;
          if (a.held && b.held) continue;
          const push = overlap*(a.held || b.held ? 1 : .5);
          if (!a.held) { a.dx -= pushX*push; a.dy -= pushY*push; }
          if (!b.held) { b.dx += pushX*push; b.dy += pushY*push; }
          moved = true;
        }
      }
      if (!moved) break;
    }
  }
  function drift(now) {
    if (transitioning || lensNode) {
      driftFrame = requestAnimationFrame(drift);
      return;
    }
    const pinnedCluster = pinned && clusterById.get(pinned.id);
    for (const cluster of clusters) {
      cluster.held = cluster === hoveredCluster || cluster === pinnedCluster;
      cluster.layer.toggleAttribute('data-held',cluster.held);
      if (!cluster.held) {
        const x = 7*Math.sin(now/cluster.period+cluster.phase);
        const y = 5*Math.sin(now/(cluster.period*1.37)+cluster.phase*1.3);
        cluster.dx += (x-cluster.dx)*.045;
        cluster.dy += (y-cluster.dy)*.045;
      }
      if (!cluster.held) cluster.scale += (1-cluster.scale)*.19;
      else if (!cluster.wasHeld) {
        // Choose a fixed expansion for this hover so collision corrections cannot
        // repeatedly grow and shrink the cluster.
        cluster.targetScale = 1.10;
        for (const other of clusters) {
          if (other === cluster) continue;
          for (const member of cluster.members) {
            const reach = Math.hypot(member.x-cluster.x,member.y-cluster.y)+member.r;
            const x = cluster.x+cluster.dx+(member.x-cluster.x)*cluster.scale;
            const y = cluster.y+cluster.dy+(member.y-cluster.y)*cluster.scale;
            for (const neighbor of other.members) {
              const nx = other.x+other.dx+(neighbor.x-other.x)*other.scale;
              const ny = other.y+other.dy+(neighbor.y-other.y)*other.scale;
              const gap = Math.hypot(x-nx,y-ny)-member.r*cluster.scale-neighbor.r*other.scale-3;
              cluster.targetScale = Math.min(cluster.targetScale,cluster.scale+Math.max(0,gap)/reach);
            }
          }
        }
        cluster.targetScale = Math.max(cluster.scale,cluster.targetScale);
      }
      if (cluster.held) cluster.scale += (cluster.targetScale-cluster.scale)*.19;
      cluster.wasHeld = cluster.held;
    }
    separateClusters();
    const group = hierarchy.children[0];
    for (const cluster of clusters) {
      cluster.layer.style.transform = `translate(${cluster.dx/group.r*50}%,${cluster.dy/group.r*50}%) scale(${cluster.scale})`;
    }
    paint();
    driftFrame = requestAnimationFrame(drift);
  }
  let pathsForSelection;
  let edgePaths = [];
  let lensFrame;
  let lensNode;
  let lensTarget;
  let lensAmount = 0;
  let lensWanted = 0;
  let lensMoving = false;
  let displaced = [];
  function lensPosition(node) {
    const cluster = clusterById.get(node.id);
    const scale = cluster?.scale || 1;
    return {
      x: cluster ? cluster.x+cluster.dx+(node.x-cluster.x)*scale : node.x,
      y: cluster ? cluster.y+cluster.dy+(node.y-cluster.y)*scale : node.y,
      r: node.r*scale,
      scale
    };
  }
  function updateLens() {
    lensFrame = undefined;
    for (const node of displaced) {
      node.lensX = node.lensY = 0;
      node.button.style.transform = '';
    }
    displaced = [];
    if (lensNode) lensNode.button.style.transform = '';
    if (lensTarget && lensNode !== lensTarget) {
      lensNode = lensTarget;
      lensAmount = 0;
    }
    lensAmount += (lensWanted-lensAmount)*(lensWanted > lensAmount ? .58 : .26);
    if (Math.abs(lensWanted-lensAmount) < .005) lensAmount = lensWanted;
    if (!lensAmount && !lensTarget) lensNode = undefined;
    if (lensNode && lensAmount) {
      const focus = lensNode;
      const positions = new Map(nodes.map(node => [node,lensPosition(node)]));
      const origin = positions.get(focus);
      const padding = 2;
      let growth = origin.r*lensAmount;
      for (let attempt = 0; attempt < 8; attempt++,growth /= 2) {
        const moves = [];
        for (const node of nodes) {
          if (node === focus) continue;
          const position = positions.get(node);
          const dx = position.x-origin.x, dy = position.y-origin.y;
          const distance = Math.hypot(dx,dy);
          const clearance = distance-origin.r-position.r;
          const nudge = growth*.45*Math.max(0,1-clearance/(origin.r*2+10));
          const shift = Math.max(nudge,growth+padding-clearance);
          if (shift > 0 && distance) moves.push({node,x:dx*shift/distance,y:dy*shift/distance});
        }
        const offsets = new Map(moves.map(move => [move.node,move]));
        const overlaps = moves.some(({node,x,y}) => nodes.some(other => {
          if (other === node || other === focus) return false;
          const offset = offsets.get(other);
          const a = positions.get(node), b = positions.get(other);
          const dx = b.x-a.x, dy = b.y-a.y;
          const minimum = Math.min(a.r+b.r+padding,Math.hypot(dx,dy));
          return Math.hypot(dx+(offset?.x || 0)-x,dy+(offset?.y || 0)-y) < minimum-.01;
        }));
        if (overlaps) continue;
        for (const {node,x,y} of moves) {
          node.lensX = x/positions.get(node).scale;
          node.lensY = y/positions.get(node).scale;
          node.button.style.transform = `translate(${(node.lensX/(2*node.r)-.5)*100}%, ${(node.lensY/(2*node.r)-.5)*100}%)`;
          displaced.push(node);
        }
        focus.button.style.transform = `translate(-50%, -50%) scale(${1+growth/origin.r})`;
        break;
      }
    }
    pathsForSelection = undefined;
    paint();
    if (lensNode !== lensTarget || lensAmount !== lensWanted) lensFrame = requestAnimationFrame(updateLens);
  }
  function setLens(event) {
    lensTarget = undefined;
    lensWanted = 0;
    if (event?.pointerType === 'mouse' && !event.buttons && !lensMoving && !reducedMotion) {
      const bounds = canvas.getBoundingClientRect();
      const group = hierarchy.children[0];
      const view = geometry.get(group);
      const scale = view.r/group.r;
      const x = ((event.clientX-bounds.left)*width/bounds.width-view.x)/scale+group.x+16;
      const y = ((event.clientY-bounds.top)*height/bounds.height-view.y)/scale+group.y+16;
      const reach = 32*width/bounds.width/scale;
      let closest = reach;
      for (const node of nodes) {
        const position = lensPosition(node);
        const distance = Math.max(0,Math.hypot(x-position.x,y-position.y)-position.r);
        if (distance >= closest) continue;
        lensTarget = node;
        closest = distance;
      }
      if (lensTarget) lensWanted = .38*(1-closest/reach)**2;
    }
    if (lensFrame === undefined && (lensNode !== lensTarget || lensAmount !== lensWanted)) {
      if (!lensAmount) lensNode = lensTarget;
      lensFrame = requestAnimationFrame(updateLens);
    }
  }
  function coauthorLinkAt(event) {
    const bounds = canvas.getBoundingClientRect();
    const group = hierarchy.children[0];
    const view = geometry.get(group);
    const scale = view.r/group.r;
    const point = node => {
      const cluster = clusterById.get(node.id);
      const position = lensPosition(node);
      const x = position.x+(node.lensX || 0)*(cluster?.scale || 1);
      const y = position.y+(node.lensY || 0)*(cluster?.scale || 1);
      return [
        (view.x+(x-group.x-16)*scale)*bounds.width/width+bounds.left,
        (view.y+(y-group.y-16)*scale)*bounds.height/height+bounds.top
      ];
    };
    let closest;
    let best = Infinity;
    for (const {source,target,weight} of links) {
      const [ax,ay] = point(source);
      const [bx,by] = point(target);
      const dx = bx-ax, dy = by-ay;
      const lengthSquared = dx*dx+dy*dy;
      if (!lengthSquared) continue;
      const t = ((event.clientX-ax)*dx+(event.clientY-ay)*dy)/lengthSquared;
      if (t < 0 || t > 1) continue;
      const distance = Math.hypot(event.clientX-ax-t*dx,event.clientY-ay-t*dy);
      const emphasized = source === pinned || target === pinned;
      const tolerance = (emphasized ? 7 : 4)+Math.min(2,Math.log2(weight)*.625);
      const score = distance/tolerance+(emphasized ? 0 : 1);
      if (distance <= tolerance && score < best) {
        best = score;
        closest = emphasized ? pinned : t < .5 ? source : target;
      }
    }
    return closest;
  }
  if (focusedGroup && links.length) {
    plot.addEventListener('dblclick',event => {
      if (event.target.closest('button') || event.defaultPrevented) return;
      const node = coauthorLinkAt(event);
      if (!node) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      openCoauthorGroup?.get(node.id)?.();
    },{capture:true,signal});
  }
  function coauthorPaths() {
    if (pathsForSelection === pinned) return edgePaths;
    pathsForSelection = pinned;
    const pathsByCluster = new Map();
    for (const {source,target,weight} of links) {
      const cluster = clusterById.get(source.id);
      if (!pathsByCluster.has(cluster)) pathsByCluster.set(cluster,new Map());
      const styles = pathsByCluster.get(cluster);
      const emphasized = Boolean(pinned && (source === pinned || target === pinned));
      const color = focusedGroup && category(source) !== category(target) ? '#784e9c' : emphasized ? '#254d69' : '#627788';
      const degree = Math.max(coauthors.get(source.id).size,coauthors.get(target.id).size);
      const alpha = emphasized ? .95 : pinned ? .09 : Math.max(.05,.38/Math.sqrt(degree));
      const lineWidth = (emphasized ? 1.9 : .9)+Math.min(4,Math.log2(weight)*1.25);
      const key = `${color}/${alpha}/${lineWidth}`;
      if (!styles.has(key)) styles.set(key,{path:new Path2D(),color,alpha,lineWidth,cluster});
      const {path} = styles.get(key);
      path.moveTo(source.x+(source.lensX || 0),source.y+(source.lensY || 0));
      path.lineTo(target.x+(target.lensX || 0),target.y+(target.lensY || 0));
    }
    edgePaths = [...pathsByCluster.values()].flatMap(styles => [...styles.values()]).sort((a,b) => a.alpha-b.alpha);
    return edgePaths;
  }
  signal.addEventListener('abort',() => {
    cancelAnimationFrame(frame);
    cancelAnimationFrame(driftFrame);
    cancelAnimationFrame(lensFrame);
  },{once:true});
  function paint() {
    context.clearRect(0,0,width,height);
    for (const group of openGroup ? hierarchy.children : []) {
      const color = palette.get(group.data.name);
      context.beginPath();
      const {x,y,r} = geometry.get(group);
      context.arc(x,y,r,0,2*Math.PI);
      context.fillStyle = color;
      const highlighted = highlightedGroup === group.data.name;
      context.globalAlpha = highlighted ? 0.16 : 0.1;
      context.fill();
      context.globalAlpha = highlighted ? 1 : 0.5;
      context.strokeStyle = color;
      context.lineWidth = highlighted ? 3 : 1;
      context.stroke();
      context.globalAlpha = 1;
    }
    context.strokeStyle = '#8898a6';
    context.lineWidth = 0.7;
    context.beginPath();
    for (const {group,fromX,fromY,toX,toY} of labelConnectors) {
      const {x,y,r} = geometry.get(group);
      context.moveTo(x+(fromX-group.x-16)*r/group.r,y+(fromY-group.y-16)*r/group.r);
      context.lineTo(toX,toY);
    }
    context.stroke();
    if (links.length) {
      const group = hierarchy.children[0];
      const {x,y,r} = geometry.get(group);
      const scale = r/group.r;
      context.save();
      context.translate(x,y);
      context.scale(scale,scale);
      context.translate(-group.x-16,-group.y-16);
      for (const {path,color,alpha,lineWidth,cluster} of coauthorPaths()) {
        if (cluster) {
          context.save();
          context.translate(cluster.x+cluster.dx,cluster.y+cluster.dy);
          context.scale(cluster.scale,cluster.scale);
          context.translate(-cluster.x,-cluster.y);
        }
        context.strokeStyle = color;
        context.globalAlpha = alpha;
        context.lineWidth = lineWidth/(scale*(cluster?.scale || 1));
        context.stroke(path);
        if (cluster) context.restore();
      }
      context.restore();
    }
    for (const [group,layer] of groupLayers) {
      const {x,y,r} = geometry.get(group);
      const dx = x-group.x-16, dy = y-group.y-16;
      const transform = dx || dy || r !== group.r
        ? `translate(${dx/group.r*50}%, ${dy/group.r*50}%) scale(${r/group.r})` : '';
      if (layer.style.transform !== transform) layer.style.transform = transform;
    }
    if (openGroup && labelWidth) {
      hierarchy.children.forEach((group,index) => {
        const {x,y} = geometry.get(group);
        const dx = (x-group.x-16)*labelWidth/width;
        const dy = (y-group.y-16)*labelHeight/height;
        fieldLabels.children[index].style.translate = `${dx}px ${dy}px`;
      });
    }

  }

  function highlightGroup(name) {
    if (highlightedGroup === name) return;
    highlightedGroup = name;
    paint();
  }

  function separateOverviewBubbles(items, hovered, selected) {
    const circles = items.map(([group]) => ({
      circle:geometry.get(group), held:group === hovered || group === selected
    }));
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (let i = 0; i < circles.length; i++) {
        const {circle:a,held:holdA} = circles[i];
        for (let j = i+1; j < circles.length; j++) {
          const {circle:b,held:holdB} = circles[j];
          if (holdA && holdB) continue;
          const dx = b.x-a.x, dy = b.y-a.y;
          const distance = Math.hypot(dx,dy);
          const overlap = a.r+b.r+1-distance;
          if (overlap <= 0) continue;
          const push = overlap*(holdA || holdB ? 1 : .5);
          const x = distance ? dx/distance*push : push;
          const y = distance ? dy/distance*push : 0;
          if (!holdA) {
            a.x = Math.max(a.r+2,Math.min(width-a.r-2,a.x-x));
            a.y = Math.max(a.r+2,Math.min(height-a.r-2,a.y-y));
          }
          if (!holdB) {
            b.x = Math.max(b.r+2,Math.min(width-b.r-2,b.x+x));
            b.y = Math.max(b.r+2,Math.min(height-b.r-2,b.y+y));
          }
          moved = true;
        }
      }
      if (!moved) return;
    }
    // Reduce radii only where the plot edge or a held bubble leaves no room to move.
    for (let i = 0; i < circles.length; i++) {
      const {circle:a,held:holdA} = circles[i];
      for (let j = i+1; j < circles.length; j++) {
        const {circle:b,held:holdB} = circles[j];
        const available = Math.max(0,Math.hypot(b.x-a.x,b.y-a.y)-1);
        if (a.r+b.r <= available) continue;
        if (holdA !== holdB) {
          const fixed = holdA ? a : b;
          const free = holdA ? b : a;
          free.r = Math.min(free.r,Math.max(.1,available-fixed.r));
        }
        const scale = Math.max(.001,available/(a.r+b.r));
        if (scale < 1) {
          a.r *= scale;
          b.r *= scale;
        }
      }
    }
  }

  function expand(group) {
    if (!ambientVisible || !openGroup || reducedMotion || (frame !== undefined && expandedGroup === group)) return;
    expandedGroup = group;
    cancelAnimationFrame(frame);
    const start = performance.now();
    const from = new Map(geometry);
    const clamp = (value,r,extent) => Math.max(r+2,Math.min(extent-r-2,value));
    const radius = group && Math.min(group.r*1.28,(Math.min(width,height)/2-4)/1.028);
    const breathingRadius = radius*1.028;
    const cx = group && clamp(from.get(group).x,breathingRadius,width);
    const cy = group && clamp(from.get(group).y,breathingRadius,height);
    const pinnedGroup = pinned && groupByName.get(pinned.group);
    const targets = hierarchy.children.map(item => {
      if (item === group) return [item,{x:cx,y:cy,r:radius}];
      if (item === pinnedGroup) return [item,from.get(item)];
      let x = item.x+16, y = item.y+16, r = item.r;
      if (group) {
        const dx = x-cx, dy = y-cy;
        const distance = Math.hypot(dx,dy);
        const pressure = Math.max(0,1-(distance-item.r)/(radius*2.8));
        r *= 1-Math.min(.26,pressure*.24);
        const push = Math.max(0,radius+r+5-distance)+pressure*8;
        if (distance) {
          x = clamp(x+dx/distance*push,r,width);
          y = clamp(y+dy/distance*push,r,height);
        }
      }
      return [item,{x,y,r}];
    });
    function step(now) {
      if (transitioning) {
        frame = requestAnimationFrame(step);
        return;
      }
      const elapsed = now-start;
      const progress = Math.min(1,elapsed/160);
      const blend = 1-(1-progress)**3;
      const breath = elapsed < 120
        ? .028*Math.sin(elapsed/120*Math.PI/2)
        : .014*(1+Math.cos((elapsed-120)/2400*2*Math.PI));
      targets.forEach(([item,target],index) => {
        const initial = from.get(item);
        const pulse = item === group ? target.r*breath : 0;
        const floating = item !== group && item !== pinnedGroup;
        const period = 3700+(index*719)%2100;
        const x = floating ? clamp(target.x+4.2*Math.sin(now/period+index*2.4),target.r,width) : target.x;
        const y = floating ? clamp(target.y+4.2*Math.sin(now/(period*1.31)+index*1.7),target.r,height) : target.y;
        geometry.set(item,{
          x:initial.x+(x-initial.x)*blend,
          y:initial.y+(y-initial.y)*blend,
          r:initial.r+(target.r-initial.r)*blend+pulse
        });
      });
      separateOverviewBubbles(targets,group,pinnedGroup);
      paint();
      frame = requestAnimationFrame(step);
    }
    frame = requestAnimationFrame(step);
  }

  chartSummary.textContent = openGroup
    ? `${nodes.length.toLocaleString()} of ${(overviewCache?.total ?? researchers.length).toLocaleString()} researchers on the chart. ${scaleByField ? 'Field circle area shows the five-year annual average paper count.' : 'Select a group to explore.'}`
    : 'Circle area represents the number of matching papers. Thicker lines indicate more papers written together.';
  function updateCoauthorFocus() {
    const selected = !openGroup && pinned;
    const showFocusedKey = camera || (focusedGroup && selected);
    const researchersInFocus = [];
    for (const node of nodes) {
      const related = selected && (node === pinned || coauthors.get(pinned.id).has(node.id));
      node.button.classList.toggle('researcher-related',Boolean(related));
      node.button.classList.toggle('researcher-unrelated',Boolean(selected && !related));
      if (showFocusedKey && node.button.tabIndex !== -1 && (selected ? related : camera.ids.has(node.id))) {
        researchersInFocus.push(node);
      }
    }
    renderColorKey(showFocusedKey ? researchersInFocus : focusedGroup ? nodes : []);
    paint();
  }
  function clearSelection() {
    if (pinned) selectResearcher();
    pinned = active = null;
    tip.hidden = true;
    groupTip.hidden = true;
    for (const node of nodes) node.button.setAttribute('aria-pressed','false');
    highlightGroup(undefined);
    if (openGroup) expand();
    updateCoauthorFocus();
  }
  function show(node) {
    groupTip.hidden = true;
    active = node;
    const name = document.createElement('strong');
    name.textContent = node.name;
    const affiliation = document.createElement('span');
    affiliation.textContent = node.institutions.join(' · ');
    const context = document.createElement('span');
    const field = byAccount ? '' : focusedGroup;
    const total = field ? node.totalPaperCount : node.paperCount;
    context.textContent = `${node.field} · ${total} ${total === 1 ? 'paper' : 'papers'}${field ? ' across all fields' : ''}`;
    const latest = researcherPublication(node,field);
    const collaboration = document.createElement('span');
    const count = coauthors.get(node.id).size;
    collaboration.textContent = camera && node.id === camera.researcher.id && count < camera.neighbors.size
      ? `${count} of ${camera.neighbors.size} coauthors shown`
      : count ? `${count} ${count === 1 ? 'coauthor' : 'coauthors'} shown` : 'No coauthors shown';
    tip.replaceChildren(name,affiliation,context,latest,collaboration);
    if (focusedGroup && !byAccount) {
      const related = [...node.fields.keys()].filter(field => field !== node.field);
      if (related.length) {
        const otherFields = document.createElement('span');
        otherFields.textContent = `Other fields across this researcher’s papers: ${related.sort().join(' · ')}`;
        tip.append(otherFields);
      }
    }
    tip.hidden = false;
    highlightGroup(node.group);
    if (node === pinned && openCoauthorGroup?.has(node.id)) {
      const zoom = document.createElement('button');
      zoom.type = 'button';
      zoom.className = 'button';
      zoom.textContent = 'Zoom into coauthor group';
      zoom.addEventListener('click',openCoauthorGroup.get(node.id));
      tip.append(zoom);
    }
  }
  for (const group of hierarchy.children) {
    const layer = document.createElement('div');
    layer.className = 'researcher-network-group';
    layer.style.left = `${(group.x+16-group.r)/width*100}%`;
    layer.style.top = `${(group.y+16-group.r)/height*100}%`;
    layer.style.width = layer.style.height = `${group.r*2/width*100}%`;
    groupLayers.set(group,layer);
  }
  for (const cluster of clusters) {
    const group = hierarchy.children[0];
    cluster.layer = document.createElement('div');
    cluster.layer.className = 'researcher-coauthor-cluster';
    cluster.layer.style.transformOrigin = `${50+(cluster.x-group.x-16)/group.r*50}% ${50+(cluster.y-group.y-16)/group.r*50}%`;
    groupLayers.get(group).append(cluster.layer);
  }
  function updateMark(node) {
    const button = node.button;
    const mark = marks.get(node.id);
    button.classList.toggle('researcher-search-mark',Boolean(mark));
    if (mark) button.style.setProperty('--mark-color',mark.color);
    else button.style.removeProperty('--mark-color');
    button.setAttribute('aria-label',`${node.name}, ${node.field}, ${node.paperCount} ${node.paperCount === 1 ? 'paper' : 'papers'}${mark ? ', search highlight' : ''}`);
  }
  for (const node of nodes) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'researcher-network-node';
    node.button = button;
    updateMark(node);
    const group = groupByName.get(node.group);
    button.style.width = button.style.height = `${node.r/group.r*100}%`;
    button.style.left = `${50+(node.x-group.x-16)/group.r*50}%`;
    button.style.top = `${50+(node.y-group.y-16)/group.r*50}%`;
    button.style.setProperty('--researcher-color',palette.get(focusedGroup ? category(node) : node.group));
    button.dataset.researcher = node.id;
    button.setAttribute('aria-pressed','false');
    button.addEventListener('pointerenter',() => {
      if (!pinned && !camera && !transitioning && !lensMoving) show(node);
    });
    button.addEventListener('focus',() => show(node));
    const zoomCoauthors = openCoauthorGroup?.get(node.id);
    if (zoomCoauthors) button.addEventListener('dblclick',event => {
      event.preventDefault();
      zoomCoauthors();
    });
    button.addEventListener('click',event => {
      if (openGroup) {
        exploreGroup(group,node);
        return;
      }
      if (event.detail > 1 && zoomCoauthors) return;
      if (pinned === node) {
        if (!camera) zoomHint.hidden = true;
        clearSelection();
        return;
      }
      pinned?.button.setAttribute('aria-pressed','false');
      pinned = node;
      selectResearcher(node);
      button.setAttribute('aria-pressed','true');
      show(node);
      updateCoauthorFocus();
      if (zoomCoauthors && !camera) showResearcherZoomHint('Double-click a researcher in this group to zoom in.',event);
    });
    (clusterById.get(node.id)?.layer || groupLayers.get(group)).append(button);
  }
  nodeLayer.replaceChildren(...groupLayers.values());
  let dismissTip;
  function scheduleTipDismissal() {
    clearTimeout(dismissTip);
    dismissTip = setTimeout(() => {
      if (!pinned && !tip.contains(document.activeElement)) clearSelection();
    },450);
  }
  signal.addEventListener('abort',() => clearTimeout(dismissTip),{once:true});
  tip.addEventListener('pointerenter',() => clearTimeout(dismissTip),{signal});
  tip.addEventListener('pointerleave',scheduleTipDismissal,{signal});
  plot.addEventListener('pointerenter',() => clearTimeout(dismissTip),{signal});
  plot.addEventListener('pointerleave',() => {
    expand(pinned ? groupByName.get(pinned.group) : undefined);
    if (pinned) {
      if (active !== pinned || tip.hidden) show(pinned);
    }
    else if (tip.hidden) clearSelection();
    else scheduleTipDismissal();
  },{signal});
  function groupAt(event) {
    if (event.target.closest('button')) return;
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX-bounds.left)*width/bounds.width;
    const y = (event.clientY-bounds.top)*height/bounds.height;
    const contains = item => {
      const circle = geometry.get(item);
      return Math.hypot(x-circle.x,y-circle.y) <= circle.r;
    };
    return expandedGroup && contains(expandedGroup) ? expandedGroup : hierarchy.children.find(contains);
  }
  plot.style.cursor = '';
  {
    let hoveredGroup;
    let magnified = new Set();
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
    function magnifyNearby(event, group) {
      if (focusedGroup) {
        setLens(event);
        return;
      }
      const nearby = new Set();
      if (event?.pointerType === 'mouse' && group && !hoveredCluster && !reduceMotion.matches) {
        const bounds = canvas.getBoundingClientRect();
        const circle = geometry.get(group);
        const scale = circle.r/group.r;
        for (const node of group.data.children) {
          const cluster = clusterById.get(node.id);
          if (cluster) continue;
          const x = bounds.left+(circle.x+(node.x-group.x-16)*scale)/width*bounds.width;
          const y = bounds.top+(circle.y+(node.y-group.y-16)*scale)/height*bounds.height;
          const radius = node.r*scale/width*bounds.width;
          const distance = Math.max(0,Math.hypot(event.clientX-x,event.clientY-y)-radius);
          if (distance >= 35) continue;
          node.button.style.setProperty('--bubble-scale',String(1+.35*(1-distance/35)**2));
          nearby.add(node);
        }
      }
      for (const node of magnified) {
        if (!nearby.has(node)) node.button.style.removeProperty('--bubble-scale');
      }
      magnified = nearby;
    }
    function updateHover(event) {
      if (transitioning || lensMoving) return;
      const label = event.target.closest('.researcher-field-label');
      const researcher = event.target.closest('.researcher-network-node');
      // A zoom can move a different dot under a stationary pointer.
      if ((pinned || camera) && researcher && !event.buttons && (event.movementX || event.movementY)) {
        const node = nodeById.get(researcher.dataset.researcher);
        if (active !== node || tip.hidden) show(node);
      }
      const group = label ? groupByName.get(label.dataset.group)
        : researcher ? groupByName.get(groupById.get(researcher.dataset.researcher)) : groupAt(event);
      plot.style.cursor = openGroup && group && !researcher ? 'zoom-in' : '';
      if (clusters.length && !camera && event.pointerType === 'mouse') {
        const bounds = canvas.getBoundingClientRect();
        const x = (event.clientX-bounds.left)*width/bounds.width;
        const y = (event.clientY-bounds.top)*height/bounds.height;
        let next = researcher ? clusterById.get(researcher.dataset.researcher) : undefined;
        const distanceToMember = (cluster,member) => {
          const mx = cluster.x+cluster.dx+(member.x-cluster.x)*cluster.scale;
          const my = cluster.y+cluster.dy+(member.y-cluster.y)*cluster.scale;
          return Math.hypot(x-mx,y-my)-member.r*cluster.scale;
        };
        if (!label) {
          const unitsPerPixel = width/bounds.width;
          if (hoveredCluster?.members.some(member => distanceToMember(hoveredCluster,member) < 36*unitsPerPixel)) {
            next = hoveredCluster;
          } else if (!next) {
            let closest = 24*unitsPerPixel;
            for (const cluster of clusters) {
              for (const member of cluster.members) {
                const distance = distanceToMember(cluster,member);
                if (distance < closest) {
                  next = cluster;
                  closest = distance;
                }
              }
            }
          }
        }
        hoveredCluster = next;
      }
      magnifyNearby(event,group);
      if (group === hoveredGroup) return;
      hoveredGroup = group;
      expand(event.pointerType === 'mouse' && group ? group : pinned ? groupByName.get(pinned.group) : undefined);
      if (group) {
        if (!tip.hidden && active?.group === group.data.name) highlightGroup(group.data.name);
        else showGroupTip(group);
      }
      else if (pinned) show(pinned);
      else clearSelection();
    }
    plot.addEventListener('pointerenter',updateHover,{signal});
    let hoverFrame, latestPointer;
    plot.addEventListener('pointermove',event => {
      latestPointer = event;
      if (hoverFrame !== undefined) return;
      hoverFrame = requestAnimationFrame(() => {
        hoverFrame = undefined;
        updateHover(latestPointer);
      });
    },{signal});
    signal.addEventListener('abort',() => cancelAnimationFrame(hoverFrame),{once:true});
    plot.addEventListener('pointerleave',() => {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = undefined;
      magnifyNearby();
      hoveredGroup = undefined;
      hoveredCluster = undefined;
      plot.style.cursor = '';
    },{signal});
    if (openGroup) plot.addEventListener('click',event => {
      const group = groupAt(event);
      if (group) exploreGroup(group);
    },{signal});
  }
  document.addEventListener('click',event => {
    if (event.target.closest('.researcher-network-node, .researcher-field-label, #researcher-network-legend button, #researcher-network-tip')) return;
    if (pinned && !plot.contains(event.target)) return;
    if (focusedGroup && links.length && plot.contains(event.target) && coauthorLinkAt(event)) return;
    if (!camera && plot.contains(event.target)) {
      clearTimeout(researcherHintTimer);
      $('researcher-zoom-hint').hidden = true;
    }
    groupTip.hidden = true;
    if (active) clearSelection();
  },{signal});
  document.addEventListener('keydown',event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    groupTip.hidden = true;
    if (active) clearSelection();
  },{signal});
  paint();
  function pinInView(id) {
    pinned?.button.setAttribute('aria-pressed','false');
    pinned = nodeById.get(id) || null;
    if (pinned) {
      pinned.button.setAttribute('aria-pressed','true');
      show(pinned);
    } else {
      active = null;
      tip.hidden = groupTip.hidden = true;
    }
    updateCoauthorFocus();
  }
  if (focusedGroup) {
    const group = hierarchy.children[0];
    const original = geometry.get(group);
    function updateCameraTabStops() {
      const view = geometry.get(group);
      for (const node of nodes) {
        const position = lensPosition(node);
        const x = view.x+(position.x-original.x)*view.r/original.r;
        const y = view.y+(position.y-original.y)*view.r/original.r;
        node.button.tabIndex = camera && (x < 0 || x > width || y < 0 || y > height) ? -1 : 0;
      }
    }
    let drag, suppressClick = false;
    function setCamera(next, selectedId) {
      cancelAnimationFrame(frame);
      drag = undefined;
      suppressClick = false;
      camera = next;
      zoomHint.hidden = true;
      updateCameraHint();
      lensMoving = true;
      syncDrift();
      const from = geometry.get(group);
      let to = original;
      if (camera) {
        const center = nodeById.get(camera.researcher.id);
        const origin = lensPosition(center);
        const neighbors = coauthors.get(center.id);
        const focus = nodes.filter(node => node === center || neighbors.has(node.id)).map(lensPosition);
        const reachX = d3.max(focus,p => Math.abs(p.x-origin.x)+p.r);
        const reachY = d3.max(focus,p => Math.abs(p.y-origin.y)+p.r);
        const fitScale = Math.min(5,width*.36/reachX,height*.36/reachY);
        const scale = camera.scale = Math.min(12,Math.max(camera.minimumScale || 1.5,fitScale));
        to = {
          x:width/2+(original.x-origin.x)*scale+(camera.panX || 0),
          y:height/2+(original.y-origin.y)*scale+(camera.panY || 0),
          r:original.r*scale
        };
      }
      pinInView(selectedId);
      const start = performance.now();
      function move(now) {
        const progress = reducedMotion || from === to ? 1 : Math.min(1,Math.max(0,(now-start)/440));
        const blend = 1-(1-progress)**3;
        geometry.set(group,progress === 1 ? to : {
          x:from.x+(to.x-from.x)*blend,
          y:from.y+(to.y-from.y)*blend,
          r:from.r+(to.r-from.r)*blend
        });
        paint();
        if (progress < 1) frame = requestAnimationFrame(move);
        else {
          lensMoving = false;
          updateCameraTabStops();
          updateCoauthorFocus();
          syncDrift();
        }
      }
      move(start);
    }
    plot.addEventListener('pointerdown',event => {
      if (!event.isPrimary || event.button !== 0) return;
      suppressClick = false;
      if (!camera || lensMoving) return;
      const rect = plot.getBoundingClientRect();
      drag = {id:event.pointerId,x:event.clientX,y:event.clientY,sx:width/rect.width,sy:height/rect.height};
    },{signal});
    plot.addEventListener('pointermove',event => {
      if (drag?.id !== event.pointerId) return;
      const dx = event.clientX-drag.x, dy = event.clientY-drag.y;
      if (!suppressClick && Math.hypot(dx,dy) < 5) return;
      if (!suppressClick) plot.setPointerCapture(event.pointerId);
      suppressClick = true;
      const view = geometry.get(group);
      view.x += dx*drag.sx;
      view.y += dy*drag.sy;
      camera.panX = (camera.panX || 0)+dx*drag.sx;
      camera.panY = (camera.panY || 0)+dy*drag.sy;
      drag.x = event.clientX;
      drag.y = event.clientY;
      paint();
    },{signal});
    for (const type of ['pointerup','pointercancel','lostpointercapture','pointerleave']) {
      plot.addEventListener(type,event => {
        if (drag?.id !== event.pointerId || (type === 'pointerleave' && plot.hasPointerCapture(event.pointerId))) return;
        drag = undefined;
        if (suppressClick) {
          updateCameraTabStops();
          updateCoauthorFocus();
        }
      },{signal});
    }
    for (const type of ['click','dblclick']) {
      plot.addEventListener(type,event => {
        if (suppressClick && event.detail) event.stopImmediatePropagation();
      },{capture:true,signal});
    }
    registerFieldView({
      contains:id => groupById.has(id),
      setCamera,
      updateMarks() {
        for (const node of nodes) updateMark(node);
        groupMarks.set(focusedGroup,nodes.filter(node => marks.has(node.id)));
        setGroupLabel(chartTitle,focusedGroup,focusedGroup);
      }
    });
    if (camera) setCamera(camera,pinnedId);
    else if (pinnedId) pinInView(pinnedId);
  } else if (pinnedId) pinInView(pinnedId);
  if (zoomFrom && !reducedMotion) {
    const zoomingOut = zoomFrom.scale > 1;
    const easing = 'cubic-bezier(.16,.84,.25,1)';
    let start = `translate(${(zoomFrom.x-.5)*100}%, ${(zoomFrom.y-.5)*100}%) scale(${zoomFrom.scale})`;
    if (pinned && sourceBounds?.width) {
      const to = pinned.button.getBoundingClientRect();
      const box = plot.getBoundingClientRect();
      if (to.width && box.width) {
        // Map the detailed node's center onto the live overview node at the handoff.
        const scale = zoomFrom.scale*sourcePlotWidth/box.width;
        const cx = box.left+box.width/2, cy = box.top+box.height/2;
        const dx = sourceBounds.left+sourceBounds.width/2-cx-(to.left+to.width/2-cx)*scale;
        const dy = sourceBounds.top+sourceBounds.height/2-cy-(to.top+to.height/2-cy)*scale;
        start = `translate(${dx}px,${dy}px) scale(${scale})`;
        const size = sourceBounds.width*sourceMagnification/(to.width*scale);
        const resize = pinned.button.animate([
          {transform:`translate(-50%,-50%) scale(${size})`},
          {transform:'translate(-50%,-50%) scale(1)'}
        ],{duration:620,easing});
        signal.addEventListener('abort',() => resize.cancel(),{once:true});
      }
    }
    const zoom = plot.animate([
      {transform:start,opacity:sourceBounds ? 1 : .8,easing},
      {transform:`scale(${zoomingOut ? .985 : 1.035})`,opacity:1,offset:.78,easing:'ease-out'},
      {transform:'none',opacity:1}
    ],{duration:620});
    if (sourceBounds) {
      transitioning = true;
      zoom.finished.then(() => { transitioning = false; },() => {});
      if (document.activeElement === document.body || plot.contains(document.activeElement)) {
        $('researcher-groups-back').focus({preventScroll:true});
      }
    }
    signal.addEventListener('abort',() => zoom.cancel(),{once:true});
  }
  if (motion) {
    const options = {duration,easing:'cubic-bezier(.22,.72,.25,1)'};
    const targets = nodes.map(node => node.button.getBoundingClientRect());
    const animations = [];
    nodes.forEach((node,index) => {
      const old = previous.get(node.id);
      const next = targets[index];
      if (!old || !next.width) return;
      const dx = old.x+old.width/2-next.x-next.width/2;
      const dy = old.y+old.height/2-next.y-next.height/2;
      animations.push(node.button.animate([
        {transform:`translate(-50%,-50%) translate(${dx}px,${dy}px) scale(${old.width/next.width})`},
        {transform:'translate(-50%,-50%)'}
      ],options));
    });
    transitioning = animations.length > 0;
    Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      transitioning = false;
    });
  }
  const groupNumbers = new Map(hierarchy.children.map((group,index) => [group.data.name,index+1]));
  const legendNumbers = new Map();
  $('researcher-network-legend').replaceChildren(...(focusedGroup ? [] : fields).map(name => {
    const color = palette.get(name);
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const swatch = document.createElement('span');
    swatch.style.background = color;
    swatch.setAttribute('aria-hidden','true');
    const number = document.createElement('small');
    number.className = 'researcher-legend-number';
    number.textContent = groupNumbers.get(name);
    number.hidden = true;
    legendNumbers.set(name,number);
    button.append(swatch,number,name);
    for (const event of ['pointerenter','focus','click']) {
      button.addEventListener(event,() => showGroupTip(groupByName.get(name)));
    }
    item.append(button);
    return item;
  }));

  function useNumberLabel(label,name) {
    setGroupLabel(label,name,groupNumbers.get(name));
    label.classList.add('researcher-number-label');
    label.style.width = 'auto';
    legendNumbers.get(name).hidden = false;
  }

  function placeLabels() {
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    if (!plotWidth || !plotHeight || (plotWidth === labelWidth && plotHeight === labelHeight)) return;
    labelWidth = plotWidth;
    labelHeight = plotHeight;
    const cached = overviewCache?.labels;
    if (cached && cached.width === plotWidth && cached.height === plotHeight) {
      for (const label of fieldLabels.children) {
        const name = label.dataset.group;
        const {left,top,numbered} = cached.positions.get(name);
        if (numbered) useNumberLabel(label,name);
        label.style.left = left;
        label.style.top = top;
      }
      labelConnectors = cached.connectors.map(({name,...line}) => ({group:groupByName.get(name),...line}));
      paint();
      return;
    }
    const rectangles = [];
    labelConnectors = [];
    const bounds = nodes.map(node => ({
      x:node.x/width*plotWidth,y:node.y/height*plotHeight,r:node.r/width*plotWidth,
    }));
    function intersectsCircle(box,{x,y,r}) {
      const dx = x-Math.max(box.left,Math.min(x,box.right));
      const dy = y-Math.max(box.top,Math.min(y,box.bottom));
      return dx*dx+dy*dy < (r+1)**2;
    }
    for (const label of fieldLabels.children) {
      const name = label.dataset.group;
      const group = groupByName.get(name);
      const number = legendNumbers.get(name);
      const x = (group.x+16)/width*plotWidth;
      const y = (group.y+16)/height*plotHeight;
      const radius = group.r/width*plotWidth;
      setGroupLabel(label,name,name);
      if (byAccount) label.style.width = `${Math.min(160,group.r*1.8)/width*100}%`;
      label.classList.remove('researcher-number-label');
      if (!number) continue;
      number.hidden = true;

      function findPosition(rings, angles) {
        const w = label.offsetWidth, h = label.offsetHeight;
        for (const gap of rings) {
          for (const angle of angles) {
            const dx = Math.sin(angle), dy = -Math.cos(angle);
            const padding = Math.abs(dx)*w/2+Math.abs(dy)*h/2;
            const left = Math.max(2,Math.min(plotWidth-w-2,x+dx*(radius+padding+gap)-w/2));
            const top = Math.max(2,Math.min(plotHeight-h-2,y+dy*(radius+padding+gap)-h/2));
            const box = {left,top,right:left+w,bottom:top+h};
            if (!rectangles.some(other => box.left < other.right+2 && box.right+2 > other.left &&
                box.top < other.bottom+2 && box.bottom+2 > other.top) &&
                !bounds.some(node => intersectsCircle(box,node))) return box;
          }
        }
        return null;
      }

      const angles = [0,-0.35,0.35,-0.7,0.7,-1.1,1.1,-1.6,1.6,-2.2,2.2,Math.PI];
      let position = findPosition([0,5,10],angles);
      if (!position) {
        useNumberLabel(label,name);
        const extraRings = Array.from({length:Math.ceil(plotWidth/10)},(_,i) => 42+i*10);
        const extraAngles = Array.from({length:36},(_,i) => i*Math.PI/18);
        position = findPosition([-3,1,5,9,14,20,27,35],angles) || findPosition(extraRings,extraAngles);
      }
      if (!position) {
        const w = label.offsetWidth, h = label.offsetHeight;
        let nearest = Infinity;
        for (let top = 2; top+h <= plotHeight-2; top += 3) {
          for (let left = 2; left+w <= plotWidth-2; left += 3) {
            const distance = (left+w/2-x)**2+(top+h/2-y)**2;
            if (distance >= nearest) continue;
            const box = {left,top,right:left+w,bottom:top+h};
            if (rectangles.some(other => box.left < other.right+2 && box.right+2 > other.left &&
                box.top < other.bottom+2 && box.bottom+2 > other.top) ||
                bounds.some(node => intersectsCircle(box,node))) continue;
            nearest = distance;
            position = box;
          }
        }
        if (!position) {
          const left = Math.max(2,Math.min(plotWidth-w-2,x-w/2));
          const top = Math.max(2,y-radius-h/2);
          position = {left,top,right:left+w,bottom:top+h};
        }
      }
      label.style.left = `${position.left}px`;
      label.style.top = `${position.top}px`;
      rectangles.push(position);
      const dx = (position.left+position.right)/2-x;
      const dy = (position.top+position.bottom)/2-y;
      const distance = Math.hypot(dx,dy);
      if (distance > radius+(position.bottom-position.top)+5) {
        labelConnectors.push({
          group,
          fromX:(x+dx*radius/distance)/plotWidth*width,
          fromY:(y+dy*radius/distance)/plotHeight*height,
          toX:(x+dx)/plotWidth*width,
          toY:(y+dy)/plotHeight*height,
        });
      }
    }
    if (overviewCache) {
      overviewCache.labels = {width:plotWidth,height:plotHeight,
        positions:new Map([...fieldLabels.children].map(label => [label.dataset.group,{
          left:label.style.left,top:label.style.top,numbered:label.classList.contains('researcher-number-label')
        }])),
        connectors:labelConnectors.map(({group,...line}) => ({name:group.data.name,...line}))};
    }
    paint();
  }
  placeLabels();
  if (!reducedMotion && (openGroup || clusters.length)) {
    let intersects = false;
    function syncMotion() {
      const visible = intersects && !document.hidden && !signal.aborted;
      if (visible === ambientVisible) return;
      ambientVisible = visible;
      if (openGroup) {
        cancelAnimationFrame(frame);
        frame = undefined;
        if (visible) expand(expandedGroup);
      } else syncDrift();
    }
    const observer = new IntersectionObserver(([entry]) => {
      intersects = entry.isIntersecting && entry.intersectionRect.height > 0;
      syncMotion();
    });
    observer.observe(plot);
    document.addEventListener('visibilitychange',syncMotion,{signal});
    signal.addEventListener('abort',() => observer.disconnect(),{once:true});
  }
  const resizeObserver = new ResizeObserver(entries => {
    for (const {target} of entries) {
      if (target === fieldKey) updateColorKeyDisclosure();
      else placeLabels();
    }
  });
  resizeObserver.observe(plot);
  if (focusedGroup) resizeObserver.observe(fieldKey);
  signal.addEventListener('abort',() => {
    resizeObserver.disconnect();
  },{once:true});
}

function prefetchSection(toggle, load) {
  function prefetch() {
    const connection = navigator.connection;
    if (document.hidden || connection?.saveData || /^(slow-)?2g$/.test(connection?.effectiveType || '')) return;
    load().catch(() => {});
  }
  toggle.addEventListener('pointerenter', prefetch);
  toggle.addEventListener('focus', prefetch);
  const observe = () => {
    if (typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      if (typeof requestIdleCallback === 'function') requestIdleCallback(prefetch);
      else setTimeout(prefetch, 500);
    }, {rootMargin:'400px'});
    observer.observe(toggle);
  };
  if (document.readyState === 'complete') observe();
  else window.addEventListener('load', observe, {once:true});
}

function initRecentResearchers(onGroupChange, onFieldBubbleChange, onResearcherFieldChange) {
  const list = $('dashboard-researchers-list');
  if (!list) return () => {};
  const status = $('dashboard-researchers-status');
  const more = $('dashboard-researchers-more');
  const browse = $('dashboard-researchers-browse');
  const section = $('researcher-section-body');
  let pendingSelection;
  let resizePending = false;
  const pageSize = 6;
  let visible = pageSize;
  let version = 0;
  let matches = [];
  let researcherDateRange = '';
  const networkFiles = new Map();
  let overviewTotal;
  let loadDetails;
  let previewPages, pagedGroup, groupPageRequest = 0;
  let packingController;
  const layouts = new Map();
  let overviewCache;
  let pinnedResearcherId;
  let grouping = 'field';
  let paperAuthors = [];
  let groupPapers = [];
  const groupingControls = $('researcher-grouping');
  const networkFilters = $('researcher-network-filters');
  const minPapersInput = $('researcher-min-papers');
  const withCoauthors = $('researcher-with-coauthors');
  let minPapers = 1;
  let activeGroup = '';
  let bubbleField = '';
  let researcherField = '';
  let unfilteredGroupMembers = [], groupMembers = [], accountMembers = new Set();
  let orderedMembers, orderedPageSize;
  const coauthorBack = $('researcher-coauthor-back');
  let activeCamera;
  let fieldView;
  let groupNeighbors = new Map();
  const navigation = $('researcher-group-navigation');
  const previousPage = $('researcher-group-prev');
  const nextPage = $('researcher-group-next');
  const pageStatus = $('researcher-group-page');
  let groupPage = 0;
  let paperResearcher;
  let paperPageResearchers;
  const search = $('researcher-search');
  const searchStatus = $('researcher-search-status');
  const chartQuery = $('researcher-chart-query');
  const chartResults = $('researcher-chart-results');
  const chartSearchStatus = $('researcher-chart-search-status');
  const clearHighlight = $('researcher-chart-clear');
  const markedResearchers = new Map();
  const markColors = ['#ffca43','#43d6ed','#ff82be','#8ce36c','#bca8ff'];
  const markedList = $('researcher-chart-marked');
  const searchBatchSize = 8;
  let visibleChartResults = searchBatchSize;
  const normalize = value => value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase();
  function renderChartSearch() {
    const query = normalize(chartQuery.value.trim());
    const searchable = (activeGroup && grouping === 'field') || minPapers > 1 || withCoauthors.checked ? groupMembers : matches;
    const results = query ? searchable.filter(researcher => researcher.searchName.includes(query)) : [];
    const current = new Map();
    if (markedResearchers.size) {
      for (const researcher of searchable) {
        if (markedResearchers.has(researcher.id)) current.set(researcher.id,researcher);
        if (current.size === markedResearchers.size) break;
      }
    }
    const full = markedResearchers.size >= markColors.length;
    const hasMore = results.length > visibleChartResults;
    clearHighlight.hidden = !markedResearchers.size;
    chartSearchStatus.textContent = query
      ? results.length ? `${results.length.toLocaleString()} matches${hasMore ? ' · showing first ' + visibleChartResults : ''}. Select a name to open their network.` : 'No researchers match the current filters.'
      : markedResearchers.size ? `${markedResearchers.size} of ${markColors.length} highlighted` : '';
    if (full) chartSearchStatus.textContent += ' · Remove a highlight to add another.';
    markedList.replaceChildren(...[...markedResearchers].map(([id,{name,color}]) => {
      const item = document.createElement('li');
      const researcher = current.get(id);
      const star = document.createElement('span');
      star.className = 'researcher-mark-star';
      star.style.setProperty('--mark-color',color);
      star.textContent = '★';
      star.setAttribute('aria-hidden','true');
      const caption = document.createElement('span');
      caption.textContent = `${name} · ${researcher ? grouping === 'field' ? researcher.field : researcher.institutions[0] : 'Outside current filters'}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label',`Remove highlight for ${name}`);
      remove.addEventListener('click',() => {
        markedResearchers.delete(id);
        redrawAfterRemovingHighlight();
      });
      item.append(star,caption,remove);
      return item;
    }));
    markedList.hidden = !markedResearchers.size;
    chartResults.replaceChildren(...results.slice(0,visibleChartResults).map(researcher => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `${researcher.name} · ${researcher.institutions.join(' · ')}`;
      button.addEventListener('click',() => {
        if (!full && !markedResearchers.has(researcher.id)) {
          const usedColors = new Set([...markedResearchers.values()].map(mark => mark.color));
          markedResearchers.set(researcher.id,{name:researcher.name,color:markColors.find(color => !usedColors.has(color))});
        }
        chartQuery.value = '';
        if (!activeGroup || !groupNeighbors.has(researcher.id)) {
          selectGroup(grouping === 'account' ? researcher.institutions[0] : researcher.field);
          visible = pageSize;
          render();
        }
        zoomCoauthors(researcher,{fromSearch:true});
        chartQuery.focus({preventScroll:true});
      });
      item.append(button);
      return item;
    }));
    if (hasMore) {
      const item = document.createElement('li');
      const moreResults = document.createElement('button');
      moreResults.type = 'button';
      moreResults.textContent = 'Show more matches';
      moreResults.addEventListener('click',() => {
        const firstNew = visibleChartResults;
        visibleChartResults += searchBatchSize;
        renderChartSearch();
        chartResults.children[firstNew].querySelector('button').focus();
      });
      item.append(moreResults);
      chartResults.append(item);
    }
    chartResults.hidden = !results.length;
  }
  chartQuery.addEventListener('input', async () => {
    if (loadDetails && !await loadDetails()) return;
    visibleChartResults = searchBatchSize;
    renderChartSearch();
  });
  chartQuery.addEventListener('keydown',event => {
    if (event.key === 'Enter' && chartResults.children.length === 1) chartResults.querySelector('button').click();
  });
  function redrawAfterRemovingHighlight() {
    drawPacking();
    chartQuery.focus({preventScroll:true});
  }
  clearHighlight.addEventListener('click',() => {
    markedResearchers.clear();
    chartQuery.value = '';
    redrawAfterRemovingHighlight();
  });
  function selectGroup(group) {
    if (group !== activeGroup) $('researcher-field-key-toggle').setAttribute('aria-expanded','false');
    activeGroup = group;
    accountMembers = new Set();
    groupPapers = paperAuthors;
    unfilteredGroupMembers = matches;
    if (group && grouping === 'field') {
      groupPapers = paperAuthors.filter(paper => fieldGroups(paper.fields).includes(group));
      const fieldAuthors = new Map();
      // Papers are newest first. Count each author's work in the selected field.
      for (const paper of groupPapers) {
        for (const id of paper.authors) {
          const author = fieldAuthors.get(id);
          if (author) author.paperCount++;
          else fieldAuthors.set(id,{fieldPaper:paper,paperCount:1});
        }
      }
      unfilteredGroupMembers = matches.filter(member => fieldAuthors.has(member.id))
        .map(member => ({...member,totalPaperCount:member.paperCount,...fieldAuthors.get(member.id)}));
    } else if (group) {
      accountMembers = new Set(matches.filter(member => member.institutions.includes(group)).map(member => member.id));
      const connected = new Set(accountMembers);
      for (const {authors} of paperAuthors) {
        if (authors.some(id => accountMembers.has(id))) for (const id of authors) connected.add(id);
      }
      unfilteredGroupMembers = matches.filter(researcher => connected.has(researcher.id));
    }
    filterGroupMembers();
  }
  function filterGroupMembers() {
    groupPage = 0;
    orderedMembers = undefined;
    activeCamera = undefined;
    fieldView = undefined;
    groupMembers = minPapers === 1 ? unfilteredGroupMembers
      : unfilteredGroupMembers.filter(member => member.paperCount >= minPapers);
    if (withCoauthors.checked) {
      const eligible = new Set(groupMembers.map(member => member.id));
      const connected = new Set();
      for (const {authors} of groupPapers) {
        // Each paper already contains distinct author IDs within the dashboard selection.
        const ids = authors.filter(id => eligible.has(id));
        if (ids.length > 1) for (const id of ids) connected.add(id);
      }
      groupMembers = groupMembers.filter(member => connected.has(member.id));
    }
    updateGroupNeighbors();
  }
  function updateGroupNeighbors() {
    const members = activeGroup ? groupMembers : [];
    groupNeighbors = new Map(members.map(member => [member.id,new Set()]));
    if (!members.length) return;
    for (const {authors} of groupPapers) {
      const ids = authors.filter(id => groupNeighbors.has(id));
      for (const [index,id] of ids.entries()) {
        for (let j = index+1; j < ids.length; j++) {
          const other = ids[j];
          groupNeighbors.get(id).add(other);
          groupNeighbors.get(other).add(id);
        }
      }
    }
  }
  let papersFollowNetwork = false;
  function drawPacking(options) {
    drawNetwork(options);
    syncGroupPapers();
  }
  function drawNetwork({animate = false, zoomFrom, selectedId = zoomFrom?.researcherId, controller} = {}) {
    fieldView = undefined;
    paperResearcher = selectedId ? groupMembers.find(({id}) => id === selectedId) : undefined;
    pinnedResearcherId = paperResearcher?.id ?? activeCamera?.researcher.id;
    renderChartSearch();
    if (!controller) {
      packingController?.abort();
      packingController = new AbortController();
    }
    const group = activeGroup;
    const pageSize = matchMedia('(max-width:760px)').matches ? 96 : 240;
    if (group && !pagedGroup && (!orderedMembers || orderedPageSize !== pageSize)) {
      orderedPageSize = pageSize;
      orderedMembers = orderResearcherPages(groupMembers,pageSize,accountMembers,groupNeighbors);
    }
    const members = group && !pagedGroup ? orderedMembers : groupMembers;
    const locateId = paperResearcher?.id ?? activeCamera?.researcher.id;
    if (locateId && !pagedGroup) {
      const index = members.findIndex(member => member.id === locateId);
      if (index !== -1) groupPage = Math.floor(index/pageSize);
    }
    const memberCount = pagedGroup?.total ?? members.length;
    const pages = Math.ceil(memberCount/pageSize);
    groupPage = Math.max(0,Math.min(groupPage,pages-1));
    const start = groupPage*pageSize;
    const chartMatches = group && !pagedGroup ? members.slice(start,start+pageSize) : members;
    paperPageResearchers = group && pages > 1 ? new Set(chartMatches.map(member => member.id)) : undefined;
    // Resizing can put the pinned researcher and the camera center on different pages.
    if (activeCamera && !chartMatches.some(member => member.id === activeCamera.researcher.id)) activeCamera = undefined;
    function updateNavigation() {
      coauthorBack.hidden = !activeCamera;
      navigation.hidden = !group;
      previousPage.hidden = nextPage.hidden = !group || pages < 2;
      pageStatus.hidden = !group || pages === 0;
      previousPage.disabled = Boolean(activeCamera) || groupPage === 0;
      nextPage.disabled = Boolean(activeCamera) || groupPage+1 >= pages;
      if (!pageStatus.hidden) {
        const range = `${(start+1).toLocaleString()}–${(start+chartMatches.length).toLocaleString()} of ${memberCount.toLocaleString()} researchers`;
        pageStatus.textContent = pages > 1
          ? `${range} · Page ${groupPage+1} of ${pages}`
          : range;
      }
    }
    if (!zoomFrom?.preview) updateNavigation();
    const coauthorActions = new Map();
    for (const member of group ? chartMatches : []) {
      if (!(pagedGroup ? member.coauthorCount : groupNeighbors.get(member.id)?.size)) continue;
      coauthorActions.set(member.id,async () => {
        if (loadDetails && !await loadDetails()) return;
        zoomCoauthors(member);
        coauthorBack.focus({preventScroll:true});
      });
    }
    if (!group) {
      const key = JSON.stringify([grouping,pageSize,minPapers,withCoauthors.checked,pinnedResearcherId,[...markedResearchers.keys()]]);
      if (key !== overviewCache?.key) overviewCache = {key,total:overviewTotal};
    }
    const {signal} = packingController;
    renderResearcherPacking(chartMatches,groupPapers,signal,{
      grouping, animate, zoomFrom, camera:activeCamera, focusedGroup:group, openCoauthorGroup:coauthorActions, layouts,
      overviewCache:group ? undefined : overviewCache, limit:group ? chartMatches.length : pageSize,
      commitNavigation:zoomFrom?.preview ? () => { render(); updateNavigation(); } : undefined,
      registerFieldView(view) { fieldView = {...view,updateNavigation}; },
      marks:markedResearchers, pinnedId:pinnedResearcherId,
      openGroup:group ? null : openChartGroup,
      selectResearcher(researcher) {
        pinnedResearcherId = researcher?.id;
        paperResearcher = researcher;
        syncGroupPapers();
      }
    }).catch(error => {
      if (signal.aborted) return;
      zoomFrom?.preview?.cancel();
      $('researcher-network-plot').inert = false;
      $('researcher-network-plot').removeAttribute('aria-busy');
      $('researcher-network').hidden = true;
      status.textContent = 'Researcher network could not be displayed.';
      console.error(error);
    });
  }
  async function showGroupPage(name, index, origin) {
    if (!previewPages || !Object.hasOwn(previewPages.groups,name)) return false;
    const preview = previewPages;
    const [id,total,locations] = preview.groups[name];
    const size = matchMedia('(max-width:760px)').matches ? 96 : 240;
    index ??= locations[origin?.researcherId]?.[size] ?? 0;
    index = Math.max(0,Math.min(index,Math.ceil(total/size)-1));
    const request = ++groupPageRequest;
    const selectionVersion = version;
    const plot = $('researcher-network-plot');
    plot.inert = true;
    plot.setAttribute('aria-busy','true');
    status.textContent = 'Loading researchers…';
    try {
      const page = await networkFile(`${preview.path}/${id}/${size}/${index}.json`);
      if (request !== groupPageRequest || selectionVersion !== version || preview !== previewPages || section.hidden) return true;
      pagedGroup = {total,size};
      activeGroup = name;
      groupPage = index;
      groupMembers = unfilteredGroupMembers = page.researchers.map(
        ([id,name,institutions,published,doi,title,totalPaperCount,field,paperCount,latest,fields,coauthorCount]) =>
          ({id,name,institutions,published,doi,title,totalPaperCount,field,paperCount,coauthorCount,
            searchName:normalize(name),fields:new Set(fields),
            fieldPaper:{published:latest[0],doi:latest[1],title:latest[2]}}));
      groupPapers = page.papers.map(([authors,doi,chunk]) => ({authors,doi,chunk}));
      activeCamera = undefined;
      if (origin && !origin.researcherId) {
        bubbleField = name;
        onFieldBubbleChange(name);
      } else if (origin?.researcherId && researcherField !== name) {
        researcherField = name;
        onResearcherFieldChange(name);
      }
      visible = pageSize;
      drawPacking({zoomFrom:origin});
      render();
      return true;
    } catch {
      if (request !== groupPageRequest || selectionVersion !== version) return true;
      plot.inert = false;
      plot.removeAttribute('aria-busy');
      status.textContent = 'Group page is temporarily unavailable.';
      return false;
    }
  }
  async function openChartGroup(name,origin) {
    if (await showGroupPage(name,undefined,origin)) {
      $('researcher-groups-back').focus({preventScroll:true});
      return;
    }
    if (loadDetails && !await loadDetails()) return;
    const back = $('researcher-groups-back');
    if (!origin.sourceButton || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      changeGroup(name,true,origin);
      back.focus({preventScroll:true});
      return;
    }
    const plot = $('researcher-network-plot');
    const from = getComputedStyle(plot).transform;
    const dot = origin.sourceButton.getBoundingClientRect();
    packingController.abort();
    const controller = packingController = new AbortController();
    const box = plot.getBoundingClientRect();
    const dx = box.left+box.width/2-dot.left-dot.width/2;
    const dy = box.top+box.height/2-dot.top-dot.height/2;
    plot.inert = true;
    plot.setAttribute('aria-busy','true');
    origin.preview = plot.animate([
      {transform:from},
      {transform:`translate(${dx*.65}px,${dy*.65}px) scale(1.45)`}
    ],{duration:620,easing:'ease-out',fill:'forwards'});
    const cancelEntry = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      drawNetwork();
      plot.querySelector(`[data-researcher="${CSS.escape(origin.researcherId)}"]`)?.focus({preventScroll:true});
    };
    document.addEventListener('keydown',cancelEntry,{signal:controller.signal});
    controller.signal.addEventListener('abort',() => {
      origin.preview.cancel();
      plot.inert = false;
      plot.removeAttribute('aria-busy');
    },{once:true});
    // Let the browser present the selected dot and start the compositor animation first.
    try { await origin.preview.ready; } catch { return; }
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve,0)));
    if (controller.signal.aborted) return;
    document.removeEventListener('keydown',cancelEntry);
    changeGroup(name,true,origin,controller);
  }
  function changeGroup(name, animate = false, zoomFrom, controller) {
    const nextResearcherField = name && grouping === 'field' && zoomFrom?.researcherId ? name : '';
    if (nextResearcherField !== researcherField) {
      researcherField = nextResearcherField;
      onResearcherFieldChange(researcherField);
    }
    if (name && grouping === 'field' && zoomFrom && !zoomFrom.researcherId) {
      bubbleField = name;
      onFieldBubbleChange(name);
    } else if (!name && bubbleField) {
      bubbleField = '';
      onFieldBubbleChange('');
    }
    selectGroup(name);
    visible = pageSize;
    drawPacking({animate,zoomFrom,controller});
    if (!zoomFrom?.preview) render();
  }
  function syncGroupPapers() {
    papersFollowNetwork = true;
    if (paperResearcher) {
      const {id,name} = paperResearcher;
      const selected = groupPapers.filter(({authors}) => authors.includes(id));
      const dois = new Set(selected.map(({doi}) => doi.toLowerCase()));
      const chunks = [...new Set(selected.map(({chunk}) => chunk))];
      const legacy = chunks.includes(undefined);
      const topic = grouping === 'field' ? activeGroup : '';
      onGroupChange({label:`Researcher: ${name}`,key:JSON.stringify(['researcher',id,topic]),topic,dois,chunks,legacy});
      return;
    }
    const group = activeGroup;
    const coauthors = activeCamera?.ids;
    const account = grouping === 'account' ? group : '';
    const topic = grouping === 'field' && !bubbleField ? group : '';
    const pageResearchers = coauthors || bubbleField ? undefined : paperPageResearchers;
    let scope;
    if (account || topic || coauthors || pageResearchers) {
      const label = coauthors ? `Coauthor group: ${activeCamera.researcher.name} and coauthors`
        : pageResearchers ? `Researchers on chart page ${groupPage+1}` : group;
      scope = {label,account,topic,legacy:groupPapers.length > 0 && groupPapers[0].chunk === undefined,key:JSON.stringify([
        grouping,group,activeCamera?.researcher.id,pageResearchers && [...pageResearchers]
      ])};
      if (coauthors || pageResearchers) {
        scope.dois = new Set(groupPapers.filter(({authors}) => coauthors
          ? authors.filter(id => coauthors.has(id)).length >= 2
          : authors.some(id => pageResearchers.has(id))
        ).map(({doi}) => doi.toLowerCase()));
      }
    }
    onGroupChange(scope);
  }
  function zoomCoauthors(researcher,{fromSearch = false} = {}) {
    const neighbors = groupNeighbors.get(researcher.id);
    const previous = activeCamera;
    activeCamera = undefined;
    if (neighbors?.size) {
      // The paper filter includes the connected group, even across chart pages.
      let ids = previous?.ids;
      if (!ids?.has(researcher.id)) {
        ids = new Set([researcher.id]);
        for (const id of ids) {
          for (const neighbor of groupNeighbors.get(id)) ids.add(neighbor);
        }
      }
      const minimumScale = !fromSearch && previous ? previous.scale*1.5 : undefined;
      activeCamera = {ids,researcher,neighbors,minimumScale};
    }
    if (!fieldView?.contains(researcher.id)) {
      // Search can navigate to the field and ordinary chart page containing this author.
      drawPacking({selectedId:activeCamera ? undefined : researcher.id});
      return;
    }
    if (fromSearch) {
      fieldView.updateMarks();
      renderChartSearch();
    }
    paperResearcher = activeCamera ? undefined : researcher;
    pinnedResearcherId = researcher.id;
    fieldView.updateNavigation();
    fieldView.setCamera(activeCamera,researcher.id);
    syncGroupPapers();
  }
  function leaveCoauthorGroup() {
    activeCamera = undefined;
    pinnedResearcherId = paperResearcher = undefined;
    if (fieldView) {
      fieldView.updateNavigation();
      fieldView.setCamera(undefined);
      syncGroupPapers();
    } else drawPacking();
    chartQuery.focus({preventScroll:true});
  }
  coauthorBack.addEventListener('click',leaveCoauthorGroup);
  $('researcher-network-plot').addEventListener('dblclick',event => {
    if (!activeGroup || event.target.closest('button')) return;
    event.preventDefault();
    if (activeCamera) leaveCoauthorGroup();
    else leaveChartGroup();
  });
  document.addEventListener('keydown',event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || !activeGroup || section.hidden || $('researcher-network').hidden) return;
    const editing = event.target.closest('input, textarea, [contenteditable], dialog[open]');
    if (editing && !(editing === chartQuery && !chartQuery.value)) return;
    event.preventDefault();
    if (activeCamera) leaveCoauthorGroup();
    else leaveChartGroup();
  });
  function leaveChartGroup() {
    const previous = activeGroup;
    if (pagedGroup) {
      groupPageRequest++;
      pagedGroup = undefined;
    }
    changeGroup('',false,{x:.5,y:.5,scale:1.22});
    const label = $('researcher-field-labels').querySelector(`[data-group="${CSS.escape(previous)}"]`);
    (groupMembers.length ? label || groupingControls.querySelector('[aria-pressed="true"]') : minPapersInput).focus({preventScroll:true});
  }
  $('researcher-groups-back').addEventListener('click',leaveChartGroup);
  async function turnGroupPage(delta) {
    const index = groupPage + delta;
    if (pagedGroup && await showGroupPage(activeGroup,index)) return;
    if (loadDetails && !await loadDetails()) return;
    groupPage = index;
    drawPacking();
  }
  previousPage.addEventListener('click',() => turnGroupPage(-1));
  nextPage.addEventListener('click',() => turnGroupPage(1));
  function resizeNetwork() {
    resizePending = false;
    const size = matchMedia('(max-width:760px)').matches ? 96 : 240;
    if (pagedGroup && size !== pagedGroup.size) {
      showGroupPage(activeGroup,Math.floor(groupPage*pagedGroup.size/size));
      return;
    }
    if (groupMembers.length) {
      drawNetwork({selectedId:paperResearcher?.id});
      if (papersFollowNetwork) syncGroupPapers();
    }
  }
  matchMedia('(max-width:760px)').addEventListener('change',() => {
    if (section.hidden) resizePending = true;
    else if (!pendingSelection) resizeNetwork();
  });
  groupingControls.addEventListener('click',async event => {
    const button = event.target.closest('[data-grouping]');
    if (!button || grouping === button.dataset.grouping) return;
    if (loadDetails && !await loadDetails()) return;
    grouping = button.dataset.grouping;
    for (const option of groupingControls.querySelectorAll('button')) {
      option.setAttribute('aria-pressed',String(option === button));
    }
    changeGroup('',!activeGroup);
  });

  async function changeNetworkFilters() {
    if (loadDetails && !await loadDetails()) return;
    const selectedId = pinnedResearcherId;
    filterGroupMembers();
    visible = pageSize;
    drawNetwork({selectedId});
    if (papersFollowNetwork) syncGroupPapers();
    render();
  }
  minPapersInput.addEventListener('input',() => {
    const next = minPapersInput.valueAsNumber;
    if (!minPapersInput.validity.valid || !Number.isSafeInteger(next) || next === minPapers) return;
    minPapers = next;
    changeNetworkFilters();
  });
  minPapersInput.addEventListener('blur',() => { minPapersInput.value = String(minPapers); });
  withCoauthors.addEventListener('change',changeNetworkFilters);
  $('reset').addEventListener('click',() => {
    minPapers = 1;
    minPapersInput.value = '1';
    withCoauthors.checked = false;
  });

  function render() {
    const query = normalize(search.value.trim());
    const scoped = groupMembers;
    if (overviewTotal !== undefined && !pagedGroup) {
      browse.hidden = !overviewTotal;
      status.textContent = overviewTotal
        ? `${overviewTotal.toLocaleString()} researchers · ${researcherDateRange} · Archived papers with OpenAlex author IDs`
        : `No linked OpenAlex authorship records for this selection · ${researcherDateRange}`;
      return;
    }
    browse.hidden = !scoped.length;
    const total = pagedGroup?.total ?? scoped.length;
    status.textContent = total
      ? `${total.toLocaleString()} ${total === 1 ? 'researcher' : 'researchers'} · ${researcherDateRange} · Archived papers with OpenAlex author IDs`
      : unfilteredGroupMembers.length ? `No researchers match the network filters${activeGroup ? ' in ' + activeGroup : ''}. Try a lower minimum or include researchers without coauthors.`
      : `No linked OpenAlex authorship records for this selection · ${researcherDateRange}`;
    const results = query ? scoped.filter(({name,institutions}) =>
      [name,...institutions].some(value => normalize(value).includes(query))) : scoped;
    list.replaceChildren(...results.slice(0, visible).map(researcher => {
      const item = document.createElement('li');
      const name = document.createElement('strong');
      name.textContent = researcher.name;
      const institutions = document.createElement('span');
      institutions.textContent = researcher.institutions.join(' · ');
      const field = grouping === 'field' ? activeGroup : '';
      item.append(name,institutions,researcherPublication(researcher,field));
      return item;
    }));
    searchStatus.textContent = results.length ? `${results.length.toLocaleString()} matching researchers` : 'No matching researchers.';
    more.hidden = visible >= results.length;
  }

  search.addEventListener('input',() => {
    visible = pageSize;
    render();
  });
  more.addEventListener('click', () => {
    const firstNew = visible;
    visible += pageSize;
    render();
    const next = list.children[firstNew];
    if (next) {
      next.tabIndex = -1;
      (next.querySelector('a') || next).focus();
    }
  });

  browse.addEventListener('toggle',async () => {
    if (browse.open && loadDetails && await loadDetails()) render();
  });

  function networkFile(path, priority = 'auto') {
    if (!networkFiles.has(path)) {
      const cache = path.startsWith('data/researcher-networks/') ? 'force-cache' : 'default';
      const url = cache === 'force-cache' ? path + '?v=2' : path;
      networkFiles.set(path, fetch(url,{cache,priority,signal:AbortSignal.timeout(15000)}).then(response => {
        if (!response.ok) throw new Error('Researcher data unavailable.');
        return response.json();
      }).catch(error => {
        networkFiles.delete(path);
        throw error;
      }));
    }
    return networkFiles.get(path);
  }

  async function loadSelection() {
    if (section.hidden || !pendingSelection) return;
    const {selection:{countries, account, from, to, topic, product}, dateRange} = pendingSelection;
    const request = ++version;
    overviewTotal = loadDetails = previewPages = pagedGroup = undefined;
    resizePending = false;
    visible = pageSize;
    matches = [];
    unfilteredGroupMembers = groupMembers = matches;
    networkFilters.disabled = true;
    navigation.hidden = true;
    search.value = '';
    list.replaceChildren();
    browse.hidden = true;
    browse.open = false;
    more.hidden = true;
    status.textContent = 'Loading researchers…';
    const files = meta.researcher_networks;
    const country = countries.length === 1 ? countries[0] : '';
    const directory = files && `data/researcher-networks/${files.revision}`;
    const local = directory && files.countries.includes(country);
    const detailPath = local ? `${directory}/${country}.json` : 'data/researchers.json';
    const current = () => request === version && !section.hidden;
    const loadFullSelection = async () => {
      const bucket = meta.universities.indexOf(account) % meta.university_buckets;
      const source = account && meta.network_buckets
        ? meta.network_buckets.includes(bucket) ? topicIndex('authors-' + bucket) : {papers:[]}
        : networkFile(detailPath);
      const [data] = await Promise.all([source,loadChartLibrary()]);
      if (!current()) return false;
      const researchers = new Map();
      const matchedPapers = [];
      for (const [index, [published, doi, title, authors, fields, products]] of data.papers.entries()) {
        if ((from && published < from) || (to && published > to) ||
            !matchesProduct(products, product)) continue;
        const coauthors = new Set();
        for (const [id, name, affiliations] of authors) {
          const institutions = [...new Set(affiliations.filter(([university, country]) =>
            (!account || account === university) && (!countries.length || countries.includes(country))
          ).map(([university]) => university))];
          if (!institutions.length || coauthors.has(id)) continue;
          coauthors.add(id);
          if (!researchers.has(id)) researchers.set(id,{id,name,searchName:normalize(name),institutions,published,doi,title,paperCount:0,fields:new Map()});
          const researcher = researchers.get(id);
          researcher.paperCount++;
          for (const field of fields || []) researcher.fields.set(field,(researcher.fields.get(field) || 0)+1);
        }
        if (coauthors.size) matchedPapers.push({authors:[...coauthors],doi,published,title,fields:fields || [],chunk:data.chunks?.[index]});
      }
      matches = [...researchers.values()];
      for (const researcher of matches) {
        researcher.field = [...researcher.fields.keys()].sort((a,b) =>
          researcher.fields.get(b)-researcher.fields.get(a) || a.localeCompare(b))[0] || unclassified;
      }
      paperAuthors = matchedPapers;
      overviewTotal = loadDetails = previewPages = pagedGroup = undefined;
      networkFilters.disabled = false;
      return true;
    };

    try {
      const defaults = defaultPublicationRange();
      if (directory && (!countries.length || local) && !account && !topic && !product &&
          grouping === 'field' && minPapers === 1 && !withCoauthors.checked &&
          !markedResearchers.size && from === defaults.from && to === defaults.to) {
        const [summary] = await Promise.all([
          networkFile(`${directory}/${country || 'all'}-overview.json`).catch(() => undefined),
          loadChartLibrary(),
        ]);
        if (!current()) return;
        if (summary?.from === from && summary.to === to) {
          matches = summary.researchers.map(([id,name,institutions,published,doi,title,paperCount,field]) =>
            ({id,name,searchName:normalize(name),institutions,published,doi,title,paperCount,field}));
          paperAuthors = summary.papers.map(([authors,doi,chunk]) => ({authors,doi,chunk}));
          overviewTotal = summary.total;
          if (summary.groups) previewPages = {groups:summary.groups,path:`${directory}/${country || 'all'}`};
          let hydration;
          loadDetails = () => {
            if (!hydration) status.textContent = 'Loading researcher details…';
            const group = activeGroup;
            const page = groupPage;
            hydration ??= loadFullSelection().then(ok => {
              if (ok) {
                overviewCache = undefined;
                selectGroup(group);
                groupPage = page;
                render();
              }
              return ok;
            }).catch(() => {
              hydration = undefined;
              if (current()) status.textContent = 'Researcher details are temporarily unavailable. Try again.';
              return false;
            });
            return hydration;
          };
        }
      }
      if (overviewTotal === undefined && !await loadFullSelection()) return;
      overviewCache = undefined;
      if (topic) {
        grouping = 'field';
        for (const button of groupingControls.querySelectorAll('button')) {
          button.setAttribute('aria-pressed',String(button.dataset.grouping === grouping));
        }
      }
      selectGroup(topic || '');
      if (topic) {
        const byId = new Map(matches.map(member => [member.id,member]));
        matches = unfilteredGroupMembers.map(member => byId.get(member.id));
      }
      drawNetwork({zoomFrom:topic ? {x:.5,y:.5,scale:.68} : undefined});
      researcherDateRange = dateRange;
      networkFilters.disabled = false;
      render();
      pendingSelection = undefined;
    } catch {
      if (current()) status.textContent = 'Researcher data is temporarily unavailable.';
    }
  }
  const toggle = $('researcher-section-toggle');
  prefetchSection(toggle, async () => {
    const files = meta.researcher_networks;
    const selection = pendingSelection?.selection;
    const countries = selection?.countries || [];
    const country = countries.length === 1 ? countries[0] : '';
    const defaults = defaultPublicationRange();
    if (!files || !section.hidden || countries.length > 1 || (country && !files.countries.includes(country)) ||
        (selection && (selection.account || selection.topic || selection.product ||
          selection.from !== defaults.from || selection.to !== defaults.to)) ||
        grouping !== 'field' || minPapers !== 1 || withCoauthors.checked || markedResearchers.size) return;
    await networkFile(`data/researcher-networks/${files.revision}/${country || 'all'}-overview.json`, 'low');
  });
  toggle.addEventListener('click',() => {
    if (section.hidden) {
      if ($('researcher-network-plot').inert) {
        packingController?.abort();
        resizePending = true;
      }
      return;
    }
    if (pendingSelection) loadSelection();
    else if (resizePending) resizeNetwork();
  });
  return (selection,dateRange) => {
    version++;
    bubbleField = '';
    researcherField = '';
    papersFollowNetwork = false;
    packingController?.abort();
    pendingSelection = {selection,dateRange};
    loadSelection();
  };
}

function initUniversityDashboard() {
  let openTopics = location.hash === '#research-topics';
  const updateResearchers = initRecentResearchers(scope => {
    const scopeChanged = researcherPaperScope?.key !== scope?.key;
    researcherPaperScope = scope;
    if (scopeChanged) changed();
  }, nextField => {
    researcherPaperScope = undefined;
    if (paperScope.topic !== nextField) detailTopic = topicPeriod = '';
    field.value = nextField;
    paperScope = {...paperScope, topic:nextField};
    render(false, false);
    changed(0);
  }, nextField => {
    if (lastTopicScope) {
      updateTopics(nextField && nextField !== lastTopicScope.topic
        ? {...lastTopicScope, topic:nextField, detailTopic:'', topicPeriod:''}
        : lastTopicScope, Boolean(nextField));
    }
  });
  const country = $('dashboard-country');
  const university = $('dashboard-university');
  const field = $('dashboard-field');
  const updateTopicChart = initResearchTopics(nextField => {
    field.value = nextField;
    render();
  }, (key, period) => {
    if (detailTopic === key && topicPeriod === period) return;
    detailTopic = key;
    topicPeriod = period;
    changed(0);
  }, researchFieldColor);
  const period = $('dashboard-period');
  const periodPresets = [...period.options];
  let sharedPeriod;
  const status = $('dashboard-status');
  const results = $('dashboard-results');
  const monthList = $('dashboard-months');
  const product = $('dashboard-product');
  const filterSummaries = [$('publication-filter-summary'), $('researcher-filter-summary')].filter(Boolean);
  const retry = $('dashboard-retry');
  const count = new Intl.NumberFormat('en-US');
  const shortMonth = new Intl.DateTimeFormat('en-US', {month:'short',timeZone:'UTC'});
  const fullMonth = new Intl.DateTimeFormat('en-US', {month:'long',year:'numeric',timeZone:'UTC'});
  const products = {papers:'',matlab:'MATLAB',simulink:'Simulink',matlabOnly:exactProducts[0],simulinkOnly:exactProducts[1],both:exactProducts[2]};
  const metricCount = (row, key = metric) => {
    if (!row) return 0;
    if (key === 'matlabOnly') return row.matlab - row.both;
    if (key === 'simulinkOnly') return row.simulink - row.both;
    return row[key] || 0;
  };
  let dashboard, requestVersion = 0, selectedInterval = '', metric = 'papers';
  let activeMonths = [];
  let lastTopicScope;
  let pendingCharts;
  function renderFilterSummary(summary, filters) {
    summary.replaceChildren(...filters.filter(([, value]) => value).map(([label, value, clear]) => {
      const item = document.createElement('li');
      const name = document.createElement('strong');
      name.textContent = label;
      item.append(name, document.createTextNode(value));
      if (clear) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '×';
        button.setAttribute('aria-label', `Remove ${label} filter: ${value}`);
        button.addEventListener('click', () => {
          summary.focus({preventScroll:true});
          clear();
        });
        item.classList.add('removable-filter');
        item.append(button);
      }
      return item;
    }));
  }
  function updateTopics(selection, open) {
    renderFilterSummary($('topics-filter-summary'), [
      ['Country', country.selectedOptions[0]?.textContent],
      ['Account', selection.account || 'All universities'],
      ['Research field', selection.topic],
      ['Product', selection.product || 'Any product'],
      ['Period', $('dashboard-period-label').textContent],
    ]);
    updateTopicChart(selection, open);
  }
  function drawPublicationCharts() {
    if (!pendingCharts || $('dashboard-charts').hidden) return;
    renderTrend(pendingCharts.intervals,pendingCharts.rows);
    drawRankings();
  }
  document.querySelector('[aria-controls="dashboard-charts"]').addEventListener('click',drawPublicationCharts);
  const listedCountries = new Set(meta.countries.map(item => item.code));
  const universityCountries = name => (meta.university_countries?.[name] || []).filter(code => listedCountries.has(code));

  function currentMonths() {
    if (period.value === 'shared' && sharedPeriod) {
      const months = [];
      const first = sharedPeriod.from || dashboard.published[0]?.month || monthKey(new Date());
      const last = sharedPeriod.to || dashboard.published.at(-1)?.month || first;
      for (let month = monthDate(first.slice(0,7)); monthKey(month) <= last.slice(0,7); month = monthOffset(month,1)) {
        months.push(monthKey(month));
      }
      return months.length ? months : [first.slice(0,7)];
    }
    if(period.value === 'all') {
      const first = dashboard.published[0]?.month;
      const last = dashboard.published.at(-1)?.month;
      if(!first) return [monthKey(new Date())];
      const months = [];
      for(let month = monthDate(first); monthKey(month) <= last; month = monthOffset(month,1)) {
        months.push(monthKey(month));
      }
      return months;
    }
    if(period.value.startsWith('year-')) {
      const first = monthDate(period.value.slice(5) + '-01');
      return Array.from({length:12}, (_, index) => monthKey(monthOffset(first,index)));
    }
    return lastMonths(Number(period.value));
  }

  function refillUniversityOptions(sync, account = '', preserveInterval = false) {
    const names = country.value ? meta.universities.filter(name => {
      const codes = universityCountries(name);
      return country.value === 'other' ? !codes.length : codes.includes(country.value);
    }) : account && meta.universities.includes(account) ? [account] : [];
    const placeholder = country.value === 'other' ? 'Select a university' : 'All universities';
    university.replaceChildren(new Option(placeholder,''),
      ...names.map(name => new Option(name,name)));
    university.disabled = !names.length;
    university.value = account;
    return load(sync, preserveInterval);
  }

  function updatePeriods() {
    const previous = period.value;
    const years = [...new Set(dashboard.published.map(row => row.month.slice(0,4)))].reverse();
    period.replaceChildren(...periodPresets, ...years.map(year => new Option(year,`year-${year}`)),
      ...(sharedPeriod ? [new Option('Shared date range','shared')] : []));
    period.value = [...period.options].some(option => option.value === previous) ? previous : defaultPeriod;
  }

  function scope() {
    const code = country.value;
    return {account:university.value,countries:listedCountries.has(code) ? [code] : []};
  }

  async function dashboardFromArchive(selection) {
    const names = [...meta.fields, unclassified];
    const rows = meta.text_block ? (await indexedMatches(selection)).matches : await archiveRows(selection);
    const accepts = paperPredicate(selection);
    const published = new Map(), fields = new Map();
    function tally(bucket,key,labels,row) {
      if (!bucket.has(key)) bucket.set(key,{...labels,papers:0,matlab:0,simulink:0,both:0});
      const counts = bucket.get(key);
      counts.papers++;
      counts.matlab += Number(row.products.includes('MATLAB'));
      counts.simulink += Number(row.products.includes('Simulink'));
      counts.both += Number(matchesProduct(row.products, exactProducts[2]));
    }
    for (const item of rows) {
      const row = meta.text_block ? {publication_date:item[2],products:item[3],fields:item[5].map(id => names[id])} : item;
      if (!meta.text_block && !accepts(row)) continue;
      const month = row.publication_date.slice(0,7);
      tally(published,month,{month},row);
      for (const field of new Set(fieldGroups(row.fields))) {
        tally(fields,JSON.stringify([month,field]),{month,field},row);
      }
    }
    return {published:[...published.values()].sort((a,b)=>a.month.localeCompare(b.month)),
      field_months:{published:[...fields.values()]}};
  }

  function applyDashboardFilters(sync, refreshResearchers) {
    const {account, countries:selection} = scope();
    const {from,to} = period.value === 'shared' && !selectedInterval ? sharedPeriod
      : (period.value !== 'all' || selectedInterval) && activeMonths.length
      ? monthRange(activeMonths[0],activeMonths.at(-1)) : {from:'',to:''};
    const next = {countries:selection,account,topic:field.value,product:products[metric],from,to,rolling_days:0};
    const appliedFilters = [
      ['Country', country.selectedOptions[0]?.textContent, country.value && (() => {
        country.value = '';
        refillUniversityOptions(true, account, true);
      })],
      ['Account', account || 'All universities', account && (() => {
        university.value = '';
        if (country.value === 'other') {
          country.value = '';
          refillUniversityOptions(true, '', true);
        } else load(true, true);
      })],
      ['Research field', next.topic, next.topic && (() => { field.value = ''; render(); })],
      ['Product', next.product || 'Any product', next.product && (() => {
        product.value = metric = 'papers';
        render();
      })],
      ['Period', $('dashboard-period-label').textContent, (from || to) && (() => {
        period.value = 'all';
        selectedInterval = '';
        render();
      })],
    ];
    for (const summary of filterSummaries) renderFilterSummary(summary, appliedFilters);
    if (sync && field.value !== paperScope.topic) detailTopic = topicPeriod = '';
    lastTopicScope = {account, countries:selection, topic:field.value, product:next.product, months:activeMonths, detailTopic, topicPeriod};
    updateTopics(lastTopicScope, !refreshResearchers);
    if (sync && researcherPaperScope) {
      researcherPaperScope = undefined;
      if (sync) changed();
    }
    if (refreshResearchers) updateResearchers(next,$('dashboard-period-label').textContent);
    if(!sync || JSON.stringify(next) === JSON.stringify(paperScope) && view === 'all' && !Object.keys(discoveryWindow).length) return;
    paperScope = next;
    view = 'all';
    setDiscoveryWindow();
    changed();
  }

  function chartIntervals(months) {
    if(months.length <= 12) {
      return months.map(key => ({
        key, months:[key], label:shortMonth.format(monthDate(key)), description:fullMonth.format(monthDate(key)),
      }));
    }
    const byYear = new Map();
    for(const month of months) {
      const year = month.slice(0,4);
      if(!byYear.has(year)) byYear.set(year,[]);
      byYear.get(year).push(month);
    }
    return [...byYear].map(([year, keys]) => ({key:year,months:keys,label:year,description:year}));
  }

  function renderTrend(intervals, rows) {
    const bars = intervals.map(interval => ({
      ...interval, papers:interval.months.reduce((total,key) => total+metricCount(rows.get(key)),0),
    }));
    const peak = Math.max(1, ...bars.map(bar => bar.papers));
    const step = 10 ** Math.floor(Math.log10(peak/4));
    const tick = Math.max(1, Math.ceil(peak/(4*step))*step);
    const ceiling = 4*tick;
    $('dashboard-axis').innerHTML = [4,3,2,1,0].map(unit => `<span>${count.format(unit*tick)}</span>`).join('');
    monthList.style.setProperty('--months',bars.length);
    monthList.replaceChildren(...bars.map(({key, label, description, papers}) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'dashboard-column';
      button.dataset.interval = key;
      button.setAttribute('aria-pressed',String(selectedInterval === key));
      button.setAttribute('aria-label',`${description}, ${count.format(papers)} ${papers === 1 ? 'paper' : 'papers'}`);
      button.innerHTML = `<span class="dashboard-column-track"><span class="dashboard-column-bar"${papers ? '' : ' hidden'} style="height:${100*papers/ceiling}%"></span><span class="dashboard-chart-tooltip" aria-hidden="true">${count.format(papers)}</span></span><span class="dashboard-month-label" aria-hidden="true">${label}</span>`;
      item.append(button);
      return item;
    }));
    $('dashboard-clear-month').hidden = !selectedInterval;
    const selected = intervals.find(interval => interval.key === selectedInterval);
    const unit = intervals[0].key.length === 4 ? 'year' : 'month';
    $('dashboard-date-note').textContent = selected
      ? `${selected.description} selected. Choose another bar to change the ${unit}.`
      : `Select a ${unit} to narrow the publication period.`;
  }

  const rankingTitle = $('dashboard-rankings-title');
  const rankingScroll = $('dashboard-ranking-scroll');
  const rankingList = $('dashboard-ranking-list');
  const rankingStatus = $('dashboard-affiliation-status');
  const rankingRetry = $('dashboard-affiliation-retry');
  const rankingBack = $('dashboard-all-countries');
  const rankingNote = $('dashboard-affiliation-note');
  const rankingData = new Map();
  const rankingRequests = new Set();
  const rankingCountryCode = () => scope().countries[0] || '';
  let previousCountry = '', countryScroll = 0;
  let failedRanking;

  function showRankingStatus(message) {
    rankingStatus.textContent = message;
    rankingStatus.hidden = !message;
  }

  async function loadRanking(key) {
    if (rankingRequests.has(key)) return;
    rankingRequests.add(key);
    try {
      const response = await fetch(`data/affiliation-rankings/${key}.json`, {
        cache:'no-cache',signal:AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error('Rankings unavailable');
      rankingData.set(key,await response.json());
    } catch {
      if ((rankingCountryCode() || 'countries') === key) failedRanking = key;
    } finally {
      rankingRequests.delete(key);
      if ((rankingCountryCode() || 'countries') === key && !$('dashboard-charts').hidden) drawRankings();
    }
  }

  function applyRankingFilter(code, account = '') {
    const previous = rankingCountryCode();
    failedRanking = undefined;
    if (previous === code) {
      university.value = account;
      return load(true, true);
    } else {
      country.value = code;
      return refillUniversityOptions(true, account, true);
    }
  }

  function drawRankings() {
    const rankingCountry = rankingCountryCode();
    const key = rankingCountry || 'countries';
    const data = rankingData.get(key);
    rankingTitle.textContent = rankingCountry ? `Top institutions in ${countryName(rankingCountry)}` : 'Papers by country';
    rankingBack.hidden = !rankingCountry;
    rankingRetry.hidden = Boolean(data) || failedRanking !== key;
    rankingNote.textContent = rankingCountry
      ? 'Select an institution to filter charts and papers. Ranking counts use the publication period and product.'
      : 'Select a country to filter charts and papers. International papers count in each affiliated country.';
    if (!data) {
      rankingList.replaceChildren();
      showRankingStatus(failedRanking === key ? 'Rankings are temporarily unavailable.' : 'Loading rankings…');
      if (failedRanking !== key) loadRanking(key);
      return;
    }

    const selection = filters();
    const {from,to} = PFinderFilters.publicationWindow(selection);
    const totals = new Map(rankingCountry ? [] : meta.countries.map(({code}) => [code,0]));
    for (const bucket of data.counts) {
      const [day,label,papers,matlab,simulink,both] = bucket;
      const value = metricCount({papers,matlab,simulink,both});
      if (!value || (from && day < from) || (to && day > to)) continue;
      totals.set(label,(totals.get(label) || 0)+value);
    }
    const name = label => rankingCountry ? data.accounts[label] : countryName(label);
    const ranked = [...totals].sort(([a,left],[b,right]) => right-left || name(a).localeCompare(name(b)));
    const peak = ranked[0]?.[1] || 1;
    showRankingStatus(ranked.length ? '' : 'No mapped institutions have papers in this period.');
    rankingList.replaceChildren(...ranked.slice(0,rankingCountry ? 100 : ranked.length).map(([label,total]) => {
      const item = document.createElement('li');
      if (rankingCountry) {
        item.className = 'dashboard-ranking-account';
        const account = name(label);
        const selected = university.value === account;
        item.classList.toggle('is-current', selected);
        item.innerHTML = `<span>${esc(account)}</span><strong>${count.format(total)}</strong><button type="button" class="text-button">${selected ? 'Clear filter' : 'Filter'}</button>`;
        const action = item.querySelector('button');
        action.setAttribute('aria-label',`${selected ? 'Clear filter for' : 'Filter by'} ${account}`);
        action.addEventListener('click', async () => {
          await applyRankingFilter(rankingCountry, selected ? '' : account);
          const button = [...rankingList.querySelectorAll('button')].find(button =>
            button.getAttribute('aria-label') === `${selected ? 'Filter by' : 'Clear filter for'} ${account}`);
          (button || rankingTitle).focus({preventScroll:true});
        });
      } else {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'dashboard-ranking-country';
        button.dataset.country = label;
        const current = selection.countries.includes(label);
        button.classList.toggle('is-current',current);
        button.innerHTML = `<span>${esc(name(label))}${current ? '<small>Search filter</small>' : ''}</span><strong>${count.format(total)}</strong><span class="dashboard-ranking-track" aria-hidden="true"><span style="width:${100*total/peak}%"></span></span>`;
        button.addEventListener('click', async () => {
          countryScroll = rankingScroll.scrollTop;
          previousCountry = label;
          await applyRankingFilter(label);
          rankingScroll.scrollTop = 0;
          rankingTitle.focus({preventScroll:true});
        });
        item.append(button);
      }
      return item;
    }));
  }

  rankingRetry.addEventListener('click',() => {
    failedRanking = undefined;
    drawRankings();
  });
  rankingBack.addEventListener('click', async () => {
    await applyRankingFilter('');
    rankingList.querySelector(`[data-country="${previousCountry}"]`)?.focus({preventScroll:true});
    rankingScroll.scrollTop = countryScroll;
  });

  function render(sync = true, refreshResearchers = true) {
    const months = currentMonths();
    const intervals = chartIntervals(months);
    activeMonths = intervals.find(interval => interval.key === selectedInterval)?.months || months;
    const fieldMonths = field.value ? dashboard.field_months.published.filter(row => row.field === field.value)
      : dashboard.field_months.published;
    const trend = field.value ? fieldMonths : dashboard.published;
    const rows = new Map(trend.map(row => [row.month,row]));
    const active = new Set(activeMonths);
    const fields = new Map();
    for(const row of fieldMonths) {
      if(!active.has(row.month)) continue;
      const total = fields.get(row.field) || {field:row.field,papers:0,matlab:0,simulink:0,both:0};
      for(const key of ['papers','matlab','simulink','both']) total[key] += row[key];
      fields.set(row.field,total);
    }
    const totals = [...fields.values()];
    const paperCount = activeMonths.reduce((total,key) => total+metricCount(rows.get(key)),0);
    $('dashboard-paper-count').textContent = count.format(paperCount);
    $('dashboard-field-count').textContent = count.format(totals.filter(row => row.field !== unclassified && metricCount(row) > 0).length);
    const from = fullMonth.format(monthDate(activeMonths[0]));
    const to = fullMonth.format(monthDate(activeMonths.at(-1)));
    $('dashboard-period-label').textContent = from === to ? from : `${from} – ${to}`;
    pendingCharts = {intervals,rows};
    applyDashboardFilters(sync, refreshResearchers);
    drawPublicationCharts();
  }

  async function load(sync = true, preserveInterval = false) {
    const version = ++requestVersion;
    const selection = scope();
    const ready = country.value !== 'other' || Boolean(selection.account);
    if (sync && (paperScope.account !== selection.account ||
        paperScope.countries.join(',') !== selection.countries.join(','))) {
      paperScope = {...paperScope,...selection,topic:field.value};
      researcherPaperScope = undefined;
      view = 'all';
      setDiscoveryWindow();
      changed();
    }
    const keepChartsVisible = preserveInterval && ready && !results.hidden;
    results.hidden = !keepChartsVisible;
    retry.hidden = period.disabled = field.disabled = true;
    results.setAttribute('aria-busy', String(ready));
    status.hidden = keepChartsVisible;
    status.textContent = ready ? 'Loading research activity…' : 'Choose a university to see its research activity.';
    if(!ready) return;
    try {
      let data;
      if(!country.value && !selection.account) {
        data = await archiveDistribution();
      } else {
        try {
          if (!selection.account && hasCountryArchive(selection)) {
            data = (await countryPageFile(selection.countries[0], 'index')).dashboard;
          } else {
            const response = await searchResponse('/api/university', {...selection,sort:'date_desc'});
            data = await response.json();
          }
        } catch {
          data = await dashboardFromArchive(selection);
        }
      }
      if ([...data.published,...data.field_months.published].some(row => !Number.isInteger(row.both))) {
        data = await dashboardFromArchive(selection);
      }
      if(version !== requestVersion) return;
      dashboard = data;
      if (!preserveInterval) selectedInterval = '';
      updatePeriods();
      results.hidden = period.disabled = field.disabled = false;
      render(sync);
      results.setAttribute('aria-busy', 'false');
      status.hidden = true;
      if (openTopics) {
        openTopics = false;
        if ($('topics-body').hidden) $('topics-toggle').click();
        $('research-topics').scrollIntoView();
      } else if (detailTopic && $('topics-body').hidden) {
        $('topics-toggle').click();
      }
    } catch {
      if(version !== requestVersion) return;
      results.setAttribute('aria-busy', 'false');
      status.hidden = false;
      status.textContent = 'University statistics are temporarily unavailable.';
      retry.hidden = false;
    }
  }

  field.append(...[...meta.fields, unclassified].map(name => new Option(name,name)));
  country.append(...meta.countries.map(item => new Option(item.name,item.code)));
  if(meta.universities.some(name => !universityCountries(name).length)) country.add(new Option('Other affiliations','other'));
  country.addEventListener('change',() => refillUniversityOptions(true));
  university.addEventListener('change',() => load());
  field.addEventListener('change',() => render());
  period.addEventListener('change',() => {selectedInterval = ''; render();});
  retry.addEventListener('click',() => load());
  $('dashboard-clear-month').addEventListener('click',() => {selectedInterval = ''; render(); monthList.querySelector('button').focus();});
  monthList.addEventListener('click',event => {
    const button = event.target.closest('[data-interval]');
    if(!button) return;
    selectedInterval = selectedInterval === button.dataset.interval ? '' : button.dataset.interval;
    render();
    monthList.querySelector(`[data-interval="${button.dataset.interval}"]`).focus({preventScroll:true});
  });
  product.addEventListener('change',() => {
    metric = product.value;
    if (dashboard) render();
  });
  syncDashboardScope = key => {
    if ((key === 'detailTopic' || key === 'topicPeriod') && lastTopicScope) {
      updateTopics({...lastTopicScope, detailTopic, topicPeriod});
      return;
    }
    if (key === 'country' || key === 'account' || key === 'restore') {
      country.value = paperScope.countries.length === 1 ? paperScope.countries[0] : '';
      if (key !== 'restore') {
        refillUniversityOptions(false, paperScope.account);
        return;
      }
    }
    if (key === 'topic' || key === 'restore') field.value = paperScope.topic;
    if (key === 'product' || key === 'restore') {
      metric = Object.keys(products).find(key => products[key] === paperScope.product) || 'papers';
      if (!product.querySelector(`option[value="${metric}"]`)) {
        const legacy = new Option(`Mentions ${products[metric]}`, metric);
        legacy.hidden = true;
        product.add(legacy);
      }
      product.value = metric;
    }
    if (key === 'period' || key === 'restore') {
      const defaults = defaultPublicationRange();
      selectedInterval = '';
      period.value = paperScope.from === defaults.from && paperScope.to === defaults.to ? defaultPeriod : 'all';
      if (key === 'restore' && period.value === 'all' && (paperScope.from || paperScope.to)) {
        sharedPeriod = {from:paperScope.from,to:paperScope.to};
        period.add(new Option('Shared date range','shared'));
        period.value = 'shared';
      }
    }
    if (key === 'restore') refillUniversityOptions(false, paperScope.account);
    else if (dashboard && ['topic','product','period','researcherGroup'].includes(key)) render(false);
  };
  syncDashboardScope('restore');
  return () => {
    country.value = '';
    field.value = '';
    researcherPaperScope = undefined;
    selectedInterval = '';
    period.value = defaultPeriod;
    metric = 'papers';
    product.value = metric;
    refillUniversityOptions(false);
  };
}

async function init() {
  for (const toggle of document.querySelectorAll('.section-toggle')) {
    const body = $(toggle.getAttribute('aria-controls'));
    toggle.addEventListener('click',() => {
      body.hidden = !body.hidden;
      toggle.setAttribute('aria-expanded',String(!body.hidden));
    });
  }
  let restored={};
  try {
    const previous=new URLSearchParams(location.search).get('filters') ||
      new URLSearchParams(location.hash.split('?')[1]).get('filters');
    const saved=JSON.parse(previous || sessionStorage.getItem('pfinder-filters') || '{}');
    if(saved && typeof saved==='object' && !Array.isArray(saved)) {
      // Only explicit filter links restore the previous dashboard scope.
      const {query, sort, first, corresponding, semantic} = saved;
      restored = previous ? saved : {query, sort, first, corresponding, semantic};
    }
  } catch {}
  document.querySelectorAll('a[href^="#"]').forEach(link=>link.addEventListener('click',event=>{
    const target=document.getElementById(link.getAttribute('href').slice(1));
    if(target) {event.preventDefault(); target.scrollIntoView({behavior:'smooth'});}
  }));
  meta=await searchMetadata();
  $('semantic-controls').hidden = !meta.semantic_url;
  const completed=new Date(meta.collection?.completed_at || '');
  $('last-refreshed').textContent=Number.isNaN(completed.getTime())?'Last refreshed: not available.':'Last refreshed: '+new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Seoul',year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true}).format(completed)+' KST';
  $('archive-date-coverage').textContent=meta.archive_publication_start?'Archived papers published: '+formatDate(meta.archive_publication_start)+' to '+formatDate(meta.archive_publication_end):'No publication dates available in the archive.';
  initReleaseFilter();
  restore(restored);
  const resetDashboard = initUniversityDashboard();
  for(const id of ['sort','first','corresponding']) $(id).addEventListener('change',changed);
  let usingGuideExample = false;
  $('query').addEventListener('input',event=>{
    usingGuideExample = false;
    if (!event.isComposing) submitSearch($('semantic-mode').checked ? 650 : 150);
  });
  $('query').addEventListener('compositionend',()=>submitSearch($('semantic-mode').checked ? 650 : 150));
  function submitSearch(delay) {
    const next = $('semantic-mode').checked ? $('query').value.trim() : '';
    if (next !== semanticQuery) {
      ignoredCountries = [];
      ignoreProduct = false;
    }
    semanticQuery = next;
    changed(delay);
  }
  const suggestion = $('paper-suggestion');
  const paperLink = $('paper-suggestion-link');
  $('suggest-paper').addEventListener('click',()=>suggestion.showModal());
  $('paper-suggestion-close').addEventListener('click',()=>suggestion.close());
  paperLink.addEventListener('input',()=>paperLink.setCustomValidity(''));
  $('paper-suggestion-form').addEventListener('submit',event=>{
    event.preventDefault();
    const reference = paperLink.value.trim();
    const doi = reference.replace(/^doi:\s*/i,'');
    const isDoi = /^10\.\d{4,9}\/\S+$/i.test(doi);
    const url = URL.canParse(reference) ? new URL(reference) : null;
    if (!isDoi && !(url && ['https:','http:'].includes(url.protocol) && !url.username && !url.password)) {
      paperLink.setCustomValidity('Enter a DOI or an HTTP(S) link to the paper.');
      paperLink.reportValidity();
      return;
    }
    const note = $('paper-suggestion-note').value.trim();
    const link = isDoi ? 'https://doi.org/' + doi : url.href;
    const message = 'Paper: ' + link + (note ? '\r\n\r\nMATLAB or Simulink mention: ' + note : '');
    window.location.href = 'mailto:angeloyeo@gmail.com?subject=PFinder%20paper%20suggestion&body=' + encodeURIComponent(message);
  });
  const guide = $('semantic-guide');
  const guideExample = 'Studies that simulate battery cooling in electric vehicles';
  const guideSteps = [
    'Describe the studies you want to find in a sentence. PFinder looks for papers related to the meaning of your request.',
    'Include the system, method, or application you care about. Your current country, university, and date filters still apply.',
    `Try this example: “${guideExample}.” Select Try example to run the search.`
  ];
  let guideStep = 0;
  function showGuideStep(step) {
    guideStep = step;
    $('semantic-guide-step').textContent = guideSteps[step];
    $('semantic-guide-prev').disabled = step === 0;
    $('semantic-guide-next').disabled = step === guideSteps.length-1;
    $('semantic-guide-try').hidden = step !== guideSteps.length-1;
  }
  $('semantic-help').addEventListener('click',() => {
    showGuideStep(0);
    guide.showModal();
  });
  $('semantic-guide-prev').addEventListener('click',() => showGuideStep(guideStep-1));
  $('semantic-guide-next').addEventListener('click',() => {
    showGuideStep(guideStep+1);
    if (!$('semantic-guide-try').hidden) $('semantic-guide-try').focus();
  });
  $('semantic-guide-try').addEventListener('click',() => {
    $('semantic-mode').checked = true;
    $('query').value = guideExample;
    usingGuideExample = true;
    updateSearchMode();
    submitSearch();
    guide.close();
    $('query').focus();
  });
  $('semantic-mode').addEventListener('change',()=>{
    if (!$('semantic-mode').checked && usingGuideExample) {
      $('query').value = '';
      usingGuideExample = false;
    }
    updateSearchMode();
    submitSearch();
  });
  $('query').addEventListener('keydown',event=>{
    if (event.key === 'Enter' && !event.isComposing && $('semantic-mode').checked) submitSearch();
  });
  $('reset').addEventListener('click',()=>{usingGuideExample = false; restore({}); resetDashboard(); changed();});
  $('dashboard-reset').addEventListener('click',()=>$('reset').click());
  document.querySelectorAll('[data-dashboard-reset]').forEach(button => {
    button.addEventListener('click', () => $('dashboard-reset').click());
  });
  $('share-filters').addEventListener('click', async ()=>{
    const {researcherGroup, ...selection} = filters();
    const shared = {...selection, topic:paperScope.topic, semantic:$('semantic-mode').checked};
    if (researcherGroup) {
      const {label, account, topic, dois} = researcherGroup;
      shared.researcherGroup = {label, account, topic, dois:dois && [...dois]};
    }
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set('filters', JSON.stringify(shared));
    if (url.href.length > 1800) {
      url.hash = '#research' + url.search;
      url.search = '';
    } else url.hash = '#research';
    try {
      await navigator.clipboard.writeText(url.href);
      toast('Filtered results link copied.');
    } catch {
      $('share-url').value = url.href;
      $('share-dialog').showModal();
      $('share-url').select();
    }
  });
  for (const suffix of ['', '-top']) {
    $(`previous${suffix}`).addEventListener('click',()=>{page--; search();});
    $(`next${suffix}`).addEventListener('click',()=>{page++; search();});
  }
  $('export').addEventListener('click',async()=>{
    $('export').disabled=true;
    try {
      const url=URL.createObjectURL(await exportPapers(filters()));
      const a=document.createElement('a'); a.href=url; a.download='pfinder-papers.csv'; document.body.append(a); a.click(); a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    } catch(error) {toast(error.message);} finally {$('export').disabled=false;}

  });
  $('rss-updates').addEventListener('click',()=>{
    try {updateRss(filters()); $('rss-dialog').showModal();} catch(error) {toast(error.message);}
  });
  $('rss-close').addEventListener('click',()=>$('rss-dialog').close());
  $('rss-copy').addEventListener('click',async()=>{
    try {await navigator.clipboard.writeText($('rss-url').value); toast('RSS subscription URL copied.');}
    catch { $('rss-url').focus(); $('rss-url').select(); toast('Select and copy the subscription URL.'); }
  });
  await search();
  if (location.hash.startsWith('#research?')) $('research').scrollIntoView();
}
init().catch(error=>{
  $('archive-date-coverage').textContent='Publication dates could not be loaded.';
  $('last-refreshed').textContent='Last refresh time could not be loaded.';
  $('result-count').textContent='Research is temporarily unavailable';
  $('search-error').textContent=error.message; $('search-error').hidden=false;
});
