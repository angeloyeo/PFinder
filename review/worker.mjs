import {accessIdentity} from './access.mjs';
import {candidateDisplay} from './candidate-display.mjs';
import applicationErrors from './application-errors.json' with {type: 'json'};
import {html, css, js} from './ui.mjs';

const api = '/review/api/';
const verdicts = ['confirmed', 'rejected', 'deferred'];
const legacyApplicationErrors = new Map(Object.values(applicationErrors).map(({legacy, message}) => [legacy, message]));
const assets = new Map([
  ['/review/', [html, 'text/html']],
  ['/review/style.css', [css, 'text/css']],
  ['/review/app.js', [js, 'text/javascript']],
]);
const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(value, status = 200) {
  return Response.json(value, {status, headers: privateHeaders});
}

function canonicalDoi(input) {
  const value = typeof input === 'string' ? input.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '') : '';
  if (value.length > 1024 || !/^10\.\d{4,9}\/[^\s|]+$/i.test(value)) throw new RequestError(400, 'Enter a valid DOI.');
  return 'https://doi.org/' + value.toLowerCase();
}

function cursorFor(country, status, row) {
  const bytes = new TextEncoder().encode(JSON.stringify([country, status, row.priority, row.doi]));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function pageAfter(cursor, country, status) {
  if (!cursor) return [];
  try {
    if (cursor.length > 8000) throw new Error();
    const bytes = Uint8Array.from(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
    const [savedCountry, savedStatus, priority, doi] = JSON.parse(new TextDecoder().decode(bytes));
    if (savedCountry !== country || savedStatus !== status || !Number.isSafeInteger(priority)) throw new Error();
    return [priority, canonicalDoi(doi)];
  } catch {
    throw new RequestError(400, 'Refresh the candidate list to continue.');
  }
}

async function listCandidates(db, params) {
  let country = params.get('country')?.toUpperCase();
  const status = params.get('status') || 'pending';
  const limit = Number(params.get('limit') ?? 10);
  if ((country !== undefined && !/^[A-Z]{2}$/.test(country)) || ![...verdicts, 'pending', 'ready'].includes(status) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new RequestError(400, 'Check the country, review status, and page size.');
  if (country === undefined) {
    const first = await db.prepare('SELECT country FROM review_countries ORDER BY country LIMIT 1').first();
    if (!first) return {items: [], nextCursor: null};
    country = first.country;
  }
  const reason = status === 'pending' ? (params.get('reason') || '') : '';
  if (reason.length > 1000) throw new RequestError(400, 'Check the hold reason.');
  const cursorStatus = reason ? JSON.stringify([status, reason]) : status;
  const after = pageAfter(params.get('cursor'), country, cursorStatus);
  const args = [country];
  let filter;
  if (status === 'pending') filter = "m.status = 'pending' AND m.available = 1 AND c.available = 1";
  else if (status === 'ready') filter = "m.status <> 'pending' AND m.apply_state IN ('none','failed')";
  else { filter = 'm.status = ?'; args.push(status); }
  const reasons = status === 'pending' && await db.prepare(`SELECT c.hold_reason AS reason, count(*) AS count
    FROM review_candidate_countries m JOIN review_candidates c ON c.doi=m.doi
    WHERE m.country=? AND m.status='pending' AND m.available=1 AND c.available=1
    GROUP BY c.hold_reason ORDER BY count DESC, reason`).bind(country).all();
  if (reason) args.push(reason === '__unrecorded__' ? '' : reason);
  const {results} = await db.prepare(`SELECT m.doi,coalesce(nullif(d.title,''),c.title) AS title,c.year,m.country,m.priority,c.status,c.revision,c.apply_state AS applyState
    FROM review_candidate_countries AS m JOIN review_candidates AS c ON c.doi = m.doi
    LEFT JOIN review_decisions AS d ON d.doi=c.doi AND d.revision=c.revision
    WHERE m.country = ? AND ${filter} ${reason ? 'AND c.hold_reason = ?' : ''} ${after.length ? 'AND (m.priority,m.doi) < (?,?)' : ''}
    ORDER BY m.priority DESC,m.doi DESC LIMIT ?`).bind(...args, ...after, limit + 1).all();
  const items = results.slice(0, limit);
  return {items, reasons: reasons ? reasons.results : [],
    nextCursor: results.length > limit ? cursorFor(country, cursorStatus, items.at(-1)) : null};
}

async function detail(db, doi) {
  const [candidates, decisions, memberships] = await db.batch([
    db.prepare(`SELECT doi,title,year,country,priority,status,revision,apply_state AS applyState,
      affiliations_json,links_json,sentences_json,hints_json,hold_reason AS holdReason
      FROM review_candidates WHERE doi = ? AND (revision > 0 OR (available = 1 AND EXISTS
        (SELECT 1 FROM review_candidate_countries WHERE doi = ? AND available = 1)))`).bind(doi, doi),
    db.prepare(`SELECT d.revision,d.verdict,d.products_json,d.quote,d.source_url AS sourceUrl,d.memo,d.title,d.authors,
      d.actor,d.created_at AS createdAt,coalesce(a.state,'none') AS applyState,
      a.requested_by AS requestedBy,a.requested_at AS requestedAt,a.applied_at AS appliedAt,a.error AS applyError
      FROM review_decisions d LEFT JOIN review_applications a ON a.doi=d.doi AND a.revision=d.revision
      WHERE d.doi=? ORDER BY d.revision DESC`).bind(doi),
    db.prepare('SELECT country FROM review_candidate_countries WHERE doi=? ORDER BY country').bind(doi),
  ]);
  if (!candidates.results.length) throw new RequestError(404, 'Could not find this candidate in the review queue.');
  const {affiliations_json, links_json, sentences_json, hints_json, ...candidate} = candidates.results[0];
  const history = decisions.results.map(({products_json, applyError, ...entry}) => ({
    ...entry, applyError: legacyApplicationErrors.get(applyError) ?? applyError, products: JSON.parse(products_json),
  }));
  const display = candidateDisplay(JSON.parse(links_json), JSON.parse(hints_json), candidate.holdReason);
  return {...candidate, ...display, affiliations: JSON.parse(affiliations_json),
    sentences: JSON.parse(sentences_json), countries: memberships.results.map(row => row.country),
    decision: history[0] || null, history};
}

async function readMutation(request) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) throw new RequestError(403, 'Submit this request from the staff review page.');
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new RequestError(415, 'Send the request as application/json.');
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'Include a JSON request body.');
  const decoder = new TextDecoder();
  let body = '', size = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 64 * 1024) { await reader.cancel(); throw new RequestError(413, 'The request exceeds the 65,536-byte limit.'); }
    body += decoder.decode(value, {stream: true});
  }
  let entry;
  try { entry = JSON.parse(body + decoder.decode()); } catch { throw new RequestError(400, 'The request body must contain valid JSON.'); }
  if (!entry || !Number.isSafeInteger(entry.revision) || entry.revision < 0) throw new RequestError(400, 'Provide a valid decision revision.');
  return {...entry, doi: canonicalDoi(entry.doi)};
}

