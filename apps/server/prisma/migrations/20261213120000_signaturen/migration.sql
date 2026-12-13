-- CreateTable
CREATE TABLE "signatures" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "account_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "html" TEXT NOT NULL DEFAULT '',
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "signatures_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

-- Datenübernahme (von Hand): je Identität mit Signatur ein Eintrag, ID = Identitäts-ID
INSERT INTO "signatures" ("id", "account_id", "name", "html")
SELECT "id", "account_id", COALESCE(NULLIF(trim("name"), ''), "email"), "signature_html"
FROM "identities"
WHERE trim("signature_html", ' ' || char(9, 10, 13)) <> '';

-- Standard = Signatur der Standard-Identität – aber nur, wenn alle Identitäten des Postfachs eine
-- Signatur haben. Sonst bekämen Identitäten ohne Signatur plötzlich eine.
UPDATE "signatures" SET "is_default" = true
WHERE "id" = (
    SELECT i."id" FROM "identities" i WHERE i."account_id" = "signatures"."account_id"
    ORDER BY i."is_default" DESC, i."id" LIMIT 1
)
AND NOT EXISTS (
    SELECT 1 FROM "identities" i
    WHERE i."account_id" = "signatures"."account_id" AND i."id" NOT IN (SELECT "id" FROM "signatures")
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_identities" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "account_id" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "email" TEXT NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "reply_to" TEXT NOT NULL DEFAULT '[]',
    "signature_id" TEXT,
    CONSTRAINT "identities_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT "identities_signature_id_fkey" FOREIGN KEY ("signature_id") REFERENCES "signatures" ("id") ON DELETE SET NULL ON UPDATE NO ACTION
);
INSERT INTO "new_identities" ("account_id", "email", "id", "is_default", "name", "reply_to", "signature_id") SELECT "account_id", "email", "id", "is_default", "name", "reply_to",
    -- Standard-Signatur nicht fest zuordnen, damit ein späterer Wechsel des Standards greift
    (SELECT s."id" FROM "signatures" s WHERE s."id" = "identities"."id" AND NOT s."is_default")
FROM "identities";
DROP TABLE "identities";
ALTER TABLE "new_identities" RENAME TO "identities";
CREATE INDEX "idx_identities_account" ON "identities"("account_id");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "signatures_account_id_idx" ON "signatures"("account_id");

