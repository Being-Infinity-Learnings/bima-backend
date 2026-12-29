BEGIN;

-- Keep IDs and question links intact. A collision or unsupported name
-- rolls back the migration instead of merging or dropping tags.
UPDATE "QuestionTag"
SET "name" = regexp_replace(lower(trim("name")), '[[:space:]]+', '-', 'g'),
    "key" = regexp_replace(lower(trim("name")), '[[:space:]]+', '-', 'g')
WHERE "name" !~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR "key" <> "name";

ALTER TABLE "QuestionTag" ADD CONSTRAINT "QuestionTag_name_format"
CHECK ("name" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length("name") <= 60 AND "key" = "name");

COMMIT;
