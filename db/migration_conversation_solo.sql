-- Conversation task without partners. Run once in Supabase SQL Editor, AFTER migration_conversation.sql,
-- and BEFORE deploying the new code. Safe to re-run. Deletes nothing.
ALTER TABLE conv_people ADD COLUMN IF NOT EXISTS ext_id TEXT;  -- the "ID" field the person fills in
ALTER TABLE conv_people ADD COLUMN IF NOT EXISTS code TEXT;    -- the person's own code

-- people who already have a code keep exactly the same one (e.g. K7MP-1)
UPDATE conv_people p SET code = p.pair_code || '-' ||
  (CASE WHEN EXISTS (SELECT 1 FROM conv_people x WHERE x.team_id=p.team_id AND x.pair_no=p.pair_no AND x.id<p.id) THEN '2' ELSE '1' END)
WHERE p.code IS NULL AND p.pair_code IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS conv_people_code_key ON conv_people (code);

-- anyone left without a code gets a new short one
DO $$
DECLARE pr record; c text;
BEGIN
  FOR pr IN SELECT id FROM conv_people WHERE code IS NULL ORDER BY id LOOP
    LOOP
      c := substr('ABCDEFGHJKMNPQRSTUVWXYZ', 1 + floor(random()*23)::int, 1) || lpad(floor(random()*1000)::int::text, 3, '0');
      EXIT WHEN NOT EXISTS (SELECT 1 FROM conv_people WHERE code=c);
    END LOOP;
    UPDATE conv_people SET code=c WHERE id=pr.id;
  END LOOP;
END $$;

-- the same ID cannot be registered twice in one team
CREATE UNIQUE INDEX IF NOT EXISTS conv_people_team_ext_id_key ON conv_people (team_id, lower(ext_id));