function textField(value, maxLength) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > maxLength)
    throw new RequestError(400, `Enter up to ${maxLength} characters of text in this field.`);
  return value.trim();
}

async function saveDecision(db, email, entry) {
  const {doi, revision, verdict, products = []} = entry;
  const quote = textField(entry.quote, 8000), sourceUrl = textField(entry.sourceUrl, 4000), memo = textField(entry.memo, 4000);
  const title = textField(entry.title, 1000);
  const authors = textField(entry.authors, 8000).split(/\r?\n/).map(name => name.trim()).filter(Boolean).join('\n');
  if (!verdicts.includes(verdict) || !Array.isArray(products) || products.length > 2 ||
      products.some(product => !['MATLAB', 'Simulink'].includes(product))) throw new RequestError(400, 'Check the decision and the selected products.');
  if (verdict === 'confirmed' && (!products.length || !quote || !sourceUrl))
    throw new RequestError(400, 'To confirm use, select a product, quote the evidence, and include a source link.');
  if (sourceUrl) {
    let url;
    try { url = new URL(sourceUrl); } catch { /* message below */ }
    if (!url || !/^https?:\/\//i.test(sourceUrl) || /\s/.test(sourceUrl) ||
        !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new RequestError(400, 'Enter an HTTP or HTTPS link to the article or its supporting material.');
  }
  // Insert and update the current status via trigger in one atomic statement.
  const result = await db.prepare(`INSERT INTO review_decisions
    (doi,revision,verdict,products_json,quote,source_url,memo,actor,title,authors)
    SELECT doi,revision+1,?,?,?,?,?,?,?,? FROM review_candidates
    WHERE doi=? AND revision=? AND apply_state <> 'queued' AND (revision > 0 OR
      (available=1 AND EXISTS(SELECT 1 FROM review_candidate_countries WHERE doi=? AND available=1)))`)
    .bind(verdict, JSON.stringify([...new Set(products)]), quote, sourceUrl, memo, email, title, authors, doi, revision, doi).run();
  if (!result.meta.changes) throw new RequestError(409, 'Refresh the candidate to see the latest decision and whether it can be edited.');
  return detail(db, doi);
}

async function queueApplication(db, email, {doi, revision}) {
  // Retries for an already queued/applied revision are successful no-ops.
  await db.prepare(`INSERT INTO review_applications (doi,revision,state,requested_by)
    SELECT doi,revision,'queued',? FROM review_candidates WHERE doi=? AND revision=? AND revision>0
    ON CONFLICT(doi,revision) DO UPDATE SET state='queued',requested_by=excluded.requested_by,
      requested_at=excluded.requested_at,applied_at=NULL,error='' WHERE review_applications.state='failed'`)
    .bind(email, doi, revision).run();
  const current = await detail(db, doi);
  if (!revision || current.revision !== revision) throw new RequestError(409, 'Review the latest decision before requesting that it be applied.');
  return current;
}

export function createReviewHandler({authenticate = accessIdentity} = {}) {
  return async (request, env) => {
    let stage = 'access authentication';
    try {
      const identity = await authenticate(request, env);
      if (!identity?.email) throw new RequestError(401, 'Sign in to access staff review.');
      stage = 'staff membership';
      const db = env.REVIEW_DB;
      const member = await db.prepare('SELECT email FROM review_members WHERE email=?').bind(identity.email).first();
      if (!member) throw new RequestError(403, 'Your account does not have staff review access.');
      stage = 'review request';
      const email = member.email.toLowerCase();
      const url = new URL(request.url), path = url.pathname;
      if (request.method === 'GET') {
        if (path === '/' || path === '/review') return new Response(null, {status: 302, headers: {...privateHeaders, Location: '/review/'}});
        if (assets.has(path)) {
          const [value, mime] = assets.get(path);
          return new Response(value, {headers: {...privateHeaders, 'Content-Type': mime + '; charset=utf-8'}});
        }
        if (path === api + 'session') return json({email, preview: env.REVIEW_PREVIEW === true});
        if (path === api + 'countries') {
          const {results} = await db.prepare('SELECT country FROM review_countries ORDER BY country').all();
          return json({countries: results.map(row => row.country)});
        }
        if (path === api + 'candidates') return json(await listCandidates(db, url.searchParams));
        if (path === api + 'candidate') return json(await detail(db, canonicalDoi(url.searchParams.get('doi'))));
      }
      if (path === api + 'decision' || path === api + 'apply') {
        if (request.method !== 'POST') throw new RequestError(405, 'Use POST for this request.');
        const entry = await readMutation(request);
        return json(await (path === api + 'decision' ? saveDecision(db, email, entry) : queueApplication(db, email, entry)));
      }
      throw new RequestError(404, 'The requested page or API endpoint could not be found.');
    } catch (error) {
      if (error instanceof RequestError) return json({error: error.message}, error.status);
      console.error('Staff review failed', stage, error?.name, error?.stack?.split('\n').slice(1, 4).join('\n'));
      return json({error: 'Staff review is temporarily unavailable. Try again shortly.'}, 503);
    }
  };
}

export default {fetch: createReviewHandler()};
