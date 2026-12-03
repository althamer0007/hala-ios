CREATE TABLE IF NOT EXISTS files (key TEXT PRIMARY KEY, data BYTEA NOT NULL, content_type TEXT, created_at TEXT NOT NULL DEFAULT now_txt());
