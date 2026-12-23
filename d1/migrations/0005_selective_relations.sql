DROP TRIGGER IF EXISTS papers_sync_update;

CREATE TRIGGER IF NOT EXISTS papers_sync_fields
AFTER UPDATE OF record_json ON papers
WHEN json_extract(NEW.record_json, '$.fields') IS NOT json_extract(OLD.record_json, '$.fields')
BEGIN
    DELETE FROM paper_fields WHERE doi = NEW.doi
        AND NOT EXISTS (SELECT 1 FROM json_each(NEW.record_json, '$.fields') WHERE value = paper_fields.field);
    INSERT OR IGNORE INTO paper_fields (doi, field)
        SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.fields');
END;

CREATE TRIGGER IF NOT EXISTS papers_sync_universities
AFTER UPDATE OF record_json ON papers
WHEN json_extract(NEW.record_json, '$.universities') IS NOT json_extract(OLD.record_json, '$.universities')
BEGIN
    DELETE FROM paper_universities WHERE doi = NEW.doi
        AND NOT EXISTS (SELECT 1 FROM json_each(NEW.record_json, '$.universities') WHERE value = paper_universities.university);
    INSERT OR IGNORE INTO paper_universities (doi, university)
        SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.universities');
END;

CREATE TRIGGER IF NOT EXISTS papers_sync_products
AFTER UPDATE OF record_json ON papers
WHEN json_extract(NEW.record_json, '$.products') IS NOT json_extract(OLD.record_json, '$.products')
BEGIN
    DELETE FROM paper_products WHERE doi = NEW.doi
        AND NOT EXISTS (SELECT 1 FROM json_each(NEW.record_json, '$.products') WHERE value = paper_products.product);
    INSERT OR IGNORE INTO paper_products (doi, product)
        SELECT NEW.doi, value FROM json_each(NEW.record_json, '$.products');
END;
