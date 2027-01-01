import test from 'node:test';
import assert from 'node:assert/strict';
import {parseFilters, renderFeed, handleRequest} from '../worker.mjs';

const now = new Date('2026-12-17T01:00:00Z');
const row = {doi:'https://doi.org/10.1234/ABC', title:'한글 & <Control>', journal:'Journal', publication_date:'2021-01-01', discovered_at:'2026-12-16T07:27:00Z', countries:['KR'], fields:['Control Systems'], products:['Simulink'], universities:['KAIST'], authors:['Kim'], quotes:'Use <Simulink> & MATLAB', affiliations:'KAIST', first_author_countries:['KR'], corresponding_author_countries:[]};
const dataset = {papers:[row], metadata:{fields:['Control Systems'], dataset_sha256:'abc'}};
const feedUrl = new URL('https://rss.example/feed');
const filters = value => parseFilters(new URL('https://rss.example/feed?filters='+encodeURIComponent(JSON.stringify(value))));

test('canonical subscriptions ignore country order and keyword order', () => {
  assert.deepEqual(filters({countries:['US','KR','KR'],query:' control  Kim '}), filters({countries:['KR','US'],query:'kim control'}));
});
test('reject malformed dates, booleans, unknown keys and excessive input', () => {
  for(const f of [{from:'2026-02-30'}, {from:'2026-12-18',to:'2026-12-17'}, {first:'true'}, {countries:'KR'}, {rolling_days:-1}, {sort:'title'}, {query:'a'.repeat(251)}, {view:'invalid'}]) assert.throws(()=>filters(f));
});
test('shared filters select by country, product, keywords and author roles', () => {
  const {matching} = globalThis.PFinderFilters;
  assert.equal(matching([row], filters({countries:['KR'], product:'Simulink', query:'Kim control', first:true}), now).length,1);
  for(const f of [{countries:['US']},{product:'MATLAB'},{account:'MIT'},{topic:'Robotics'},{corresponding:true},{from:'2022-01-01'},{query:'absent'},{view:'recent'},{rolling_days:30}]) assert.equal(matching([row],filters(f),now).length,0);
});
test('old publications newly discovered produce stable escaped RSS items', () => {
  const body = renderFeed(dataset,filters({}),feedUrl,'https://pages.example/project',now);
  assert.match(body, /한글 &amp; &lt;Control&gt;/);
  assert.match(body, /<guid isPermaLink="false">https:\/\/doi.org\/10.1234\/abc<\/guid>/);
  assert.match(body, /<pubDate>Wed, 16 Dec 2026 07:27:00 GMT<\/pubDate>/);
  assert.match(body, /https:\/\/pages.example\/project\/\?filters=/);
  assert.match(body, /Use &lt;Simulink&gt; &amp; MATLAB/);
  const updated = renderFeed({ ...dataset, papers:[{...row,title:'New metadata'}]},filters({}),feedUrl,'https://pages.example',now);
  assert.equal(body.match(/<guid.*?<\/guid>/)[0],updated.match(/<guid.*?<\/guid>/)[0]);
});
test('retention excludes expired or invalid discoveries, deduplicates DOI, has no count cap', () => {
  const papers=[row,{...row,doi:row.doi.toLowerCase()},{...row,doi:'https://doi.org/old',discovered_at:'2026-12-09'},{...row,doi:'https://doi.org/bad',discovered_at:''}];
  assert.equal((renderFeed({...dataset,papers},filters({}),feedUrl,'https://pages.example',now).match(/<item>/g)||[]).length,1);
  const many=Array.from({length:501},(_,i)=>({...row,doi:'https://doi.org/'+i}));
  assert.equal((renderFeed({...dataset,papers:many},filters({}),feedUrl,'https://pages.example',now).match(/<item>/g)||[]).length,501);
});
test('rolling publication window and recent view advance without dataset changes', () => {
  const papers=[{...row,publication_date:'2026-12-01'}];
  const f=filters({rolling_days:30});
  assert.equal(globalThis.PFinderFilters.matching(papers,f,now).length,1);
  assert.equal(globalThis.PFinderFilters.matching(papers,f,new Date('2027-02-01')).length,0);
});
test('request failures return 503 rather than successful empty feed', async () => {
  const response=await handleRequest(new Request(feedUrl),{}, {},async()=>new Response('error',{status:500}),null);
  assert.equal(response.status,503);
  assert.equal(response.headers.get('Cache-Control'),'no-store');
});
test('HTTP response supports RSS content type, conditional GET, HEAD and cache reuse', async () => {
  let calls=0, cached;
  const promises=[];
  const ctx={waitUntil:p=>promises.push(p)};
  const cache={match:async()=>cached?.clone(),put:async(key,response)=>{cached=response;}};
  const fetcher=async request=>{calls++; assert.equal(request.url,'https://pages.example/project/data/rss-papers.json'); return Response.json(dataset);};
  const env={PAGES_URL:'https://pages.example/project'};
  const first=await handleRequest(new Request(feedUrl),env,ctx,fetcher,cache);
  assert.equal(first.status,200);
  assert.match(first.headers.get('Content-Type'),/application\/rss\+xml/);
  await Promise.all(promises);
  const second=await handleRequest(new Request(feedUrl,{headers:{'If-None-Match':first.headers.get('ETag')}}),env,ctx,fetcher,cache);
  assert.equal(second.status,304);
  assert.equal(calls,1);
  const head=await handleRequest(new Request(feedUrl,{method:'HEAD'}),env,ctx,fetcher,cache);
  assert.equal(await head.text(),'');
});
test('invalid requests are rejected before upstream access', async () => {
  const fetcher=()=>{throw new Error('Must not fetch');};
  assert.equal((await handleRequest(new Request('https://rss.example/feed?filters=bad'),{}, {},fetcher,null)).status,400);
  assert.equal((await handleRequest(new Request(feedUrl,{method:'POST'}),{}, {},fetcher,null)).status,405);
  assert.equal((await handleRequest(new Request('https://rss.example/absent'),{}, {},fetcher,null)).status,404);
});

