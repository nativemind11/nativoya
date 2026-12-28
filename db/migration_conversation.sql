-- Run once in Supabase SQL Editor. Safe to re-run. Touches no existing table.
CREATE TABLE IF NOT EXISTS conv_teams (
  id SERIAL PRIMARY KEY,
  leader_name TEXT NOT NULL,
  leader_code TEXT UNIQUE NOT NULL,
  join_code TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS conv_people (
  id SERIAL PRIMARY KEY,
  team_id INTEGER NOT NULL REFERENCES conv_teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('male','female')),
  email TEXT,
  pair_no INTEGER,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','recording','done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (team_id, email)
);
-- if an earlier version of this file was already run
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='conv_people' AND column_name='phone') THEN
    ALTER TABLE conv_people RENAME COLUMN phone TO email;
  END IF;
END $$;
-- private follow-up link per person (existing rows get one too)
ALTER TABLE conv_people ADD COLUMN IF NOT EXISTS token TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text,'-','');
ALTER TABLE conv_people ALTER COLUMN email DROP NOT NULL;
ALTER TABLE conv_teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE conv_people ENABLE ROW LEVEL SECURITY;
