-- CreateTable
CREATE TABLE "auto_replies" (
    "account_id" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "starts_at" DATETIME,
    "ends_at" DATETIME,
    "subject" TEXT NOT NULL DEFAULT '',
    "html" TEXT NOT NULL DEFAULT '',
    "activated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "auto_replies_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

-- CreateTable
CREATE TABLE "auto_reply_log" (
    "account_id" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "replied_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("account_id", "address"),
    CONSTRAINT "auto_reply_log_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "auto_replies" ("account_id") ON DELETE CASCADE ON UPDATE NO ACTION
);
