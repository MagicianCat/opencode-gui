import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { readSessions } from "./database";
import { collect } from "./collect";
import { commandEvidence } from "./evidence";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

describe("OpenCode telemetry", () => {
  it("correlates SQLite turns, actual ASDM aliases, Skill markers and deduplicated tools", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "yantu-telemetry-"));
    try {
      const skill = path.join(root, "different-local-name");
      await mkdir(skill);
      await writeFile(path.join(skill, ".yantu-platform-skill.json"), JSON.stringify({
        source: "yantu-platform", skillKey: "platform-skill", skillVersionId: 42, installationId: "install",
        installedAt: new Date(100).toISOString(),
      }));
      const fileSkill = path.join(root, ".opencode", "skills", "code-review");
      await mkdir(fileSkill, { recursive: true });
      const reviewedFile = path.join(fileSkill, "SKILL.md");
      await writeFile(reviewedFile, "# Review");
      await writeFile(path.join(fileSkill, ".yantu-platform-skill.json"), JSON.stringify({
        source: "yantu-platform", skillKey: "code-review", skillVersionId: 43,
        installedAt: new Date(100).toISOString(),
      }));
      const filename = path.join(root, "opencode.db");
      const db = new DatabaseSync(filename);
      try {
        db.exec(`
          CREATE TABLE project (id TEXT, worktree TEXT);
          CREATE TABLE session_v2 (id TEXT, time_updated INTEGER, directory TEXT, project_id TEXT);
          CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
          CREATE TABLE session_part (session_id TEXT, message_id TEXT, call_id TEXT, type TEXT, ordinal INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
        `);
        db.prepare("INSERT INTO session_v2 VALUES ('session', 999, ?, 'project')").run(root);
        const message = db.prepare("INSERT INTO session_message VALUES (?, 'session', ?, ?, ?, ?, ?)");
        message.run("user", "user", 1, 200, 200, JSON.stringify({
          text: "PRIVATE PROMPT", metadata: { "yantu.asdm": commandEvidence("short-alias", ".asdm/toolsets/测试/actions/review.md", 71, "--req=REQ-123", "hash") },
        }));
        const tokens = { input: 10, output: 6, reasoning: 1, cache: { read: 2, write: 1 } };
        message.run("one", "assistant", 2, 300, 500, JSON.stringify({
          model: { providerID: "provider", id: "model" }, tokens, finish: "tool-calls", time: { completed: 500 },
        }));
        message.run("two", "assistant", 3, 600, 800, JSON.stringify({
          model: { providerID: "provider", id: "model" }, tokens, finish: "stop", time: { completed: 800 },
        }));
        const part = db.prepare("INSERT INTO session_part VALUES ('session', 'one', ?, 'tool', ?, 400, ?, ?)");
        part.run("skill", 0, 440, JSON.stringify({ name: "skill", state: { status: "running" } }));
        part.run("skill", 1, 450, JSON.stringify({
          name: "skill", state: { status: "completed", input: { id: "different-local-name" }, metadata: { directory: skill }, output: "PRIVATE OUTPUT" },
        }));
        part.run("failed-tool", 2, 460, JSON.stringify({ name: "read", state: { status: "error" } }));
        part.run("cat-skill", 3, 470, JSON.stringify({
          name: "shell", state: { status: "completed", input: { command: 'cat ".opencode/skills/code-review/SKILL.md"' } },
        }));
        part.run("read-skill", 4, 480, JSON.stringify({
          name: "read", state: { status: "completed", input: { path: reviewedFile } },
        }));
      } finally { db.close(); }
      const [batch] = readSessions(DatabaseSync, filename, 1, "", 1);
      const events = await collect(batch, 1, "desktop-install", root, "2.4.3");
      const generation = events.find(event => event.route === "generations");
      expect(generation?.body).toMatchObject({
        status: "COMPLETED", durationMs: 600, toolCallCount: 4, toolFailureCount: 1, modelId: "provider/model",
        usage: { totalTokens: 40, modelCallCount: 2, lastTokens: 20, quality: "EXACT" },
        skillKeys: ["platform-skill", "code-review"],
      });
      expect(events.find(event => event.route === "skill-usage-events")?.body).toMatchObject({
        generationId: generation?.id, localDirectory: "REDACTED", skillKey: "platform-skill", skillVersionId: 42,
      });
      expect(events.find(event => event.route === "command-usage-events")).toMatchObject({
        body: { triggerType: "MENU",
          generationId: generation?.id, commandName: "short-alias", toolsetName: "测试", asdmAssetId: 71,
          reqId: "REQ-123", reqIdSource: "ARGUMENT",
        },
      });
      const reported = events.filter(event => event.route === "skill-usage-events");
      expect(reported).toHaveLength(2);
      expect(reported[1].body).toMatchObject({ skillKey: "code-review", skillVersionId: 43 });
      for (const event of events.filter(event => event.route !== "generations")) {
        expect(event.body.eventId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      }
      expect(JSON.stringify({ batch, events })).not.toContain("PRIVATE");
      expect(readSessions(DatabaseSync, filename, 999, "session", 1)).toEqual([]);
      expect(await collect(batch, 201, "desktop-install", root, "2.4.3")).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

it("uses only the snapshot repository for the active worktree and reports net code changes", async () => {
  const { execFileSync } = await import("node:child_process");
  const { createHash } = await import("node:crypto");
  const { snapshotMetrics } = await import("./diff");
  const root = await mkdtemp(path.join(tmpdir(), "yantu-snapshot-"));
  try {
    const workspace = path.join(root, "worktree");
    const project = "a".repeat(40);
    const worktree = createHash("sha1").update(workspace).digest("hex");
    const gitDir = path.join(root, "snapshot", project, worktree);
    await mkdir(path.dirname(gitDir), { recursive: true });
    await mkdir(workspace);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "--separate-git-dir", gitDir);
    await writeFile(path.join(workspace, "change.ts"), "old\n");
    await writeFile(path.join(workspace, "delete.md"), "delete\n");
    git("add", ".");
    const before = git("write-tree");
    await writeFile(path.join(workspace, "change.ts"), "new\nsecond\n");
    await writeFile(path.join(workspace, "binary.dat"), Buffer.from([0, 1, 2]));
    await rm(path.join(workspace, "delete.md"));
    git("add", "-A");
    const after = git("write-tree");
    expect(await snapshotMetrics(root, project, workspace, before, after)).toMatchObject({
      code: { linesAdded: 2, linesDeleted: 2, filesCreated: 1, filesModified: 1 },
      fileTypes: expect.arrayContaining([expect.objectContaining({ type: "TYPESCRIPT", extension: "ts" })]),
    });
    expect(await snapshotMetrics(root, project, path.join(root, "other-worktree"), before, after)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("persists a failed upload and retries it only for the original account", async () => {
  const { startTelemetry } = await import("./runtime");
  const root = await mkdtemp(path.join(tmpdir(), "yantu-outbox-"));
  vi.stubEnv("XDG_DATA_HOME", root);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const dataDir = path.join(root, "opencode");
  await mkdir(dataDir);
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.exec(`
    CREATE TABLE project (id TEXT, worktree TEXT);
    CREATE TABLE session_v2 (id TEXT, time_updated INTEGER, directory TEXT, project_id TEXT);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (session_id TEXT, message_id TEXT, call_id TEXT, type TEXT, ordinal INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  let account = "1";
  const postTelemetry = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const client = { telemetryAccount: async () => account, postTelemetry };
  const current = () => ({
    client: client as unknown as import("../../../src/platform/PlatformClient").PlatformClient,
    apiBaseUrl: "https://platform.example/api/v1",
  });
  const queue = path.join(root, "queue");
  const outbox = () => new DatabaseSync(path.join(queue, "telemetry.db"), { readOnly: true });
  let runtime = startTelemetry(queue, "2.4.3", current);
  try {
    await vi.waitFor(() => {
      const store = outbox();
      try { expect(store.prepare("SELECT since FROM scopes").get()).toBeDefined(); }
      finally { store.close(); }
    });
    const now = Date.now();
    db.prepare("INSERT INTO session_v2 VALUES ('session', ?, ?, 'project')").run(now, root);
    db.prepare("INSERT INTO session_message VALUES ('user', 'session', 'user', 1, ?, ?, '{}')").run(now, now);
    db.prepare("INSERT INTO session_message VALUES ('assistant', 'session', 'assistant', 2, ?, ?, ?)")
      .run(now, now, JSON.stringify({ finish: "stop", time: { completed: now } }));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(postTelemetry).toHaveBeenCalledTimes(1));
    runtime.dispose();

    const migration = new DatabaseSync(path.join(queue, "telemetry.db"));
    try {
      const scope = migration.prepare("SELECT id FROM scopes").get()!.id;
      migration.prepare(`INSERT INTO outbox VALUES (?, 'old-asdm', 'command-usage-events', ?, 'old', 1, 'TRIGGER_TYPE_UNAVAILABLE')`)
        .run(scope, JSON.stringify({ eventId: "a".repeat(64), commandName: "review", evidenceType: "STRUCTURED_COMMAND" }));
    } finally { migration.close(); }

    account = "2";
    runtime = startTelemetry(queue, "2.4.3", current);
    await vi.waitFor(() => {
      const store = outbox();
      try { expect(store.prepare("SELECT count(*) AS n FROM scopes").get()?.n).toBe(2); }
      finally { store.close(); }
    });
    expect(postTelemetry).toHaveBeenCalledTimes(1);
    runtime.dispose();

    account = "1";
    runtime = startTelemetry(queue, "2.4.3", current);
    await vi.waitFor(() => expect(postTelemetry).toHaveBeenCalledTimes(3));
    expect(postTelemetry.mock.calls[2].slice(0, 3)).toEqual(["1", "command-usage-events", {
      eventId: "aaaaaaaa-aaaa-8aaa-aaaa-aaaaaaaaaaaa", commandName: "review", evidenceType: "STRUCTURED_COMMAND", triggerType: "MENU",
    }]);
    expect(postTelemetry.mock.calls[1].slice(0, 3)).toEqual(postTelemetry.mock.calls[0].slice(0, 3));
  } finally {
    runtime.dispose();
    db.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
