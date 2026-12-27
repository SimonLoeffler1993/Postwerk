-- Server-IDs sind bei manchen ActiveSync-Servern nur je Ordner eindeutig: Der Ordner gehört in den
-- Schlüssel. Bisher haben sich gleichnamige Mails verschiedener Ordner überschrieben. Was fehlt, ist
-- dem Cache nicht anzusehen – daher leer neu anlegen und alle Ordner neu synchronisieren.

-- DropTable
DROP TABLE "eas_items";

-- CreateTable
CREATE TABLE "eas_items" (
    "account_id" TEXT NOT NULL,
    "folder_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "subject" TEXT NOT NULL DEFAULT '',
    "from_json" TEXT NOT NULL DEFAULT '[]',
    "to_json" TEXT NOT NULL DEFAULT '[]',
    "preview" TEXT NOT NULL DEFAULT '',
    "seen" BOOLEAN NOT NULL DEFAULT false,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "answered" BOOLEAN NOT NULL DEFAULT false,
    "has_attachments" BOOLEAN NOT NULL DEFAULT false,
    "size" INTEGER NOT NULL DEFAULT 0,
    "mdn_sent" BOOLEAN NOT NULL DEFAULT false,

    PRIMARY KEY ("account_id", "folder_id", "server_id"),
    CONSTRAINT "eas_items_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

-- CreateIndex
CREATE INDEX "idx_eas_items_folder" ON "eas_items"("account_id", "folder_id", "date" DESC);

-- Ordner neu synchronisieren
UPDATE "eas_folders" SET "sync_key" = '0', "complete" = false;
