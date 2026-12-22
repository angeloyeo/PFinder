import {DIMENSIONS, MODEL} from './model.mjs';

const origin = 'https://angeloyeo.github.io';
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
};
const date = value => (
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined
);

export default {
  async fetch(request, env) {
    const json = (body, status = 200) => Response.json(body, {status, headers});
    if (new URL(request.url).pathname !== '/search') return json({error:'Not found.'}, 404);
    const requestOrigin = request.headers.get('Origin');
    if (requestOrigin && requestOrigin !== origin) return json({error:'Origin unavailable.'}, 403);
    if (request.method === 'OPTIONS') return new Response(null, {status:204, headers});
    if (request.method !== 'POST') return json({error:'Use POST.'}, 405);
    if (!request.headers.get('Content-Type')?.startsWith('application/json')) {
      return json({error:'Use application/json.'}, 415);
    }
    try {
      const key = request.headers.get('CF-Connecting-IP') || 'unknown';
      const limit = await env.SEARCH_LIMIT.limit({key});
      if (!limit.success) return json({error:'Too many searches. Try again in a minute.'}, 429);
      const reader = request.body?.getReader();
      if (!reader) return json({error:'Enter a search phrase.'}, 400);
      const decoder = new TextDecoder();
      let raw = '', size = 0;
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 12000) {
          await reader.cancel();
          return json({error:'Search request is too large.'}, 413);
        }
        raw += decoder.decode(value, {stream:true});
      }
      let body;
      try { body = JSON.parse(raw + decoder.decode()); }
      catch { return json({error:'Invalid search request.'}, 400); }
      const query = typeof body?.query === 'string' ? body.query.trim() : '';
      if (!query || query.length > 250) return json({error:'Enter 1–250 characters.'}, 400);
      const from = date(body.from), to = date(body.to);
      if (from && to && from > to) return json({matches:[]});
      const filter = {};
      if (body.product === 'MATLAB') filter.matlab = true;
      if (body.product === 'Simulink') filter.simulink = true;
      if (from || to) {
        filter.published = {};
        if (from) filter.published.$gte = from;
        if (to) filter.published.$lte = to;
      }
      const countries = Array.isArray(body.countrySets) && body.countrySets.length <= 512
        ? body.countrySets.filter(value => typeof value === 'string' && /^[A-Z]{2}(,[A-Z]{2}){0,13}$/.test(value))
        : [];
      const embedding = (await env.AI.run(MODEL, {text:[query]})).data?.[0];
      if (embedding?.length !== DIMENSIONS) throw new Error('Unexpected embedding dimensions.');
      const options = {topK:50, returnMetadata:'all'};
      const groups = [];
      for (let offset = 0; offset < countries.length; offset += 32) {
        groups.push({...filter, countries:{$in:countries.slice(offset, offset + 32)}});
      }
      if (!groups.length) groups.push(filter);
      const results = await Promise.all(groups.map(group=>env.PAPERS.query(embedding,
        Object.keys(group).length ? {...options,filter:group} : options)));
      const matches = results.flatMap(result=>result.matches).sort((a,b)=>b.score-a.score);
      const dois = new Set(matches.map(({metadata})=>metadata?.doi).filter(Boolean));
      return json({matches:[...dois].slice(0,options.topK)});
    } catch {
      return json({error:'Natural language search is temporarily unavailable.'}, 503);
    }
  },
};
