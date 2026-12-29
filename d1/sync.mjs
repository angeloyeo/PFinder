// Leave room for account activity, D1 accounting overhead and FTS maintenance.
const DAILY_BUDGET = 75_000;
const CONTROL_RESERVE = 16;
const batchGuard = `
  id = 1 AND target = ? AND digest = ? AND cursor = ?
  AND (day < ? OR (day = ? AND charged + ? <= ${DAILY_BUDGET - CONTROL_RESERVE}))
  AND (SELECT revision FROM sync_state WHERE id = 1) = 'pending:' || coalesce(base, '') || ':' || target
`;
const upsertPaper = `
  INSERT INTO papers (doi, publication_date, discovered_at, record_json)
  SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sync_progress WHERE ${batchGuard})
  ON CONFLICT(doi) DO UPDATE SET
    publication_date = excluded.publication_date,
    record_json = CASE
      WHEN papers.discovered_at = excluded.discovered_at THEN excluded.record_json
      ELSE json_set(excluded.record_json, '$.discovered_at', papers.discovered_at)
    END
  WHERE papers.publication_date <> excluded.publication_date
     OR papers.record_json <> CASE WHEN papers.discovered_at = excluded.discovered_at
        THEN excluded.record_json ELSE json_set(excluded.record_json, '$.discovered_at', papers.discovered_at) END
`;

const upsertSearch = `
  INSERT INTO paper_search (doi, search_text, title_key, original_doi)
  SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sync_progress WHERE ${batchGuard})
  ON CONFLICT(doi) DO UPDATE SET search_text = excluded.search_text,
    title_key = excluded.title_key, original_doi = excluded.original_doi
  WHERE paper_search.search_text <> excluded.search_text
     OR paper_search.title_key <> excluded.title_key
     OR paper_search.original_doi <> excluded.original_doi
`;


const checkpoint = 'SELECT revision FROM sync_state WHERE id = 1';
const progress = 'SELECT * FROM sync_progress WHERE id = 1';
const revisionPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const relations = ['fields', 'products', 'universities'];
const manualSource = 'Manually verified usage evidence';

function metrics(results) {
  return {
    rows_read: results.reduce((sum, row) => sum + (row.meta.rows_read ?? 0), 0),
    rows_written: results.reduce((sum, row) => sum + (row.meta.rows_written ?? 0), 0),
  };
}

