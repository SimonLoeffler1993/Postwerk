-- CreateTable
CREATE TABLE "nextcloud_links" (
    "user_id" TEXT NOT NULL PRIMARY KEY,
    "server_url" TEXT NOT NULL,
    "login_name" TEXT NOT NULL,
    "nc_user_id" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "settings" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "nextcloud_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
