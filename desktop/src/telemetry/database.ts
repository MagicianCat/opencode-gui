import type { DatabaseSync } from "node:sqlite";

export interface SessionRow {
  id: string;
  time_updated: number;
  directory: string;
  project_id: string;
  worktree: string | null;
  legacy: number;
}
export interface MessageRow {
  id: string;
  type: string;
  time_created: number;
  time_updated: number;
  data: string;
}
export interface ToolRow {
  message_id: string;
  call_id: string | null;
  time_created: number;
  data: string;
}

export function readSessions(SQLite: typeof DatabaseSync, filename: string, since: number, cursor: string, startedAt: number) {
  const db = new SQLite(filename, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name));
    const modern = ["session_v2", "session_message", "session_part"].every(table => tables.has(table));
    const legacy = ["session", "message", "part"].every(table => tables.has(table));
    const select = (table: string, old: number) => `
      SELECT s.id, s.time_updated, s.directory, s.project_id, p.worktree, ${old} AS legacy
      FROM ${table} s LEFT JOIN project p ON p.id = s.project_id
      WHERE s.time_updated >= ? AND (s.time_updated > ? OR s.id > ?)
      ${old && modern ? "AND NOT EXISTS (SELECT 1 FROM session_v2 n WHERE n.id = s.id)" : ""}`;
    const queries = [...(modern ? [select("session_v2", 0)] : []), ...(legacy ? [select("session", 1)] : [])];
    if (!queries.length) return [];
    const sessions = db.prepare(`SELECT * FROM (${queries.join(" UNION ALL ")}) ORDER BY time_updated, id LIMIT 8`)
      .all(...queries.flatMap(() => [since, since, cursor])) as unknown as SessionRow[];
    return sessions.map(session => {
      const messages = db.prepare(session.legacy ? `
        SELECT id, json_extract(data,'$.role') AS type, time_created, time_updated, data
        FROM message WHERE session_id = ? AND time_created >= ? ORDER BY time_created, id` : `
        SELECT id, type, time_created, time_updated,
          CASE WHEN type = 'user' THEN json_object('metadata',
            json_object('yantu.asdm', json_extract(data, '$.metadata."yantu.asdm"')))
          ELSE json_remove(data, '$.content', '$.text', '$.files', '$.metadata') END AS data
        FROM session_message WHERE session_id = ? AND time_created >= ? ORDER BY seq`).all(session.id, startedAt) as unknown as MessageRow[];
      const tools = db.prepare(session.legacy ? `
        SELECT message_id, json_extract(data,'$.callID') AS call_id, time_created, data
        FROM part WHERE session_id = ? AND time_created >= ? AND json_extract(data,'$.type') = 'tool' ORDER BY time_updated, id` : `
        SELECT message_id, call_id, time_created,
          json_object('name', json_extract(data,'$.name'), 'state', json_object(
            'status', json_extract(data,'$.state.status'),
            'time', json_object('start', json_extract(data,'$.state.time.start')),
            'metadata', json_object('directory', json_extract(data,'$.state.metadata.directory'),
              'exit', json_extract(data,'$.state.metadata.exit')),
            'input', json_object('path', json_extract(data,'$.state.input.path'),
              'filePath', json_extract(data,'$.state.input.filePath'),
              'workdir', json_extract(data,'$.state.input.workdir'),
              'command', CASE WHEN json_extract(data,'$.name') IN ('shell','bash')
                THEN substr(json_extract(data,'$.state.input.command'), 1, 8193) END))) AS data
        FROM session_part WHERE session_id = ? AND time_created >= ? AND type = 'tool'
        ORDER BY time_updated, ordinal`).all(session.id, startedAt) as unknown as ToolRow[];
      return { session, messages, tools };
    });
  } finally { db.close(); }
}

export type SessionBatch = ReturnType<typeof readSessions>[number];