test('cached feeds keep their field filters and reuse equivalent subscriptions', async () => {
  const stored = new Map(), writes = [];
  const cache = {match:key=>stored.get(key.url)?.clone(), put:(key,value)=>stored.set(key.url,value)};
  const ctx = {waitUntil:promise=>writes.push(promise)};
  const current = {...row, discovered_at:new Date().toISOString()};
  const data = {...dataset,papers:[current,{...current,doi:'https://doi.org/unclassified',fields:[]}]};
  let fetches = 0;
  const fetcher = () => {fetches++; return Response.json(data);};
  async function read(topic) {
    const url = new URL(feedUrl);
    url.searchParams.set('filters', JSON.stringify({topic}));
    const response = await handleRequest(new Request(url),{},ctx,fetcher,cache);
    assert.equal(response.status,200);
    return response.text();
  }
  const classified = await read('Control Systems');
  const unclassified = await read('Unclassified');
  assert.match(classified, /<guid[^>]*>https:\/\/doi\.org\/10\.1234\/abc</);
  assert.doesNotMatch(classified, /<guid[^>]*>https:\/\/doi\.org\/unclassified</);
  assert.match(unclassified, /<guid[^>]*>https:\/\/doi\.org\/unclassified</);
  assert.doesNotMatch(unclassified, /<guid[^>]*>https:\/\/doi\.org\/10\.1234\/abc</);
  await Promise.all(writes);
  assert.equal(await read(' Control Systems '),classified);
  assert.equal(fetches,2);
});

test('discovery ranges are inclusive and independent of publication dates', () => {
  const {matching} = globalThis.PFinderFilters;
  const selected = filters({discovered_from:'2026-12-16',discovered_to:'2026-12-16'});
  assert.deepEqual(matching([row], selected, now), [row]);
  assert.equal(matching([row], filters({discovered_to:'2026-12-15'}), now).length, 0);
  assert.equal(matching([{...row,discovered_at:''}], filters({discovered_to:'2026-12-16'}), now).length, 0);
  assert.throws(() => filters({discovered_from:'2026-12-17',discovered_to:'2026-12-16'}));
});
