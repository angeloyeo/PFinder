CREATE TABLE sync_progress (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    base TEXT,
    target TEXT NOT NULL,
    digest TEXT NOT NULL,
    total INTEGER NOT NULL,
    count INTEGER NOT NULL,
    cursor INTEGER NOT NULL,
    day TEXT NOT NULL,
    charged INTEGER NOT NULL
);
