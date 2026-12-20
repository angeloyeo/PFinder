export function universityQueries(db, university) {
  const monthly = (date, withEarliestBatch = false) => db.prepare(`
    SELECT substr(p.${date}, 1, 7) AS month, count(*) AS papers
      ${withEarliestBatch ? ', sum(p.discovered_at = (SELECT min(discovered_at) FROM papers)) AS earliest_batch' : ''}
    FROM paper_universities u JOIN papers p ON p.doi = u.doi
    WHERE u.university = ? AND p.${date} <> ''
    GROUP BY month ORDER BY month
  `).bind(university);
  const fields = db.prepare(`
    SELECT f.field, count(*) AS papers,
           count(m.doi) AS matlab, count(s.doi) AS simulink
    FROM paper_universities u JOIN paper_fields f ON f.doi = u.doi
    LEFT JOIN paper_products m ON m.doi = u.doi AND m.product = 'MATLAB'
    LEFT JOIN paper_products s ON s.doi = u.doi AND s.product = 'Simulink'
    WHERE u.university = ?
    GROUP BY f.field ORDER BY matlab DESC, papers DESC, f.field
  `).bind(university);
  return [monthly('publication_date'), monthly('discovered_at', true), fields];
}
