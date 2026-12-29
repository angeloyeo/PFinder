-- Private D1 database, separate from the public paper/search database.
CREATE TABLE review_members (
    email TEXT PRIMARY KEY COLLATE NOCASE,
    CHECK (email = trim(email) AND length(email) > 0)
);

CREATE TABLE review_countries (country TEXT PRIMARY KEY);

CREATE TABLE review_candidates (
    doi TEXT PRIMARY KEY,
    country TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    year INTEGER,
    priority INTEGER NOT NULL DEFAULT 0,
    affiliations_json TEXT NOT NULL DEFAULT '[]',
    links_json TEXT NOT NULL DEFAULT '[]',
    sentences_json TEXT NOT NULL DEFAULT '[]',
    hints_json TEXT NOT NULL DEFAULT '[]',
    hold_reason TEXT NOT NULL DEFAULT '',
    paper_json TEXT,
    checkpoint TEXT,
    available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected','deferred')),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    apply_state TEXT NOT NULL DEFAULT 'none' CHECK (apply_state IN ('none','queued','applied','failed'))
);

-- A DOI can occur in several country checkpoints. Decisions belong to the DOI.
CREATE TABLE review_candidate_countries (
    country TEXT NOT NULL,
    doi TEXT NOT NULL REFERENCES review_candidates(doi),
    priority INTEGER NOT NULL DEFAULT 0,
    available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0,1)),
    status TEXT NOT NULL DEFAULT 'pending',
    apply_state TEXT NOT NULL DEFAULT 'none',
    PRIMARY KEY (country, doi)
);
CREATE INDEX review_country_by_doi ON review_candidate_countries(doi, available);
CREATE TRIGGER review_add_membership AFTER INSERT ON review_candidates BEGIN
    INSERT INTO review_candidate_countries (country,doi,priority,available)
        VALUES (NEW.country,NEW.doi,NEW.priority,NEW.available);
END;
CREATE TRIGGER review_add_country AFTER INSERT ON review_candidate_countries BEGIN
    INSERT OR IGNORE INTO review_countries (country) VALUES (NEW.country);
    UPDATE review_candidate_countries SET (status,apply_state) =
        (SELECT status,apply_state FROM review_candidates WHERE doi = NEW.doi)
        WHERE country = NEW.country AND doi = NEW.doi;
END;
CREATE TRIGGER review_retire_published AFTER UPDATE OF available ON review_candidates
    WHEN NEW.available = 0 BEGIN
    UPDATE review_candidate_countries SET available = 0 WHERE doi = NEW.doi;
END;
CREATE TRIGGER review_project_status AFTER UPDATE OF status,apply_state ON review_candidates BEGIN
    UPDATE review_candidate_countries SET status = NEW.status, apply_state = NEW.apply_state WHERE doi = NEW.doi;
END;

CREATE INDEX review_pending_page ON review_candidate_countries(country, priority DESC, doi DESC)
    WHERE status = 'pending' AND available = 1;
CREATE INDEX review_decided_page ON review_candidate_countries(country, status, priority DESC, doi DESC);
CREATE INDEX review_ready_page ON review_candidate_countries(country, priority DESC, doi DESC)
    WHERE status <> 'pending' AND apply_state IN ('none','failed');

CREATE TABLE review_decisions (
    doi TEXT NOT NULL REFERENCES review_candidates(doi),
    revision INTEGER NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('confirmed','rejected','deferred')),
    products_json TEXT NOT NULL,
    quote TEXT NOT NULL,
    source_url TEXT NOT NULL,
    memo TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (doi, revision)
);

CREATE TRIGGER review_save_revision AFTER INSERT ON review_decisions BEGIN
    UPDATE review_candidates SET revision = NEW.revision, status = NEW.verdict, apply_state = 'none'
        WHERE doi = NEW.doi;
END;

CREATE TABLE review_applications (
    doi TEXT NOT NULL,
    revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','applied','failed')),
    requested_by TEXT NOT NULL,
    requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    applied_at TEXT,
    error TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (doi, revision),
    FOREIGN KEY (doi, revision) REFERENCES review_decisions (doi, revision)
);
CREATE INDEX review_queued_applications ON review_applications(requested_at, doi)
    WHERE state = 'queued';

CREATE TRIGGER review_enqueue AFTER INSERT ON review_applications BEGIN
    UPDATE review_candidates SET apply_state = NEW.state WHERE doi = NEW.doi AND revision = NEW.revision;
END;
CREATE TRIGGER review_acknowledge AFTER UPDATE OF state ON review_applications BEGIN
    UPDATE review_candidates SET apply_state = NEW.state WHERE doi = NEW.doi AND revision = NEW.revision;
END;
