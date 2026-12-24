export function universityQueries(db, {account, countries}) {
  const scope = [];
  const values = [];
  if (account) {
    scope.push('p.doi IN (SELECT doi FROM paper_universities WHERE university = ?)');
    values.push(account);
  }
  if (countries.length) {
    scope.push("EXISTS (SELECT 1 FROM json_each(p.record_json, '$.countries') WHERE value = ?)");
    values.push(countries[0]);
  }
  const selection = scope.join(' AND ');
  const monthly = (date, withEarliestBatch = false) => db.prepare(`
    SELECT substr(p.${date}, 1, 7) AS month, count(*) AS papers,
           count(m.doi) AS matlab, count(s.doi) AS simulink
      ${withEarliestBatch ? ", sum(p.discovered_at = (SELECT min(discovered_at) FROM papers WHERE discovered_at <> '')) AS earliest_batch" : ''}
    FROM papers p
    LEFT JOIN paper_products m ON m.doi = p.doi AND m.product = 'MATLAB'
    LEFT JOIN paper_products s ON s.doi = p.doi AND s.product = 'Simulink'
    WHERE ${selection} AND p.${date} <> ''
    GROUP BY month ORDER BY month
  `).bind(...values);
  const fields = date => db.prepare(`
    SELECT ${date ? `substr(p.${date}, 1, 7) AS month, ` : ''}coalesce(f.field, 'Unclassified') AS field,
           count(*) AS papers, count(m.doi) AS matlab, count(s.doi) AS simulink
    FROM papers p LEFT JOIN paper_fields f ON f.doi = p.doi
    LEFT JOIN paper_products m ON m.doi = p.doi AND m.product = 'MATLAB'
    LEFT JOIN paper_products s ON s.doi = p.doi AND s.product = 'Simulink'
    WHERE ${selection} ${date ? `AND p.${date} <> ''` : ''}
    GROUP BY ${date ? 'month, ' : ''}f.field ORDER BY matlab DESC, papers DESC, f.field
  `).bind(...values);
  return [
    monthly('publication_date'), monthly('discovered_at', true),
    fields(), fields('publication_date'), fields('discovered_at'),
  ];
}
