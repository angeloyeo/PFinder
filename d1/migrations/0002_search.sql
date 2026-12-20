CREATE TABLE IF NOT EXISTS paper_search (
    doi TEXT PRIMARY KEY REFERENCES papers(doi) ON DELETE CASCADE,
    search_text TEXT NOT NULL,
    title_key TEXT NOT NULL,
    original_doi TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS paper_search_title ON paper_search(title_key, doi);
