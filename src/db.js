import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

// One SQLite file holds every session and event. The server is the only writer.
export function openDb(dir = process.env.STAGEBANK_DATA || '.stagebank') {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'stagebank.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      client TEXT,
      started_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      session_id TEXT,
      ts TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      input TEXT,
      output TEXT,
      ok INTEGER NOT NULL
    );
  `);

  const insertSession = db.prepare('INSERT OR IGNORE INTO sessions (id, client, started_at) VALUES (?, ?, ?)');
  const insertEvent = db.prepare(
    'INSERT INTO events (session_id, ts, kind, name, input, output, ok) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *'
  );
  const listEvents = db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?');
  const listSessions = db.prepare(`
    SELECT s.id, s.client, s.started_at, count(e.id) AS events
    FROM sessions s LEFT JOIN events e ON e.session_id = s.id
    GROUP BY s.id ORDER BY s.started_at DESC LIMIT 100
  `);

  return {
    startSession: (id, client) => insertSession.run(id, client ?? null, new Date().toISOString()),
    record: ({ sessionId = null, kind, name, input = null, output = null, ok = true }) =>
      insertEvent.get(sessionId, new Date().toISOString(), kind, name, JSON.stringify(input), JSON.stringify(output), ok ? 1 : 0),
    events: (limit = 200) => listEvents.all(limit),
    sessions: () => listSessions.all(),
    close: () => db.close(),
  };
}
