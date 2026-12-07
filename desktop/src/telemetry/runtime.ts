import { eventUuid } from "./skillAccess";
import { randomUUID, createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HttpError, type PlatformClient } from "../../../src/platform/PlatformClient";
import { collect, type Event, type Route } from "./collect";
import { readSessions } from "./database";

const interval = 10_000;
const lookback = 60_000;

export function startTelemetry(directory: string, clientVersion: string,
  current: () => { client: PlatformClient; apiBaseUrl: string }) {
  const dataDir = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode");
  const filename = path.join(dataDir, "opencode.db");
  let active: AbortController | undefined;
  let busy = false;
  let disposed = false;
  let resetAt: number | undefined;
  let pauses = 0;
  let SQLite: typeof DatabaseSync | undefined;
  const outbox = path.join(directory, "telemetry.db");
  let failures = 0;
  let retryAt = 0;
  let lastErrorAt = 0;

  async function tick() {
    if (busy || pauses || disposed || Date.now() < retryAt || !existsSync(filename)) return;
    busy = true;
    const controller = new AbortController();
    active = controller;
    let store: DatabaseSync | undefined;
    try {
      const { client, apiBaseUrl } = current();
      const account = await client.telemetryAccount();
      if (controller.signal.aborted) return;
      const scope = hash(JSON.stringify([apiBaseUrl, account]));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      SQLite ??= (process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined)?.DatabaseSync;
      if (!SQLite) throw new Error("OpenCode Electron runtime does not expose node:sqlite");
      if (controller.signal.aborted) return;
      store = new SQLite(outbox);
      store.exec(`
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS scopes (id TEXT PRIMARY KEY, since INTEGER NOT NULL, time INTEGER NOT NULL, cursor TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS outbox (
          scope TEXT NOT NULL, id TEXT NOT NULL, route TEXT NOT NULL, payload TEXT NOT NULL,
          digest TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
          PRIMARY KEY(scope,id)
        );
        CREATE INDEX IF NOT EXISTS pending_events ON outbox(scope,state);
      `);
      const setting = (key: string) => store!.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value;
      const set = (key: string, value: string) => store!.prepare("INSERT OR REPLACE INTO settings VALUES (?, ?)").run(key, value);
      let installation = setting("installation");
      if (typeof installation !== "string") {
        installation = randomUUID();
        set("installation", installation);
      }
      if (setting("active") !== scope || resetAt !== undefined) {
        const since = resetAt ?? Date.now();
        transaction(store, () => {
          store!.prepare("INSERT OR REPLACE INTO scopes VALUES (?, ?, ?, '')").run(scope, since, since);
          set("active", scope);
        });
        resetAt = undefined;
      }
      if (!setting(`skill-access-v1:${scope}`)) {
        transaction(store, () => {
          store!.prepare("UPDATE scopes SET time = since, cursor = '' WHERE id = ?").run(scope);
          set(`skill-access-v1:${scope}`, "1");
        });
      }
      const progress = store.prepare("SELECT since, time, cursor FROM scopes WHERE id = ?").get(scope)!;
      const since = Number(progress.since);
      let time = Number(progress.time);
      let cursor = String(progress.cursor);
      const batches = readSessions(SQLite, filename, time, cursor, since);
      for (const batch of batches) {
        const events = await collect(batch, since, installation, dataDir, clientVersion);
        if (controller.signal.aborted) return;
        transaction(store, () => {
          for (const event of events) enqueue(store!, scope, event);
          store!.prepare("UPDATE scopes SET time = ?, cursor = ? WHERE id = ?")
            .run(batch.session.time_updated, batch.session.id, scope);
        });
        time = batch.session.time_updated;
        cursor = batch.session.id;
      }
      // Periodically rescan recent activity, including messages committed after their session timestamp changed.
      const sweepAt = Number(setting("sweepAt") ?? 0);
      if (batches.length < 8 && Date.now() - sweepAt >= lookback) {
        const rewind = Math.max(since, time - lookback);
        store.prepare("UPDATE scopes SET time = ?, cursor = '' WHERE id = ?").run(rewind, scope);
        set("sweepAt", String(Date.now()));
      }
      // Requeue previously rejected event IDs with their deterministic UUID representation.
      const legacyEvents = store.prepare(`
        SELECT id, route, payload, state FROM outbox
        WHERE scope = ? AND route IN ('command-usage-events', 'skill-usage-events')
          AND state IN ('TRIGGER_TYPE_UNAVAILABLE', 'HTTP_400', 'pending')
          AND length(json_extract(payload, '$.eventId')) = 64
        ORDER BY rowid LIMIT 20
      `).all(scope);
      if (legacyEvents.length) {
        transaction(store, () => {
          for (const row of legacyEvents) {
            const body = JSON.parse(String(row.payload));
            if (row.route === "command-usage-events") body.triggerType = "MENU";
            body.eventId = eventUuid(body.eventId);
            enqueue(store!, scope, { id: String(row.id), route: row.route as Route, body });
          }
        });
      }
      const pending = store.prepare(`
        SELECT id, route, payload, revision FROM outbox WHERE scope = ? AND state = 'pending'
        ORDER BY CASE route WHEN 'generations' THEN 0 ELSE 1 END, rowid LIMIT 20
      `).all(scope);
      for (const row of pending) {
        if (controller.signal.aborted) return;
        try {
          const body = JSON.parse(String(row.payload));
          if (row.route === "generations") body.revision = row.revision;
          await client.postTelemetry(account, row.route as Route, body,
            AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
          if (controller.signal.aborted) return;
          store.prepare("UPDATE outbox SET state = 'sent', payload = '{}' WHERE scope = ? AND id = ?")
            .run(scope, row.id);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (!(error instanceof HttpError) || error.status >= 500 || [401, 403, 408, 425, 429].includes(error.status)) throw error;
          store.prepare("UPDATE outbox SET state = ? WHERE scope = ? AND id = ?").run(`HTTP_${error.status}`, scope, row.id);
        }
      }
      failures = 0;
      retryAt = 0;
    } catch (error) {
      if (!controller.signal.aborted) {
        retryAt = Date.now() + Math.min(300_000, interval * 2 ** Math.min(failures++, 5));
        if (!(error instanceof HttpError && [401, 403].includes(error.status)) && Date.now() - lastErrorAt > 60_000) {
          lastErrorAt = Date.now();
          console.warn("[研枢·研发助手] 遥测暂缓", error instanceof HttpError ? `HTTP_${error.status}` : error instanceof Error ? error.name : "UNKNOWN");
        }
      }
    } finally {
      store?.close();
      active = undefined;
      busy = false;
    }
  }

  const timer = setInterval(() => void tick(), interval);
  timer.unref?.();
  void tick();
  return {
    pauseForAccountChange() {
      pauses++;
      active?.abort();
      if (SQLite && existsSync(outbox)) {
        let db: DatabaseSync | undefined;
        try {
          db = new SQLite(outbox);
          db.exec("DELETE FROM settings WHERE key = 'active'");
        } catch { /* account changes can proceed when the telemetry store is unavailable */ }
        finally { db?.close(); }
      }
      return () => {
        resetAt = Date.now();
        failures = 0;
        retryAt = 0;
        pauses--;
      };
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      active?.abort();
    },
  };
}

function hash(value: string) { return createHash("sha256").update(value).digest("hex"); }

function transaction(db: DatabaseSync, run: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try { run(); db.exec("COMMIT"); }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

function enqueue(db: DatabaseSync, scope: string, event: Event) {
  const payload = JSON.stringify(event.body);
  const digest = hash(payload);
  db.prepare(`
    INSERT INTO outbox VALUES (?, ?, ?, ?, ?, 1, 'pending')
    ON CONFLICT(scope,id) DO UPDATE SET payload = excluded.payload, digest = excluded.digest,
      revision = outbox.revision + 1, state = excluded.state
    WHERE outbox.digest <> excluded.digest OR outbox.state = 'TRIGGER_TYPE_UNAVAILABLE'
  `).run(scope, event.id, event.route, payload, digest);
}
