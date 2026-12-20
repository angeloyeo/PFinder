CREATE TABLE IF NOT EXISTS papers (
    doi TEXT PRIMARY KEY,
    publication_date TEXT NOT NULL,
    discovered_at TEXT NOT NULL,
    record_json TEXT NOT NULL CHECK (json_valid(record_json))
);

CREATE INDEX IF NOT EXISTS papers_publication_date ON papers(publication_date);
CREATE INDEX IF NOT EXISTS papers_discovered_at ON papers(discovered_at);

CREATE TABLE IF NOT EXISTS paper_universities (
    doi TEXT NOT NULL REFERENCES papers(doi) ON DELETE CASCADE,
    university TEXT NOT NULL,
    PRIMARY KEY (university, doi)
);
CREATE INDEX IF NOT EXISTS paper_universities_doi ON paper_universities(doi);

CREATE TABLE IF NOT EXISTS paper_fields (
    doi TEXT NOT NULL REFERENCES papers(doi) ON DELETE CASCADE,
    field TEXT NOT NULL,
    PRIMARY KEY (field, doi)
);
CREATE INDEX IF NOT EXISTS paper_fields_doi ON paper_fields(doi);

CREATE TABLE IF NOT EXISTS paper_products (
    doi TEXT NOT NULL REFERENCES papers(doi) ON DELETE CASCADE,
    product TEXT NOT NULL,
    PRIMARY KEY (product, doi)
);
CREATE INDEX IF NOT EXISTS paper_products_doi ON paper_products(doi);
