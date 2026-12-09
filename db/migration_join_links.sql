-- ==========================================================================
-- Join page (صفحة الانضمام لجروبات الواتساب) — main site.
--
-- Run ONCE in the Supabase SQL Editor BEFORE deploying the new backend. Safe to re-run.
-- Additive only: two NEW tables, nothing existing is touched.
--
--   join_links   the WhatsApp groups the head leader manages (language / group name / link / on-off / order)
--   join_visits  one row each time a visitor picks a language on the public page (first name + gender + which group they got)
-- ==========================================================================
CREATE TABLE IF NOT EXISTS join_links (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  language   TEXT NOT NULL,
  group_name TEXT NOT NULL,
  url        TEXT NOT NULL,
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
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
