-- Run once in Supabase SQL Editor BEFORE deploying. Safe to re-run. Deletes nothing.
ALTER TABLE conv_people ADD COLUMN IF NOT EXISTS inactive_at TIMESTAMPTZ;
