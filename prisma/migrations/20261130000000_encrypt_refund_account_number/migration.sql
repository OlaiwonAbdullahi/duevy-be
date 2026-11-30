-- Rename the plaintext column so the app reads/writes the encrypted one.
-- Existing rows still hold plaintext; a backfill script (run separately)
-- encrypts them in place.
ALTER TABLE "refunds" RENAME COLUMN "accountNumber" TO "accountNumberEnc";
