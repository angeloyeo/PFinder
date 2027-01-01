import '../static/filters.js';

const {matching, unclassified} = globalThis.PFinderFilters;
const keys = ['query', 'countries', 'account', 'topic', 'product', 'from', 'to', 'discovered_from', 'discovered_to', 'rolling_days', 'first', 'corresponding', 'view', 'matlab_releases'];
const defaults = {query:'', countries:[], account:'', topic:'', product:'', from:'', to:'', discovered_from:'', discovered_to:'', rolling_days:0, first:false, corresponding:false, view:'all', matlab_releases:[]};
const xml = value => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));

export function parseFilters(url) {
  const raw = url.searchParams.get('filters') || '{}';
  if(raw.length > 4096) throw new Error('Subscription filters are too long.');
  const input = JSON.parse(raw);
  if(!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Filters must be an object.');
  if(Object.keys(input).some(key => !keys.includes(key))) throw new Error('Unknown subscription filter.');
  const f = {...defaults, ...input};
  for(const key of ['query','account','topic','product']) {
    if(typeof f[key] !== 'string' || f[key].length > 250) throw new Error('Invalid text filter.');
    f[key] = f[key].trim();
  }
  f.query = f.query.toLowerCase().split(/\s+/).filter(Boolean).sort().join(' ');
  if(!Array.isArray(f.countries) || f.countries.length > 250 || f.countries.some(c => typeof c !== 'string' || !/^[A-Z]{2}$/.test(c))) throw new Error('Invalid countries.');
  f.countries = [...new Set(f.countries)].sort();
  if(!Array.isArray(f.matlab_releases) || f.matlab_releases.length > 250 ||
      f.matlab_releases.some(release => typeof release !== 'string' || !/^R\d{4}[ab]$/.test(release))) {
    throw new Error('Invalid MATLAB releases.');
  }
  f.matlab_releases = [...new Set(f.matlab_releases)].sort();
  for(const key of ['from','to','discovered_from','discovered_to']) {
    const value = f[key];
    if(typeof value !== 'string' || (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value))) throw new Error('Invalid date.');
  }
  if(f.from && f.to && f.from > f.to) throw new Error('Publication start must not follow end.');
  if(f.discovered_from && f.discovered_to && f.discovered_from > f.discovered_to) throw new Error('Discovery start must not follow end.');
  if(!Number.isInteger(f.rolling_days) || f.rolling_days < 0 || f.rolling_days > 3650) throw new Error('Invalid rolling window.');
  if(typeof f.first !== 'boolean' || typeof f.corresponding !== 'boolean') throw new Error('Invalid author role.');
  if(!['all','recent'].includes(f.view) || !['','MATLAB','Simulink'].includes(f.product)) throw new Error('Invalid view or product.');
  return Object.fromEntries(keys.filter(key =>
    key === 'matlab_releases' ? f[key].length : !key.startsWith('discovered_') || f[key]
  ).map(key => [key, f[key]]));
}

export const retentionDays = 7;

export function renderFeed(dataset, f, url, pagesUrl, now = new Date()) {
  const cutoff = now.getTime() - retentionDays * 86400000;
  const seen = new Set();
  const rows = matching(dataset.papers, {...f, sort:'seen_desc'}, now).filter(row => {
    const date = Date.parse(row.discovered_at), id = row.doi.toLowerCase();
    if(!Number.isFinite(date) || date < cutoff || date > now.getTime() || seen.has(id)) return false;
    seen.add(id); return true;
  });
  const site = new URL(pagesUrl.replace(/\/$/, '') + '/');
  site.searchParams.set('filters', JSON.stringify(f));
  const items = rows.map(row => {
    const description = `Published: ${row.publication_date}\nJournal: ${row.journal}\nAuthors: ${(row.authors || []).join(', ')}\nUniversities: ${(row.universities || []).join('; ')}\n${row.quotes || ''}`;
    return `<item><title>${xml(row.title)}</title><link>${xml(row.doi)}</link><guid isPermaLink="false">${xml(row.doi.toLowerCase())}</guid><pubDate>${new Date(row.discovered_at).toUTCString()}</pubDate><description>${xml(description)}</description></item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>PFinder — filtered paper updates</title><link>${xml(site.href)}</link><description>Papers matching your saved filters, first discovered in the last ${retentionDays} days. Existing papers may appear on initial subscription.</description><atom:link href="${xml(url.href)}" rel="self" type="application/rss+xml"/><ttl>15</ttl>${items}</channel></rss>`;
}

export async function handleRequest(request, env, ctx, fetcher = fetch, cache = globalThis.caches?.default) {
  const url = new URL(request.url);
  if(!['GET','HEAD'].includes(request.method)) return new Response('Use GET or HEAD.', {status:405, headers:{Allow:'GET, HEAD'}});
  if(url.pathname === '/') return new Response('PFinder RSS: use /feed?filters=<URL-encoded JSON>. Documentation: https://github.com/angeloyeo/PFinder/tree/main/rss');
  if(url.pathname !== '/feed') return new Response('Not found.', {status:404});
  let f;
  try { f = parseFilters(url); } catch { return new Response('Invalid subscription filters.', {status:400}); }
  url.search = ''; url.searchParams.set('filters', JSON.stringify(f));
  const pages = (env.PAGES_URL || 'https://angeloyeo.github.io/PFinder').replace(/\/$/, '');
  const source = new Request(pages + '/data/rss-papers.json');
  try {
    const key = new Request(url);
    let feed = await cache?.match(key);
    if(!feed) {
      const upstream = await fetcher(source, {signal:AbortSignal.timeout(20000),
        cf:{cacheEverything:true,cacheTtlByStatus:{'200':900,'400-599':0}}});
      if(!upstream.ok) throw new Error('Archive unavailable.');
      const dataset = await upstream.json();
      if(!Array.isArray(dataset.papers) || !dataset.metadata?.dataset_sha256) throw new Error('Invalid archive.');
      if(f.topic && f.topic !== unclassified && !dataset.metadata.fields.includes(f.topic)) return new Response('Unknown application area.', {status:400});
      const body = renderFeed(dataset, f, url, pages);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
      const etag = '"' + [...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('') + '"';
      feed = new Response(body,{headers:{'Content-Type':'application/rss+xml; charset=utf-8','Cache-Control':'public, max-age=900',ETag:etag,'X-Content-Type-Options':'nosniff'}});
      if(cache) ctx.waitUntil(cache.put(key, feed.clone()));
    }
    const headers = feed.headers, etag = headers.get('ETag');
    if(request.headers.get('If-None-Match')?.split(',').some(value => value.trim().replace(/^W\//,'') === etag || value.trim() === '*')) return new Response(null, {status:304, headers});
    return request.method === 'HEAD' ? new Response(null,{headers}) : feed;
  } catch {
    return new Response('The paper archive is temporarily unavailable. Please retry later.', {status:503, headers:{'Retry-After':'300','Cache-Control':'no-store'}});
  }
}

export default {fetch:handleRequest};
