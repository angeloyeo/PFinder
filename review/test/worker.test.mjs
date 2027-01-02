import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {accessIdentity} from '../access.mjs';
import {localD1} from '../local-db.mjs';
import worker, {createReviewHandler} from '../worker.mjs';

const migrations = new URL('../migrations/', import.meta.url);
const origin = 'https://review.example.org';
const email = 'curator@example.org';
const doi = 'https://doi.org/10.1234/one';
const envAccess = {ACCESS_TEAM_DOMAIN: 'review-tests.cloudflareaccess.com', ACCESS_AUD: 'private-review'};

function fixture(t, initialCountry = 'JP') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(new URL(name, migrations), 'utf8'));
  db.prepare('INSERT INTO review_members(email) VALUES (?)').run(email);
  const seed = (key, priority = 1, country = 'JP') => db.prepare(
    'INSERT INTO review_candidates (doi,country,title,priority) VALUES (?,?,?,?)'
  ).run(key, country, 'Paper ' + key.split('/').at(-1), priority);
  if (initialCountry) seed(doi, 1, initialCountry);
  const env = {...envAccess, REVIEW_DB: localD1(db)};
  // This dependency is supplied by the test entry point, never by a request to the deployed Worker.
  const handle = createReviewHandler({authenticate: () => ({email})});
  const get = async path => handle(new Request(origin + '/review/api/' + path), env);
  const post = async (path, body, extraHeaders = {}) => handle(new Request(origin + '/review/api/' + path,
    {method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin, ...extraHeaders}, body: JSON.stringify(body)}), env);
  return {db, seed, env, get, post};
}

test('every page, asset, and API requires verified Access identity, and revoked members lose access', async t => {
  const {db, env, get} = fixture(t);
  const paths = ['/', '/review/', '/review/app.js', '/review/style.css', ...['session','countries','candidates','candidate','decision','apply'].map(p => '/review/api/' + p)];
  for (const path of paths) {
    const method = path.endsWith('/decision') || path.endsWith('/apply') ? 'POST' : 'GET';
    const request = new Request(origin + path, {method, headers: {'Cf-Access-Authenticated-User-Email': email}});
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 401, path);
    assert.equal((await response.json()).error, 'Sign in to access staff review.');
    assert.match(response.headers.get('Cache-Control'), /no-store/);
  }
  assert.deepEqual(await (await get('session')).json(), {email, preview: false});
  const member = createReviewHandler({authenticate: () => ({email})});
  for (const [path, mime] of [['/review/', 'text/html'], ['/review/app.js', 'text/javascript'], ['/review/style.css', 'text/css']]) {
    const result = await member(new Request(origin + path), env);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('Content-Type').split(';')[0], mime);
    assert.ok((await result.text()).length > 0);
  }
  db.prepare('DELETE FROM review_members WHERE email=?').run(email);
  const denied = createReviewHandler({authenticate: () => ({email})});
  for (const path of paths) assert.equal((await denied(new Request(origin + path), env)).status, 403, path);
});

