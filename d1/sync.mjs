const upsertPaper = `
  INSERT INTO papers (doi, publication_date, discovered_at, record_json)
  VALUES (?, ?, ?, ?)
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
  VALUES (?, ?, ?, ?)
  ON CONFLICT(doi) DO UPDATE SET search_text = excluded.search_text,
    title_key = excluded.title_key, original_doi = excluded.original_doi
  WHERE paper_search.search_text <> excluded.search_text
     OR paper_search.title_key <> excluded.title_key
     OR paper_search.original_doi <> excluded.original_doi
`;

export async function syncRequest(request, env) {
  const reply = (data, status = 200) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});
  const encoder = new TextEncoder();
  if (!env.D1_SYNC_TOKEN) return reply({error:'Sync unavailable'}, 503);
  const [provided, expected] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(request.headers.get('Authorization') ?? '')),
    crypto.subtle.digest('SHA-256', encoder.encode('Bearer ' + env.D1_SYNC_TOKEN)),
  ]);
  if (!crypto.subtle.timingSafeEqual(provided, expected)) return reply({error:'Unauthorized'}, 401);

  if (request.method === 'GET') {
    const state = await env.DB.prepare('SELECT revision, completed_at FROM sync_state WHERE id = 1').first();
    const pending = state?.revision?.startsWith('pending:');
    return reply({revision:pending ? null : state?.revision || null,
      resume:pending ? state.revision.slice(8) : null,
      completed_at:!pending && state?.revision ? state.completed_at : null});
  }
  if (request.method === 'PATCH') {
    // Invalidate public revision checks but retain the interrupted target.
    // Only a retry of that exact target can safely resume its delta.
    const target = request.headers.get('X-Sync-Target');
    const base = request.headers.get('X-Sync-Base');
    if (target && base && [target, base].every(v => /^[a-f0-9]{40}$/.test(v))) {
      const result = await env.DB.prepare('UPDATE sync_state SET revision = ? WHERE id = 1 AND revision IN (?, ?)')
        .bind('pending:' + base + ':' + target, base, 'pending:' + base + ':' + target).run();
      if (result.meta.changes !== 1) return reply({error:'Stale sync base'}, 409);
    } else {
      await env.DB.prepare('DELETE FROM sync_state WHERE id = 1').run();
    }
    return reply({revision:null});
  }
  let body;
  try { body = await request.json(); } catch { return reply({error:'Invalid JSON'}, 400); }
  if (request.method === 'PUT') {
    if (!/^[a-f0-9]{40}$/.test(body?.revision ?? '') || !Number.isInteger(body?.total) || body.total < 1) {
      return reply({error:'Invalid checkpoint'}, 400);
    }
    const result = await env.DB.prepare(`
      INSERT INTO sync_state (id, revision, completed_at)
      SELECT 1, ?, ? WHERE (SELECT count(*) FROM papers) = ?
        AND (SELECT count(*) FROM paper_search) = ?
      ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, completed_at = excluded.completed_at
    `).bind(body.revision, new Date().toISOString(), body.total, body.total).run();
    return result.meta.changes === 1 ? reply({revision:body.revision}) : reply({error:'Paper or search count differs from snapshot'}, 409);
  }
  if (request.method !== 'POST') return reply({error:'Unsupported method'}, 405);
  if (!Array.isArray(body) || body.length < 1 || body.length > 20 ||
      !body.every(item => item?.paper?.doi?.startsWith?.('https://doi.org/') &&
        typeof item.paper.publication_date === 'string' && typeof item.paper.discovered_at === 'string' &&
        typeof item.search_text === 'string' && typeof item.title_key === 'string')) {
    return reply({error:'Invalid paper batch'}, 400);
  }
  const results = await env.DB.batch(body.flatMap(({paper, search_text, title_key}) => {
    const doi = paper.doi.toLowerCase();
    return [
      env.DB.prepare(upsertPaper).bind(doi, paper.publication_date, paper.discovered_at, JSON.stringify(paper)),
      env.DB.prepare(upsertSearch).bind(doi, search_text, title_key, paper.doi),
    ];
  }));
  return reply({processed:body.length,
    rows_read:results.reduce((sum, row) => sum + (row.meta.rows_read ?? 0), 0),
    rows_written:results.reduce((sum, row) => sum + (row.meta.rows_written ?? 0), 0)});

}
