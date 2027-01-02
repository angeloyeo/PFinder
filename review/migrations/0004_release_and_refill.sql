ALTER TABLE review_decisions ADD COLUMN matlab_releases TEXT NOT NULL DEFAULT '';
ALTER TABLE review_candidates ADD COLUMN replaces_doi TEXT REFERENCES review_candidates(doi);
CREATE UNIQUE INDEX review_candidate_replacement ON review_candidates(replaces_doi);

CREATE TABLE review_refill_requests (
    doi TEXT PRIMARY KEY REFERENCES review_candidates(doi),
    published_at TEXT NOT NULL
);

CREATE TRIGGER review_request_refill AFTER UPDATE OF state ON review_applications
WHEN OLD.state = 'queued' AND NEW.state = 'applied'
    AND EXISTS (SELECT 1 FROM review_decisions WHERE doi=NEW.doi AND revision=NEW.revision AND verdict='confirmed')
    AND NOT EXISTS (
        SELECT 1 FROM review_applications a JOIN review_decisions d USING (doi, revision)
        WHERE a.doi=NEW.doi AND a.revision<>NEW.revision AND a.state='applied' AND d.verdict='confirmed'
    )
BEGIN
    INSERT OR IGNORE INTO review_refill_requests VALUES (NEW.doi, NEW.applied_at);
END;