test('Access checks signed application tokens against the configured team, audience and validity period', async () => {
  const key = await crypto.subtle.generateKey({name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256'}, true, ['verify', 'sign']);
  const jwk = {...await crypto.subtle.exportKey('jwk', key.publicKey), kid: 'test'};
  const base64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const valid = {iss: 'https://' + envAccess.ACCESS_TEAM_DOMAIN, aud: [envAccess.ACCESS_AUD], email,
    exp: now + 300, nbf: now - 5, type: 'app'};
  async function authenticate(overrides = {}, keyId = jwk.kid, trusted = jwk) {
    const message = base64({alg: 'RS256', kid: keyId}) + '.' + base64({...valid, ...overrides});
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, Buffer.from(message));
    const request = new Request(origin, {headers: {'Cf-Access-Jwt-Assertion': message + '.' + Buffer.from(signature).toString('base64url')}});
    return accessIdentity(request, envAccess, () => [trusted]);
  }
  assert.deepEqual(await authenticate(), {email});
  for (const invalid of [{exp: now - 1}, {nbf: now + 900}, {iss: 'https://other.cloudflareaccess.com'},
    {aud: 'other-app'}, {email: ''}, {type: 'service_token'}]) assert.equal(await authenticate(invalid), null);
  assert.equal(await authenticate({}, 'retired-key'), null);
  const otherKey = await crypto.subtle.generateKey(key.publicKey.algorithm, true, ['verify','sign']);
  const otherJwk = {...await crypto.subtle.exportKey('jwk', otherKey.publicKey), kid: jwk.kid};
  assert.equal(await authenticate({}, jwk.kid, otherJwk), null);
});

test('validated decisions queue immediately, all revisions are attributed, stale writes and cross-origin changes are blocked', async t => {
  const {db, get, post} = fixture(t);
  const confirmed = {doi, revision: 0, verdict: 'confirmed', products: ['MATLAB'], quote: 'We analysed the signals in MATLAB.',
    sourceUrl: 'https://example.org/methods', memo: 'Methods'};
  assert.equal((await post('decision', confirmed, {Origin: 'https://other.example.org'})).status, 403);
  assert.equal((await post('decision', confirmed, {'Content-Type': 'text/plain'})).status, 415);
  for (const invalid of [{products: []}, {quote: '  '}, {sourceUrl: ''}, {products: ['unlisted']},
    {sourceUrl: 'file:///source'}, {sourceUrl: 'https:paper.example'}, {sourceUrl: 'https://example.org/paper supplement'}])
    assert.equal((await post('decision', {...confirmed, ...invalid})).status, 400);
  assert.match((await (await post('decision', {...confirmed, quote: ''})).json()).error, /quote the evidence/);
  let response = await post('decision', {...confirmed, actor: 'another@example.org'});
  assert.equal(response.status, 200);
  let current = await response.json();
  assert.equal(current.decision.actor, email);
  assert.ok(Date.parse(current.decision.createdAt));
  assert.equal(current.applyState, 'queued');
  assert.equal(db.prepare('SELECT count(*) AS n FROM review_applications').get().n, 1);
  assert.equal((await post('decision', confirmed)).status, 409);
  assert.equal((await post('apply', {doi, revision: 0})).status, 409);
  assert.equal((await (await get('candidates?status=ready')).json()).items.length, 0);
  for (let i = 0; i < 2; i++) {
    response = await post('apply', {doi, revision: 1});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).applyState, 'queued');
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM review_applications').get().n, 1);
  assert.equal((await post('decision', {doi, revision: 1, verdict: 'rejected'})).status, 409);
  db.prepare("UPDATE review_applications SET state='applied',applied_at='2026-11-01T01:00:00Z' WHERE doi=?").run(doi);
  current = await (await post('apply', {doi, revision: 1})).json();
  assert.equal(current.applyState, 'applied');
  assert.equal(current.decision.requestedBy, email);
  response = await post('decision', {doi, revision: 1, verdict: 'rejected', memo: 'Only a citation.'});
  assert.equal(response.status, 200);
  db.prepare("UPDATE review_applications SET state='applied' WHERE doi=? AND revision=2").run(doi);
  response = await post('decision', {doi, revision: 2, verdict: 'deferred', memo: 'Supplement unavailable.'});
  assert.equal(response.status, 200);
  current = await response.json();
  assert.deepEqual(current.history.map(d => [d.revision, d.verdict]), [[3,'deferred'],[2,'rejected'],[1,'confirmed']]);
  assert.equal(current.history[2].quote, confirmed.quote);
  assert.equal(current.history[2].sourceUrl, confirmed.sourceUrl);
  assert.equal((await post('apply', {doi, revision: 3})).status, 200);
  db.prepare("UPDATE review_applications SET state='failed',error='unavailable' WHERE doi=? AND revision=3").run(doi);
  assert.equal((await (await get('candidates?status=ready')).json()).items[0].applyState, 'failed');
  assert.equal((await (await post('apply', {doi, revision: 3})).json()).applyState, 'queued');
});

test('historical application errors render in English without changing staff notes, evidence, or stored history', async t => {
  const {db, get, post} = fixture(t);
  const original = '발행일을 확인할 수 없습니다.';
  const decision = {doi, revision: 0, verdict: 'confirmed', products: ['MATLAB'],
    quote: original, memo: original, sourceUrl: 'https://example.org/methods'};
  await post('decision', decision);
  await post('apply', {doi, revision: 1});
  db.prepare("UPDATE review_applications SET state='failed', error=? WHERE doi=?").run(original, doi);
  const detail = await (await get('candidate?doi=' + encodeURIComponent(doi))).json();
  assert.equal(detail.decision.applyError, 'The publication date is missing or invalid.');
  assert.equal(detail.history[0].applyError, detail.decision.applyError);
  assert.equal(detail.decision.quote, original);
  assert.equal(detail.decision.memo, original);
  assert.equal(db.prepare('SELECT error FROM review_applications WHERE doi=?').get(doi).error, original);
  const diagnostic = 'External provider returned HTTP 503';
  db.prepare('UPDATE review_applications SET error=? WHERE doi=?').run(diagnostic, doi);
  assert.equal((await (await get('candidate?doi=' + encodeURIComponent(doi))).json()).decision.applyError, diagnostic);
});

