import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {DIMENSIONS, INDEX, MODEL} from './model.mjs';

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.PFINDER_VECTORIZE_TOKEN;
if (!/^[a-f0-9]{32}$/i.test(account || '') || !token) {
  throw new Error('Set CLOUDFLARE_ACCOUNT_ID and PFINDER_VECTORIZE_TOKEN.');
}
const api = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const index = `/vectorize/v2/indexes/${INDEX}`;

async function cloud(path, options = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(api + path, {
      ...options, signal:AbortSignal.timeout(90000),
      headers:{Authorization:`Bearer ${token}`, ...options.headers},
    });
    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await response.body?.cancel();
      await delay(2000 * 2 ** attempt);
      continue;
    }
    const body = await response.json();
    if (!response.ok || body.success === false) {
      const error = new Error(`Cloudflare ${path.split('?')[0]} returned ${response.status}: ${JSON.stringify(body.errors || body.error)}`);
      error.cloudflareCode = body.errors?.[0]?.code;
      throw error;
    }
    return body.result ?? body;
  }
}

function post(path, body, type = 'application/json') {
  return cloud(path, {
    method:'POST', headers:{'Content-Type':type},
    body:type === 'application/json' ? JSON.stringify(body) : body,
  });
}

async function listIds() {
  // An index mutation can invalidate a cursor between pages.
  for (let attempt = 0; ; attempt++) {
    try {
      return await readIds();
    } catch (error) {
      if (error.cloudflareCode !== 40052 || attempt >= 7) throw error;
      await delay(5000);
    }
  }
}

async function readIds() {
  const ids = new Set();
  let cursor;
  do {
    const params = new URLSearchParams({count:'1000'});
    if (cursor) params.set('cursor', cursor);
    const result = await cloud(`${index}/list?${params}`);
    for (const vector of result.vectors) ids.add(vector.id);
    if (result.isTruncated && (!result.nextCursor || cursor === result.nextCursor)) {
      throw new Error('Incomplete Vectorize listing.');
    }
    cursor = result.isTruncated ? result.nextCursor : undefined;
  } while (cursor);
  return ids;
}

const response = await fetch('https://angeloyeo.github.io/PFinder/data/papers.json', {
  cache:'no-store', signal:AbortSignal.timeout(90000),
});
if (!response.ok) throw new Error(`Pages snapshot returned ${response.status}.`);
const {papers, metadata} = await response.json();
if (!Array.isArray(papers) || !papers.length || papers.length !== metadata?.total ||
    new Set(papers.map(row => row.doi?.toLowerCase())).size !== papers.length) {
  throw new Error('Invalid Pages snapshot.');
}
const desired = new Map();
for (const paper of papers) {
  const vectorMetadata = {
    doi:paper.doi.toLowerCase(),
    published:paper.publication_date,
    matlab:paper.products.includes('MATLAB'),
    simulink:paper.products.includes('Simulink'),
    countries:[...paper.countries].sort().join(','),
  };
  const text = [paper.title, paper.abstract, paper.fields.join(', '), paper.quotes]
    .filter(Boolean).join('\n\n').slice(0, 6000);
  if (!vectorMetadata.doi.startsWith('https://doi.org/') || !text) throw new Error('Invalid paper.');
  const id = createHash('sha256').update(JSON.stringify([MODEL,text,vectorMetadata])).digest('hex');
  desired.set(id, {id, text, metadata:vectorMetadata});
}

const existing = await listIds();
const pending = [...desired.values()].filter(({id}) => !existing.has(id));
const obsolete = [...existing].filter(id => !desired.has(id));
console.log(`Indexing ${pending.length} new or changed papers, removing ${obsolete.length} old vectors.`);
for (let offset = 0; offset < pending.length; offset += 16) {
  const batch = pending.slice(offset, offset + 16);
  const result = await post('/ai/v1/embeddings', {model:MODEL, input:batch.map(paper => paper.text)});
  const embeddings = new Map(result.data.map(({index, embedding}) => [index, embedding]));
  const ndjson = batch.map(({id, metadata}, position) => {
    const values = embeddings.get(position);
    if (values?.length !== DIMENSIONS || !values.every(Number.isFinite)) {
      throw new Error('Workers AI returned an invalid embedding.');
    }
    return JSON.stringify({id, values, metadata});
  }).join('\n') + '\n';
  await post(`${index}/upsert`, ndjson, 'application/x-ndjson');
  if ((offset + 16) % 256 === 0 || offset + 16 >= pending.length) {
    console.log(`Queued ${Math.min(offset + 16,pending.length)} of ${pending.length} papers.`);
  }
}

async function waitForIndex(check) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const ids = await listIds();
    if (check(ids)) return;
    await delay(5000);
  }
  throw new Error('Vectorize mutations have not become visible. Re-run the sync.');
}

if (pending.length) await waitForIndex(ids => pending.every(({id}) => ids.has(id)));
for (let offset = 0; offset < obsolete.length; offset += 500) {
  await post(`${index}/delete_by_ids`, obsolete.slice(offset, offset + 500));
}
if (obsolete.length) await waitForIndex(ids => obsolete.every(id => !ids.has(id)));
console.log(`Vectorize contains ${desired.size} papers from Pages revision ${metadata.source_revision}.`);
