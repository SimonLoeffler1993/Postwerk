/**
 * Frühere, handgepflegte Migrationen (bis Postwerk 0.1, gezählt über PRAGMA user_version).
 * EINGEFROREN – nicht mehr ändern oder erweitern! Sie werden nur noch ausgeführt, um ältere
 * Datenbanken auf Stand 2 zu bringen, bevor sie in die Prisma-Migrationen übernommen werden
 * (siehe migrate.ts). Neue Schemaänderungen gehören nach prisma/schema.prisma.
 */
export const legacyMigrations: string[] = [
  /* 1 */ `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    prefs TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf TEXT NOT NULL,
    agent TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    protocol TEXT NOT NULL CHECK (protocol IN ('imap','jmap')),
    config TEXT NOT NULL,
    secret TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#0F6E78',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_accounts_user ON accounts(user_id);

  CREATE TABLE identities (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL,
    signature_html TEXT NOT NULL DEFAULT '',
    is_default INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_identities_account ON identities(account_id);

  CREATE TABLE push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_push_user ON push_subscriptions(user_id);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,

  /* 2 – Gruppen, Team-Postfächer (Freigaben), ActiveSync */ `
  CREATE TABLE groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE group_members (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, user_id)
  );
  CREATE INDEX idx_group_members_user ON group_members(user_id);

  -- accounts neu aufbauen: CHECK-Constraint um 'eas' erweitern
  CREATE TABLE accounts_new (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    protocol TEXT NOT NULL CHECK (protocol IN ('imap','jmap','eas')),
    config TEXT NOT NULL,
    secret TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#0F6E78',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  INSERT INTO accounts_new (id, user_id, name, email, protocol, config, secret, color, sort_order, created_at)
    SELECT id, user_id, name, email, protocol, config, secret, color, sort_order, created_at FROM accounts;
  DROP TABLE accounts;
  ALTER TABLE accounts_new RENAME TO accounts;
  CREATE INDEX idx_accounts_user ON accounts(user_id);

  CREATE TABLE account_shares (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    permission TEXT NOT NULL CHECK (permission IN ('read','full')),
    PRIMARY KEY (account_id, group_id)
  );
  CREATE INDEX idx_account_shares_group ON account_shares(group_id);

  -- ActiveSync: Synchronisationszustand + Nachrichtencache (jederzeit neu aufbaubar)
  CREATE TABLE eas_state (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    policy_key TEXT,
    folder_sync_key TEXT NOT NULL DEFAULT '0',
    protocol_version TEXT
  );

  CREATE TABLE eas_folders (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL,
    parent_id TEXT,
    name TEXT NOT NULL,
    type INTEGER NOT NULL,
    sync_key TEXT NOT NULL DEFAULT '0',
    complete INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, server_id)
  );

  CREATE TABLE eas_items (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL,
    server_id TEXT NOT NULL,
    date TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    from_json TEXT NOT NULL DEFAULT '[]',
    to_json TEXT NOT NULL DEFAULT '[]',
    preview TEXT NOT NULL DEFAULT '',
    seen INTEGER NOT NULL DEFAULT 0,
    flagged INTEGER NOT NULL DEFAULT 0,
    answered INTEGER NOT NULL DEFAULT 0,
    has_attachments INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, server_id)
  );
  CREATE INDEX idx_eas_items_folder ON eas_items(account_id, folder_id, date DESC);
  `,
];
