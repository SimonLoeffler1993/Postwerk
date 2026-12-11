-- AlterTable
ALTER TABLE "users" ADD COLUMN "pim_settings" TEXT NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "dav_accounts" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "server_url" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "allow_self_signed" BOOLEAN NOT NULL DEFAULT false,
    "calendar_home" TEXT,
    "addressbook_home" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "dav_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

-- CreateIndex
CREATE INDEX "dav_accounts_user_id_idx" ON "dav_accounts"("user_id");