test('country pages use indexed cursors, deduplicate shared DOIs and retain reviewed history after refresh', async t => {
  const {db, get, post, seed} = fixture(t);
  for (let i = 1; i <= 17; i++) seed('https://doi.org/10.1234/' + i, i % 3);
  db.prepare('INSERT INTO review_candidate_countries(country,doi,priority) VALUES (?,?,?)').run('KR', doi, 6);
  assert.deepEqual(await (await get('countries')).json(), {countries: ['JP','KR']});
  const keys = [];
  let cursor = '', previousPriority = Infinity;
  do {
    const page = await (await get('candidates?country=JP&limit=5&cursor=' + cursor)).json();
    assert.ok(page.items.length <= 5);
    for (const row of page.items) {
      assert.ok(row.priority <= previousPriority);
      previousPriority = row.priority;
      keys.push(row.doi);
    }
    cursor = page.nextCursor;
    if (cursor) assert.equal((await get('candidates?country=KR&cursor=' + cursor)).status, 400);
  } while (cursor);
  assert.equal(keys.length, 18);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal((await get('candidates?limit=100000')).status, 400);
  assert.deepEqual((await (await get('candidates?country=KR')).json()).items.map(x => x.doi), [doi]);
  await post('decision', {doi, revision: 0, verdict: 'deferred'});
  db.prepare('UPDATE review_candidates SET available=0 WHERE doi=?').run(doi);
  assert.equal((await (await get('candidates?country=KR')).json()).items.length, 0);
  assert.equal((await (await get('candidates?country=KR&status=deferred')).json()).items[0].doi, doi);
  const detail = await (await get('candidate?doi=' + encodeURIComponent(doi))).json();
  assert.deepEqual(detail.countries, ['JP','KR']);
  assert.deepEqual(detail.sentences, []);
  assert.equal(detail.holdReason, '');
  db.prepare("UPDATE review_applications SET state='applied' WHERE doi=? AND revision=1").run(doi);
  assert.equal((await post('decision', {doi, revision: 1, verdict: 'rejected'})).status, 200);
});

test('the default queue pages across countries without repeating a shared DOI', async t => {
  const {db,get,seed} = fixture(t, 'KR');
  const jp = 'https://doi.org/10.1234/two';
  seed(jp, 2, 'JP');
  db.prepare('INSERT INTO review_candidate_countries(country,doi,priority) VALUES (?,?,?)').run('JP', doi, 1);
  const first = await (await get('candidates?limit=1')).json();
  assert.deepEqual(first.items.map(row => row.doi), [jp]);
  const second = await (await get('candidates?country=ALL&limit=1&cursor=' + first.nextCursor)).json();
  assert.deepEqual(second.items.map(row => row.doi), [doi]);
  assert.equal(first.totalPages, 2);
  assert.equal(second.totalPages, 2);
  assert.equal(second.nextCursor, null);
  const kr = await (await get('candidates?country=KR')).json();
  assert.deepEqual(kr.items.map(row => [row.doi, row.country]), [[doi, 'KR']]);
  assert.equal(kr.totalPages, 1);
  assert.deepEqual((await (await get('candidates?country=kr')).json()).items, kr.items);
  const empty = fixture(t, null);
  assert.deepEqual(await (await empty.get('candidates')).json(), {items: [], totalPages: 0, reasons: [], nextCursor: null});
});

