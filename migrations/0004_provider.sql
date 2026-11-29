-- provider: which backend serves this account.
--   microsoft = Microsoft Graph (Outlook / Hotmail / Live), the original behaviour
--   google    = Gmail API (read-only in the current implementation)
-- ALTER TABLE is not idempotent, so the runtime bootstrap runs it tolerantly
-- (see SCHEMA_UPGRADES in src/schema.ts and ensureSchema in src/migrate.ts).
ALTER TABLE accounts ADD COLUMN provider TEXT NOT NULL DEFAULT 'microsoft';