async function runSync(request, db, reply, day) {
  if (request.method === 'GET') {
    const [state, job] = await db.batch([db.prepare(checkpoint), db.prepare(progress)]);
    const revision = state.results[0]?.revision ?? null;
    const legacy = revision?.match(/^pending:([a-f0-9]{40}):([a-f0-9]{40})$/);
    const pending = revision?.startsWith('pending:') &&
      job.results[0]?.target === revision.split(':').at(-1) ? job.results[0] : null;
    return reply({protocol:2, review_withdrawals:true, day, revision:revision?.startsWith('pending:') ? null : revision,
      pending:pending ?? (legacy ? {base:legacy[1], target:legacy[2], cursor:0} : null),
      ...metrics([state, job])});
  }

  let body;
  try { body = await request.json(); } catch { return reply({error:'Invalid JSON'}, 400); }
  if (!body || !revisionPattern.test(body.target) || !digestPattern.test(body.digest)) {
    return reply({error:'Invalid sync target'}, 400);
  }
  if (body.day !== day) return reply({stop:'utc_day_changed'});

  const {base, target, digest, total, count, offset, items} = body;
  if (request.method === 'PATCH') {
    const withdrawals = body.withdrawals ?? 0;
    if ((base !== null && !revisionPattern.test(base)) || !isCount(total) ||
        !isCount(count) || !isCount(withdrawals) || withdrawals > count || count - withdrawals > total ||
        (total === 0 && !withdrawals) || (base === null && withdrawals)) {
      return reply({error:'Invalid sync plan'}, 400);
    }
    const pending = 'pending:' + (base ?? '') + ':' + target;
    const results = await db.batch([
      db.prepare(`
        INSERT INTO sync_progress (id, base, target, digest, total, count, cursor, day, charged)
        SELECT 1, ?, ?, ?, ?, ?, 0, ?, 3
        WHERE (((${checkpoint}) IS ?) OR ((${checkpoint}) = ?
          AND NOT EXISTS (SELECT 1 FROM sync_progress WHERE id = 1 AND target = ?)))
        AND NOT EXISTS (
          SELECT 1 FROM sync_progress WHERE id = 1 AND (day > ? OR (day = ? AND charged >= ?))
        )
        ON CONFLICT(id) DO UPDATE SET base=excluded.base, target=excluded.target,
          digest=excluded.digest, total=excluded.total, count=excluded.count, cursor=0,
          charged=CASE WHEN day=excluded.day THEN charged+3 ELSE 3 END, day=excluded.day
      `).bind(base, target, digest, total, count, day, base, pending, target, day, day,
               DAILY_BUDGET - CONTROL_RESERVE),
      db.prepare(`
        INSERT INTO sync_state (id, revision, completed_at)
        SELECT 1, ?, '' WHERE changes() = 1
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision
      `).bind(pending),
      db.prepare(progress),
      db.prepare(checkpoint),
    ]);
    const job = results[2].results[0];
    if (job?.target === target && job.digest === digest && results[3].results[0]?.revision === pending) {
      return reply({cursor:job.cursor, ...metrics(results)});
    }
    if (job?.day === day && job.charged >= DAILY_BUDGET - CONTROL_RESERVE) {
      return reply({stop:'daily_budget', ...metrics(results)});
    }
    return reply({error:'Stale sync plan'}, 409);
  }

  if (request.method === 'PUT') {
    const result = await db.prepare(`
      UPDATE sync_state SET revision = ?, completed_at = ?
      WHERE id = 1 AND EXISTS (
        SELECT 1 FROM sync_progress
        WHERE id = 1 AND target = ? AND digest = ? AND cursor = count
          AND sync_state.revision = 'pending:' || coalesce(base, '') || ':' || target
          AND (SELECT count(*) FROM papers) = total
          AND (SELECT count(*) FROM paper_search) = total
      )
    `).bind(target, new Date().toISOString(), target, digest).run();
    if (result.meta.changes === 1) return reply({revision:target, ...metrics([result])});
    const state = await db.prepare(checkpoint).run();
    if (state.results[0]?.revision === target) return reply({revision:target, ...metrics([result, state])});
    return reply({error:'Incomplete sync plan or paper counts differ'}, 409);
  }

  if (request.method !== 'POST') return reply({error:'Unsupported method'}, 405);
  if (!isCount(offset) || !Array.isArray(items) || items.length < 1 || items.length > 20 ||
      !items.every(item => (typeof item?.withdraw_doi === 'string' &&
        /^https:\/\/doi\.org\/10\.\d{4,9}\/[^\s|]+$/i.test(item.withdraw_doi) && Object.keys(item).length === 1) ||
        (typeof item?.paper?.doi === 'string' && item.paper.doi.startsWith('https://doi.org/') &&
        typeof item.paper.publication_date === 'string' && typeof item.paper.discovered_at === 'string' &&
        typeof item.search_text === 'string' && typeof item.title_key === 'string' &&
        !('withdraw_doi' in item) && relations.every(key => Array.isArray(item.paper[key]))))) {
    return reply({error:'Invalid paper batch'}, 400);
  }

  const dois = items.map(item => (item.withdraw_doi ?? item.paper.doi).toLowerCase());
  const lookup = await db.batch([
    db.prepare(progress),
    db.prepare(checkpoint),
    db.prepare(`
      SELECT doi, json_extract(record_json, '$.source') AS source,
        json_array_length(record_json, '$.fields') +
        json_array_length(record_json, '$.products') +
        json_array_length(record_json, '$.universities') AS relations
      FROM papers WHERE doi IN (SELECT value FROM json_each(?))
    `).bind(JSON.stringify(dois)),
  ]);
  const job = lookup[0].results[0];
  const state = lookup[1].results[0];
  if (job?.target !== target || job.digest !== digest) return reply({error:'Stale sync batch'}, 409);
  if (offset < job.cursor) return reply({cursor:job.cursor, ...metrics(lookup)});
  if (offset !== job.cursor || offset + items.length > job.count ||
      state?.revision !== 'pending:' + (job.base ?? '') + ':' + target) {
    return reply({error:'Invalid sync cursor'}, 409);
  }

  if (job.day > day) return reply({stop:'utc_day_changed', ...metrics(lookup)});

  const withdrawing = new Set(items.filter(item => item.withdraw_doi).map(item => item.withdraw_doi.toLowerCase()));
  if (lookup[2].results.some(row => withdrawing.has(row.doi) && row.source !== manualSource)) {
    return reply({error:'Withdrawal requires a manually published paper'}, 409);
  }
  const oldRelations = new Map(lookup[2].results.map(row => [row.doi, row.relations]));
  const available = DAILY_BUDGET - CONTROL_RESERVE - (job.day === day ? job.charged : 0);
  let reservation = 2; // Cursor write and accounting settlement.
  let length = 0;
  for (const {paper} of items) {
    // Count both sides of relationship updates and their indexes. Keep an
    // additional allowance for indexed paper columns and FTS shadow tables.
    const relationCount = paper ? relations.reduce((sum, key) => sum + paper[key].length, 0) : 0;
    const cost = 256 + 4 * (relationCount + (oldRelations.get(dois[length]) ?? 0));
    if (reservation + cost > available) break;
    reservation += cost;
    length++;
  }
  if (!length) return reply({stop:'daily_budget', ...metrics(lookup)});

  const guardArgs = [target, digest, offset, day, day, reservation];
  const cursor = offset + length;
  const results = await db.batch([
    ...items.slice(0, length).flatMap(({withdraw_doi, paper, search_text, title_key}, index) => withdraw_doi ? [
      db.prepare(`DELETE FROM papers WHERE doi = ? AND json_extract(record_json, '$.source') = ?
        AND EXISTS (SELECT 1 FROM sync_progress WHERE ${batchGuard})`).bind(dois[index], manualSource, ...guardArgs),
    ] : [
      db.prepare(upsertPaper).bind(dois[index], paper.publication_date, paper.discovered_at,
        JSON.stringify(paper), ...guardArgs),
      db.prepare(upsertSearch).bind(dois[index], search_text, title_key, paper.doi, ...guardArgs),
    ]),
    db.prepare(`
      UPDATE sync_progress SET cursor = ?,
        charged = CASE WHEN day = ? THEN charged + ? ELSE ? END, day = ?
      WHERE ${batchGuard}
    `).bind(cursor, day, reservation, reservation, day, ...guardArgs),
  ]);
  if (results.at(-1).meta.changes !== 1) {
    const current = await db.prepare(progress).run();
    const active = current.results[0];
    if (active?.target === target && active.digest === digest && active.cursor > offset) {
      return reply({cursor:active.cursor, ...metrics([...lookup, ...results, current])});
    }
    return reply({error:'Concurrent sync update'}, 409);
  }

  // A lost response or failed settlement leaves the reservation charged.
  // The cursor and all data writes already committed together.
  if (results.some(result => !isCount(result.meta.rows_written))) {
    return reply({cursor, ...metrics([...lookup, ...results])});
  }
  const actual = metrics(results).rows_written;
  const settlement = await db.prepare(`
    UPDATE sync_progress SET charged = charged + ?
    WHERE id = 1 AND target = ? AND digest = ? AND cursor = ? AND day = ?
  `).bind(actual + 1 - reservation, target, digest, cursor, day).run();
  return reply({cursor, ...metrics([...lookup, ...results, settlement])});
}

export async function syncRequest(request, env, day = new Date().toISOString().slice(0, 10)) {
  const reply = (data, status = 200) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});
  if (!env.D1_SYNC_TOKEN) return reply({error:'Sync unavailable'}, 503);
  const encoder = new TextEncoder();
  const [provided, expected] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(request.headers.get('Authorization') ?? '')),
    crypto.subtle.digest('SHA-256', encoder.encode('Bearer ' + env.D1_SYNC_TOKEN)),
  ]);
  if (!crypto.subtle.timingSafeEqual(provided, expected)) return reply({error:'Unauthorized'}, 401);
  try {
    return await runSync(request, env.DB, reply, day);
  } catch (error) {
    const message = String(error?.cause?.message ?? error?.message ?? '');
    if (/daily (?:D1 )?(?:row )?(?:read|write|rows read|rows written) limit|exceeded (?:(?:the|your) )?(?:daily )?(?:rows read|rows written) limit/i.test(message)) {
      return reply({stop:'cloudflare_daily_quota'});
    }
    return reply({error:'D1 sync failed'}, 500);
  }
}
