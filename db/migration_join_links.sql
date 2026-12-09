-- ==========================================================================
-- Join page (صفحة الانضمام لجروبات الواتساب) — main site.
--
-- Run ONCE in the Supabase SQL Editor BEFORE deploying the new backend. Safe to re-run.
-- Additive only: two NEW tables, nothing existing is touched.
--
--   join_links   the WhatsApp groups the head leader manages (language / group name / link / on-off / order)
--   join_settings the page options (show/hide: members, languages, amount paid, spots left, "free to join")
--   join_visits  one row each time a visitor picks a language on the public page (first name + gender + which group they got)
-- ==========================================================================
CREATE TABLE IF NOT EXISTS join_links (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  language   TEXT NOT NULL,
  group_name TEXT NOT NULL,
  url        TEXT NOT NULL,
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  spots_left INTEGER,                      -- optional: NULL = not shown; 0 = group is full (not offered anymore)
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- in case join_links was already created by an earlier run of this file
ALTER TABLE join_links ADD COLUMN IF NOT EXISTS spots_left INTEGER;
CREATE INDEX IF NOT EXISTS idx_join_links_lang ON join_links (language, is_active, sort_order);

CREATE TABLE IF NOT EXISTS join_visits (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id      UUID REFERENCES join_links(id) ON DELETE SET NULL,
  visitor_name TEXT NOT NULL,
  gender       TEXT,
  language     TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- in case the table was already created by an earlier run of this file
ALTER TABLE join_visits ADD COLUMN IF NOT EXISTS gender TEXT;
CREATE INDEX IF NOT EXISTS idx_join_visits_link ON join_visits (link_id);

-- Public-page options the head leader switches on/off (one single row, id = 1).
CREATE TABLE IF NOT EXISTS join_settings (
  id            INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  show_workers  BOOLEAN NOT NULL DEFAULT FALSE,
  workers_count INTEGER,
  show_paid     BOOLEAN NOT NULL DEFAULT FALSE,
  paid_text     TEXT,
  show_free     BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- all numbers are typed by the head leader (from the WhatsApp groups); each can be shown or hidden
ALTER TABLE join_settings ADD COLUMN IF NOT EXISTS show_languages BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE join_settings ADD COLUMN IF NOT EXISTS languages_count INTEGER;
ALTER TABLE join_settings ADD COLUMN IF NOT EXISTS show_spots BOOLEAN NOT NULL DEFAULT TRUE;
INSERT INTO join_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
