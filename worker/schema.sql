-- Run once: npx wrangler d1 execute voca-quiz --remote --file=schema.sql
-- The song bank, filled by: python3 scripts/bank.py --upload (see the README)
CREATE TABLE IF NOT EXISTS bank (
  song_id INTEGER PRIMARY KEY,   -- VocaDB song id
  rank INTEGER,                  -- rank by VocaDB rating among originals (easy <= 100, medium <= 500, hard <= 1500)
  sample INTEGER NOT NULL DEFAULT 0,   -- 1 = in the random pool
  year INTEGER,                  -- release year, for the year filter
  score INTEGER,                 -- VocaDB rating score, for the rating filter
  vocalists TEXT,                -- "|Hatsune Miku|Kasane Teto|", for the singer filter
  entry TEXT NOT NULL,           -- the guess dropdown entry, as JSON
  data TEXT NOT NULL,            -- the full song (names, media ids, hints), as JSON
  banked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bank_by_rank ON bank (rank);
CREATE INDEX IF NOT EXISTS bank_by_sample ON bank (sample);
