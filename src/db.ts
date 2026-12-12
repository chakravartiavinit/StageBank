import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Each entry upgrades the schema by one version (PRAGMA user_version). Append only; never edit a shipped entry.
const MIGRATIONS = [
  // 1: phase 0 schema. IF NOT EXISTS so phase 0 databases (user_version 0) upgrade in place.
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, client TEXT, started_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY, session_id TEXT, ts TEXT NOT NULL, kind TEXT NOT NULL,
     name TEXT NOT NULL, input TEXT, output TEXT, ok INTEGER NOT NULL);`,
  // 2: runs and the entities (generated data) each event produced.
  `ALTER TABLE sessions ADD COLUMN name TEXT;
   ALTER TABLE events ADD COLUMN run_id INTEGER;
   CREATE TABLE runs (
     id INTEGER PRIMARY KEY, session_id TEXT, flow TEXT NOT NULL, scenario TEXT,
     status TEXT NOT NULL DEFAULT 'running', summary TEXT, started_at TEXT NOT NULL, finished_at TEXT);
   CREATE TABLE entities (
     id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL, session_id TEXT, run_id INTEGER,
     kind TEXT NOT NULL, label TEXT NOT NULL, data TEXT NOT NULL, ts TEXT NOT NULL);
   CREATE INDEX events_session ON events (session_id, id);
   CREATE INDEX events_run ON events (run_id, id);
   CREATE INDEX entities_session ON entities (session_id, id);`,
];

export interface EventInput {
  sessionId?: string | null;
  runId?: number | null;
  kind: string; // session | tool | api | http | webhook | chain | check
  name: string;
  input?: unknown;
  output?: unknown;
  ok?: boolean;
}

export interface EventRow {
  id: number;
  session_id: string | null;
  run_id: number | null;
  ts: string;
  kind: string;
  name: string;
  input: string | null;
  output: string | null;
  ok: number;
}

export interface RunRow {
  id: number;
  session_id: string | null;
  flow: string;
  scenario: string | null;
  status: string;
  summary: string | null;
  started_at: string;
  finished_at: string | null;
}

const now = () => new Date().toISOString();

// One SQLite file holds every session, run, event and entity. The server is the only writer.
export function openDb(dir: string) {
  // The folder holds recorded requests and testnet wallet keys. When Stagebank creates it, make it owner-only and
  // keep it out of git. An existing folder (STAGEBANK_DATA=. for example) is left as the user set it up.
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, '.gitignore'), '*\n');
  }
  const db = new DatabaseSync(join(dir, 'stagebank.db'));
  db.exec('PRAGMA journal_mode = WAL');
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(`${MIGRATIONS[v]} PRAGMA user_version = ${v + 1};`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const q = {
    insertSession: db.prepare('INSERT OR IGNORE INTO sessions (id, client, started_at) VALUES (?, ?, ?)'),
    nameSession: db.prepare('UPDATE sessions SET name = ? WHERE id = ?'),
    insertEvent: db.prepare(
      'INSERT INTO events (session_id, run_id, ts, kind, name, input, output, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *'
    ),
    insertEntity: db.prepare(
      'INSERT INTO entities (event_id, session_id, run_id, kind, label, data, ts) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *'
    ),
    events: db.prepare(
      'SELECT * FROM events WHERE (?1 IS NULL OR session_id = ?1) AND (?2 IS NULL OR run_id = ?2) ORDER BY id DESC LIMIT ?3'
    ),
    entities: db.prepare('SELECT * FROM entities WHERE session_id = ? ORDER BY id'),
    sessions: db.prepare(`
      SELECT s.id, s.client, s.name, s.started_at,
        (SELECT count(*) FROM events e WHERE e.session_id = s.id) AS events,
        (SELECT count(*) FROM runs r WHERE r.session_id = s.id AND r.status = 'passed') AS passed,
        (SELECT count(*) FROM runs r WHERE r.session_id = s.id AND r.status = 'failed') AS failed
      FROM sessions s ORDER BY s.started_at DESC LIMIT 100`),
    recentEntities: db.prepare('SELECT * FROM entities ORDER BY id DESC LIMIT ?'),
    recentRuns: db.prepare(`
      SELECT r.*, s.name AS session_name, s.client AS session_client
      FROM runs r LEFT JOIN sessions s ON s.id = r.session_id ORDER BY r.id DESC LIMIT ?`),
    session: db.prepare('SELECT * FROM sessions WHERE id = ?'),
    insertRun: db.prepare('INSERT INTO runs (session_id, flow, scenario, started_at) VALUES (?, ?, ?, ?) RETURNING *'),
    finishRun: db.prepare('UPDATE runs SET status = ?, summary = ?, finished_at = ? WHERE id = ? RETURNING *'),
    run: db.prepare('SELECT * FROM runs WHERE id = ?'),
    runs: db.prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY id'),
    openRun: db.prepare("SELECT * FROM runs WHERE session_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1"),
  };

  return {
    startSession: (id: string, client?: string) => q.insertSession.run(id, client ?? null, now()),
    nameSession: (id: string, name: string) => q.nameSession.run(name, id),
    record: ({ sessionId = null, runId = null, kind, name, input = null, output = null, ok = true }: EventInput) =>
      q.insertEvent.get(sessionId, runId, now(), kind, name, JSON.stringify(input), JSON.stringify(output), ok ? 1 : 0) as unknown as EventRow,
    addEntity: (event: EventRow, kind: string, label: string, data: unknown) =>
      q.insertEntity.get(event.id, event.session_id, event.run_id, kind, label, JSON.stringify(data), now()),
    events: ({ sessionId = null, runId = null, limit = 200 }: { sessionId?: string | null; runId?: number | null; limit?: number } = {}) =>
      q.events.all(sessionId, runId, limit) as unknown as EventRow[],
    entities: (sessionId: string) => q.entities.all(sessionId),
    recentEntities: (limit = 500) => q.recentEntities.all(limit),
    sessions: () => q.sessions.all(),
    session: (id: string) => q.session.get(id),
    startRun: (sessionId: string | null, flow: string, scenario?: string) =>
      q.insertRun.get(sessionId, flow, scenario ?? null, now()) as unknown as RunRow,
    finishRun: (id: number, status: string, summary?: string) =>
      q.finishRun.get(status, summary ?? null, now(), id) as unknown as RunRow | undefined,
    run: (id: number) => q.run.get(id) as unknown as RunRow | undefined,
    runs: (sessionId: string) => q.runs.all(sessionId) as unknown as RunRow[],
    recentRuns: (limit = 200) => q.recentRuns.all(limit) as unknown as (RunRow & { session_name: string | null; session_client: string | null })[],
    openRun: (sessionId: string | null | undefined) =>
      sessionId ? (q.openRun.get(sessionId) as unknown as RunRow | undefined) : undefined,
    close: () => db.close(),
  };
}

export type Db = ReturnType<typeof openDb>;
