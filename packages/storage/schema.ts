import type { Database } from "bun:sqlite";

const migrations = [
  `
  CREATE TABLE agents (id TEXT PRIMARY KEY NOT NULL, name TEXT);
  CREATE TABLE connections (
    id TEXT PRIMARY KEY NOT NULL, agentId TEXT NOT NULL REFERENCES agents,
    closed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE identities (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, colour TEXT NOT NULL,
    profileDir TEXT UNIQUE NOT NULL, allowedSites TEXT NOT NULL, allowedAgents TEXT NOT NULL,
    lastUsed INTEGER
  );
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL, agentId TEXT NOT NULL REFERENCES agents, state TEXT NOT NULL
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL, taskId TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    identityId TEXT REFERENCES identities ON DELETE CASCADE, held INTEGER NOT NULL,
    CHECK (NOT held OR identityId IS NOT NULL)
  );
  CREATE UNIQUE INDEX active_profile ON sessions(identityId) WHERE held;
  CREATE TABLE tabs (
    id TEXT PRIMARY KEY NOT NULL, sessionId TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,
    controller TEXT REFERENCES agents, observers TEXT NOT NULL, generation INTEGER NOT NULL
  );
  CREATE TABLE grants (
    id TEXT PRIMARY KEY NOT NULL, agentId TEXT NOT NULL REFERENCES agents, operation TEXT NOT NULL,
    resources TEXT NOT NULL, expiresAt INTEGER NOT NULL, reusable INTEGER NOT NULL
  );
  CREATE INDEX grant_lookup ON grants(agentId, operation, expiresAt);
  CREATE TRIGGER remove_identity_grants AFTER DELETE ON identities BEGIN
    DELETE FROM grants WHERE operation='identity'
      AND OLD.id IN (SELECT value FROM json_each(grants.resources))
      AND NOT EXISTS (SELECT 1 FROM json_each(grants.resources) WHERE value != OLD.id);
    UPDATE grants SET resources = (
      SELECT json_group_array(value) FROM json_each(grants.resources) WHERE value != OLD.id
    ) WHERE operation='identity' AND OLD.id IN (SELECT value FROM json_each(grants.resources));
  END;
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY NOT NULL, taskId TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    review TEXT NOT NULL, expiresAt INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE TABLE actions (
    id TEXT PRIMARY KEY NOT NULL, taskId TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    request TEXT NOT NULL, consequential INTEGER NOT NULL, dispatchedAt INTEGER, outcome TEXT
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    at INTEGER NOT NULL, event TEXT NOT NULL
  );
  CREATE INDEX task_events ON events(taskId, at);
  CREATE INDEX event_time ON events(at);
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY NOT NULL, taskId TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    at INTEGER NOT NULL, path TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  `,
  "ALTER TABLE identities ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN humanSignIn INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN objective TEXT; ALTER TABLE tasks ADD COLUMN result TEXT",
  `ALTER TABLE actions ADD COLUMN verification TEXT;
   CREATE INDEX verification_pending ON actions(taskId) WHERE verification IS NOT NULL`,
];

export function migrate(db: Database) {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
  if (version === undefined) throw new Error("Missing SQLite schema version");
  if (version > migrations.length)
    throw new Error(
      `Database version ${version} is newer than supported version ${migrations.length}`,
    );
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA journal_mode = WAL");
  if (version === migrations.length) return;
  db.transaction(() => {
    for (const sql of migrations.slice(version)) db.run(sql);
    db.run(`PRAGMA user_version = ${migrations.length}`);
  }).immediate();
}
