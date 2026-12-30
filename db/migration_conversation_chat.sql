-- Run once in Supabase SQL Editor BEFORE deploying. Safe to re-run. Deletes nothing.
ALTER TABLE conv_people ADD COLUMN IF NOT EXISTS ext_id TEXT;
ALTER TABLE conv_people ADD COLUMN IF NOT EXISTS exported_at TIMESTAMPTZ;
ALTER TABLE conv_people ADD COLUMN IF NOT EXISTS phone TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS conv_people_phone ON conv_people (team_id, phone) WHERE phone IS NOT NULL;
CREATE TABLE IF NOT EXISTS conv_messages (
  id BIGSERIAL PRIMARY KEY,
  sender INTEGER NOT NULL REFERENCES conv_people(id) ON DELETE CASCADE,
  receiver INTEGER NOT NULL REFERENCES conv_people(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conv_messages_pair ON conv_messages (sender, receiver, id);
ALTER TABLE conv_messages ENABLE ROW LEVEL SECURITY;
