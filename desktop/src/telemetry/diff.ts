import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);
const oid = /^[a-f0-9]{40}$/i;
const categories: Record<string, string> = {
  ts: "TYPESCRIPT", tsx: "REACT", jsx: "REACT", js: "JAVASCRIPT", java: "JAVA", py: "PYTHON",
  go: "GO", kt: "KOTLIN", sql: "SQL", md: "MARKDOWN", json: "JSON", yaml: "YAML",
  yml: "YAML", toml: "CONFIG", xml: "XML", vue: "VUE", sh: "SHELL", html: "HTML", css: "CSS",
};

export async function snapshotMetrics(dataDir: string, project: string, directory: string, start: string, end: string) {
  if (!oid.test(project) || !oid.test(start) || !oid.test(end) || !path.isAbsolute(directory)) return;
  const worktree = createHash("sha1").update(directory).digest("hex");
  const gitDir = path.join(dataDir, "snapshot", project, worktree);
  try {
    if (path.relative(await realpath(path.join(dataDir, "snapshot")), await realpath(gitDir)) !== path.join(project, worktree)) return;
    const run = (...args: string[]) => git("git", ["--git-dir", gitDir, ...args],
      { timeout: 2000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    const changes = await run("diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", start, end, "--");
    const { stdout } = await run("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", start, end, "--");
    const states = changes.stdout.split("\0").filter(Boolean);
    const statuses = new Map<string, string>();
    for (let i = 0; i + 1 < states.length; i += 2) statuses.set(states[i + 1], states[i]);
    const fileTypes = new Map<string, { type: string; extension: string; linesAdded: number; linesDeleted: number; filesCreated: number; filesModified: number }>();
    const code = { linesAdded: 0, linesDeleted: 0, filesCreated: 0, filesModified: 0 };
    for (const record of stdout.split("\0").filter(Boolean)) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
      if (!match) return;
      const [, added, deleted, name] = match;
      const status = statuses.get(name);
      if (!status) return;
      const extension = path.extname(name).slice(1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 24);
      const type = categories[extension] ?? "OTHER";
      const key = `${type}:${extension}`;
      const summary = fileTypes.get(key) ?? { type, extension, linesAdded: 0, linesDeleted: 0, filesCreated: 0, filesModified: 0 };
      const metric = { linesAdded: Number(added) || 0, linesDeleted: Number(deleted) || 0,
        filesCreated: Number(status === "A"), filesModified: Number(status !== "A" && status !== "D") };
      for (const field of Object.keys(metric) as Array<keyof typeof metric>) {
        summary[field] += metric[field];
        code[field] += metric[field];
      }
      fileTypes.set(key, summary);
    }
    return { code, fileTypes: [...fileTypes.values()], codeSource: "OPENCODE_SNAPSHOT" };
  } catch { /* snapshots are optional and may have been pruned */ }
}
