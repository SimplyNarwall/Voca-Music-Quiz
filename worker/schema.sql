-- Run once: npx wrangler d1 execute voca-quiz --remote --file=schema.sql
-- The song bank, filled by: node scripts/setup.mjs (see the README)
CREATE TABLE IF NOT EXISTS bank (
  song_id INTEGER PRIMARY KEY,   -- VocaDB song id
  rank INTEGER,                  -- rank by total views (YouTube + NicoNico) (easy <= 100, medium <= 500, hard <= 1500)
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

-- Per-song play stats, kept separate so bank updates never touch them.
-- Solve rate = solves / tries (each player who heard the song is a try). fail_streak counts rounds in a row
-- where nobody could play the clip; at 3 the song is skipped until a bank update gives it working videos.
CREATE TABLE IF NOT EXISTS song_stats (
  song_id INTEGER PRIMARY KEY,
  plays INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0,
  solves INTEGER NOT NULL DEFAULT 0,
  fail_streak INTEGER NOT NULL DEFAULT 0
);
