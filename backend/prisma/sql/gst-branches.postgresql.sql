-- GST branches: one client may now hold several GST registrations, and each
-- branch keeps its own GST checklist. Two old one-per-client unique rules go.
--
-- safe-push.ts refuses every DROP INDEX on purpose, so this reviewed file runs
-- first in the migrate step (backend/Dockerfile, toolchain CMD) and in
-- `npm run prisma:push:safe`. Dropping an index removes no rows. safe-push
-- then creates the replacement indexes from the schema:
--   GstProfile_clientId_idx                                  (non-unique)
--   ClientChecklistItem_clientId_kind_branchKey_serviceId_key (unique)
-- Idempotent: IF EXISTS makes a fresh or already-migrated database a no-op.
DROP INDEX IF EXISTS "GstProfile_clientId_key";
DROP INDEX IF EXISTS "ClientChecklistItem_clientId_kind_serviceId_key";