test('hold reason counts and pagination use distinct filter scopes', async t => {
  const {db, get, seed} = fixture(t);
  const missing = 'https://doi.org/10.1234/missing';
  const other = 'https://doi.org/10.1234/other';
  seed(missing, 2);
  seed(other, 3);
  db.prepare("UPDATE review_candidates SET hold_reason='needs_full_text' WHERE doi=?").run(other);
  const first = await (await get('candidates?country=JP&reason=__unrecorded__&limit=1')).json();
  assert.deepEqual(first.reasons, [{reason: '', count: 2}, {reason: 'needs_full_text', count: 1}]);
  assert.equal(first.totalPages, 2);
  assert.equal(first.items[0].doi, missing);
  const cursor = encodeURIComponent(first.nextCursor);
  const second = await (await get('candidates?country=JP&reason=__unrecorded__&limit=1&cursor=' + cursor)).json();
  assert.equal(second.items[0].doi, doi);
  assert.equal(second.nextCursor, null);
  assert.equal((await get('candidates?country=JP&reason=needs_full_text&cursor=' + cursor)).status, 400);
  const multi = await (await get('candidates?country=JP&reason=needs_full_text&reason=__unrecorded__&limit=1')).json();
  assert.equal(multi.totalPages, 3);
  assert.equal(multi.items[0].doi, other);
  assert.deepEqual(multi.reasons, first.reasons);
  const multiCursor = encodeURIComponent(multi.nextCursor);
  const next = await (await get('candidates?country=JP&reason=__unrecorded__&reason=needs_full_text&reason=__unrecorded__&limit=1&cursor=' + multiCursor)).json();
  assert.equal(next.items[0].doi, missing);
  assert.equal((await get('candidates?country=JP&reason=__unrecorded__&cursor=' + multiCursor)).status, 400);
});

test('retired candidates display legacy generated English equivalents and preserve research and reviewer text', async t => {
  const {db, get, post, seed} = fixture(t);
  const key = 'https://doi.org/10.1234/retired';
  seed(key, 7, 'GB');
  const url = 'https://example.org/supplement';
  const blocked = '원문 요청 2건이 차단되었거나 실패했습니다.';
  const hints = ['자동 검증 결과가 사용 미확인으로 기록되어 있습니다.', blocked,
    '2026-12-01 자동 검증 시도 후 미결입니다. 보충자료나 공개 캡슐에서 사용 근거를 확인하세요.',
    'Softcite 제품명 색인 · Simulink', '논문 제목 또는 OpenAlex 초록에 제품명이 있습니다.'];
  const links = [{label:'보충자료',url},{label:'DOI 페이지',url:key}];
  db.prepare('UPDATE review_candidates SET title=?,affiliations_json=?,sentences_json=?,links_json=?,hints_json=?,hold_reason=? WHERE doi=?')
    .run('논문 제목',JSON.stringify(['연구기관']),JSON.stringify([blocked]),JSON.stringify(links),JSON.stringify(hints),blocked,key);
  await post('decision', {doi:key,revision:0,verdict:'confirmed',products:['Simulink'],quote:blocked,memo:blocked,sourceUrl:url});
  db.prepare('UPDATE review_candidates SET available=0 WHERE doi=?').run(key);
  const detail = async () => (await (await get('candidate?doi=' + encodeURIComponent(key))).json());
  const saved = await detail();
  assert.equal(saved.country, 'GB');
  assert.equal(saved.title, '논문 제목');
  assert.deepEqual(saved.affiliations, ['연구기관']);
  assert.deepEqual(saved.sentences, [blocked]);
  assert.equal(saved.history[0].memo, blocked);
  assert.equal(saved.history[0].quote, blocked);
  assert.deepEqual(saved.links, [{label:'Supplementary material',url},{label:'DOI landing page',url:key}]);
  assert.deepEqual(saved.hints, ['Automated verification left product use unconfirmed.', '2 full-text requests were blocked or failed.',
    'Still pending after the automated check on 2026-12-01. Check the supplement or public capsule for evidence of use.',
    'Softcite product index · Simulink', 'The paper title or OpenAlex abstract mentions the product.']);
  assert.equal(saved.holdReason, saved.hints[1]);
  assert.equal(db.prepare('SELECT hold_reason FROM review_candidates WHERE doi=?').get(key).hold_reason, blocked);
  db.prepare('UPDATE review_candidates SET hints_json=? WHERE doi=?').run(JSON.stringify(['자동 검증이 보류 사유를 기록했습니다.']),key);
  assert.equal((await detail()).holdReason, blocked);  // Same words supplied as a verbatim hold reason.
  db.prepare('UPDATE review_candidates SET hints_json=?,hold_reason=? WHERE doi=?')
    .run(JSON.stringify(['자동 검증 중 오류가 기록되었습니다.']),'자동 검증 오류 · ReadTimeout',key);
  assert.equal((await detail()).holdReason,'Verification error · ReadTimeout');
});
