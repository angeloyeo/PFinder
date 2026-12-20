CREATE TABLE IF NOT EXISTS sync_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision TEXT NOT NULL,
    completed_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS papers_sync_insert
AFTER INSERT ON papers
BEGIN
    INSERT INTO paper_universities SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.universities') GROUP BY value;
    INSERT INTO paper_fields SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.fields') GROUP BY value;
    INSERT INTO paper_products SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.products') GROUP BY value;
END;

CREATE TRIGGER IF NOT EXISTS papers_sync_update
AFTER UPDATE OF record_json ON papers
WHEN NEW.record_json <> OLD.record_json
BEGIN
    DELETE FROM paper_universities WHERE doi = NEW.doi;
    DELETE FROM paper_fields WHERE doi = NEW.doi;
    DELETE FROM paper_products WHERE doi = NEW.doi;
    INSERT INTO paper_universities SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.universities') GROUP BY value;
    INSERT INTO paper_fields SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.fields') GROUP BY value;
    INSERT INTO paper_products SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.products') GROUP BY value;
END;
