-- External-content index: the canonical search text stays in paper_search.
-- Build this separately from enabling PFINDER_TRIGRAM_SEARCH in the Worker.
CREATE VIRTUAL TABLE paper_search_trigram USING fts5(
    search_text,
    content='paper_search',
    content_rowid='rowid',
    tokenize='trigram case_sensitive 1'
);

CREATE TRIGGER paper_search_trigram_insert
AFTER INSERT ON paper_search BEGIN
    INSERT INTO paper_search_trigram(rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
END;

CREATE TRIGGER paper_search_trigram_delete
AFTER DELETE ON paper_search BEGIN
    INSERT INTO paper_search_trigram(paper_search_trigram, rowid, search_text)
        VALUES ('delete', OLD.rowid, OLD.search_text);
END;

CREATE TRIGGER paper_search_trigram_update
AFTER UPDATE OF search_text ON paper_search
WHEN NEW.search_text <> OLD.search_text BEGIN
    INSERT INTO paper_search_trigram(paper_search_trigram, rowid, search_text)
        VALUES ('delete', OLD.rowid, OLD.search_text);
    INSERT INTO paper_search_trigram(rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
END;

INSERT INTO paper_search_trigram(paper_search_trigram) VALUES ('rebuild');
