import { createHash } from "node:crypto";
import { promises as fs, existsSync, lstatSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { z } from "zod/v4";
import { realDirectory } from "../host/OpenCodePaths";
import { renderAsdmCommand } from "./AsdmCommandRenderer";
import { readSafeZip } from "./SafeZip";

const manifestPath = ".asdm/.yantu-opencode-command-manifest.json";
const markerPath = ".asdm/.yantu-platform-asdm.json";
const commandRoot = ".opencode/commands";
const Asset = z.object({ files: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)), commands: z.record(z.string(), z.string()) });
const Manifest = z.object({ version: z.literal(1), assets: z.record(z.string().regex(/^[1-9]\d*$/), Asset) });
type Manifest = z.infer<typeof Manifest>;
type Status = "installed" | "partial" | "conflict";

function managedPath(name: string): boolean {
  return name !== manifestPath && name !== markerPath &&
    (name.startsWith(".asdm/") || name.startsWith(commandRoot + "/")) &&
    name.split("/").every(part => part && part !== "." && part !== ".." && !/[\\:\u0000]/.test(part));
}

function readManifest(root: string): Manifest {
  try {
    if (!lstatSync(path.join(root, ".asdm")).isDirectory()) throw new Error("ASDM 目录无效");
    const file = path.join(root, manifestPath);
    if (!lstatSync(file).isFile()) throw new Error("ASDM 清单无效");
    const manifest = Manifest.parse(JSON.parse(readFileSync(file, "utf8")));
    for (const asset of Object.values(manifest.assets)) {
      if (!Object.keys(asset.files).every(managedPath) ||
          !Object.values(asset.commands).every(name => name.startsWith(commandRoot + "/") && hasOwn(asset.files, name))) {
        throw new Error("ASDM 清单路径无效");
      }
    }
    return manifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { version: 1, assets: {} };
  }
}

function hasOwn(object: object, key: string): boolean { return Object.prototype.hasOwnProperty.call(object, key); }

function hash(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

async function readTarget(root: string, relative: string): Promise<Buffer | undefined> {
  const target = path.join(root, relative);
  await realDirectory(root, path.dirname(target));
  try {
    const info = await fs.lstat(target);
    if (!info.isFile()) throw new Error(`安装目标不是普通文件：${relative}`);
    return await fs.readFile(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export class AsdmInstaller {
  async status(root: string): Promise<Record<string, Status>> {
    const manifest = readManifest(root);
    const statuses: Record<string, Status> = {};
    for (const [id, asset] of Object.entries(manifest.assets)) {
      let state: Status = "installed";
      for (const [name, expected] of Object.entries(asset.files)) {
        const bytes = await readTarget(root, name).catch(() => null);
        if (bytes === null || (bytes && hash(bytes) !== expected)) { state = "conflict"; break; }
        if (!bytes) state = "partial";
      }
      statuses[id] = state;
    }
    return statuses;
  }

  async install(
    archive: Buffer, projectRoot: string, assetId: number,
    confirm: (commands: string[], fileCount: number, skipped: readonly string[]) => Promise<boolean> = async () => true,
  ): Promise<string[] | undefined> {
    const pending = (await fs.readdir(projectRoot, { withFileTypes: true })).find(entry =>
      entry.isDirectory() && entry.name.startsWith(".yantu-asdm-stage-") &&
      existsSync(path.join(projectRoot, entry.name, "transaction.json")),
    );
    if (pending) throw new Error(`发现未清理的 ASDM 安装记录，请检查 ${path.join(projectRoot, pending.name)}`);
    const entries = readSafeZip(archive);
    const roots = new Set(entries.flatMap(entry => {
      const index = entry.name.split("/").indexOf(".asdm");
      return index < 0 ? [] : [entry.name.split("/").slice(0, index + 1).join("/") + "/"];
    }));
    if (roots.size !== 1) throw new Error("工具包必须包含唯一的 .asdm 根目录");
    const prefix = [...roots][0]!;
    const manifest = readManifest(projectRoot);
    const id = String(assetId);
    const previous = manifest.assets[id];
    const files = new Map<string, Buffer>();
    const commands: Record<string, string> = {};
    const skipped: string[] = [];
    const owners = Object.entries(manifest.assets).filter(([key]) => key !== id);
    const occupied = new Set(owners.flatMap(([, asset]) => Object.values(asset.commands).map(name => name.toLowerCase())));
    for (const entry of entries) {
      if (entry.directory || !entry.name.startsWith(prefix)) continue;
      const relative = `.asdm/${entry.name.slice(prefix.length)}`;
      if (!managedPath(relative)) throw new Error(`工具包路径无效：${relative}`);
      files.set(relative, entry.data);
    }
    for (const [relative, bytes] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
      const match = /^\.asdm\/toolsets\/([^/]+)\/actions\/([^/]+)\.md$/.exec(relative);
      if (!match) continue;
      const [, toolset, action] = match;
      if (toolset === "action-to-codebuddy" && action === "action-to-codebuddy") {
        skipped.push(`${toolset}/${action}`);
        continue;
      }
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(toolset!) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(action!)) {
        throw new Error(`ASDM 命令名无效：${relative}`);
      }
      const available = async (name: string) => !occupied.has(name.toLowerCase()) &&
        (!await readTarget(projectRoot, name) || hasOwn(previous?.files ?? {}, name));
      let name = previous?.commands[relative] ?? `${commandRoot}/${action}.md`;
      if (!await available(name)) name = `${commandRoot}/${toolset}-${action}.md`;
      if (!await available(name)) throw new Error(`ASDM 命令重名：${name}`);
      occupied.add(name.toLowerCase());
      commands[relative] = name;
      files.set(name, renderAsdmCommand(toolset!, action!, bytes));
    }
    if (!Object.keys(commands).length) throw new Error(skipped.length ? "工具包仅有 CodeBuddy 专用动作，没有可安装的 OpenCode 命令" : "工具包没有可安装的 ASDM action");

    const changes = new Map<string, { before?: Buffer; after?: Buffer }>();
    for (const name of new Set([...files.keys(), ...Object.keys(previous?.files ?? {})])) {
      const before = await readTarget(projectRoot, name);
      const after = files.get(name);
      const expected = previous?.files[name];
      const shared = owners.some(([, asset]) => hasOwn(asset.files, name));
      if (shared && !after) continue;
      if (before && before.equals(after ?? Buffer.alloc(0)) && after) continue;
      if (shared || (before && hash(before) !== expected)) throw new Error(`ASDM 安装冲突：${name}`);
      if (before || after) changes.set(name, { before, after });
    }
    manifest.assets[id] = { files: Object.fromEntries([...files].map(([name, bytes]) => [name, hash(bytes)])), commands };
    const commandNames = Object.values(commands).map(name => path.basename(name, ".md"));
    const oldManifest = await readTarget(projectRoot, manifestPath);
    const oldMarker = await readTarget(projectRoot, markerPath);
    if (oldMarker && !oldManifest) {
      const legacy = z.object({ assetId: z.number().int().positive(), installedAt: z.string() })
        .safeParse(JSON.parse(oldMarker.toString("utf8")));
      if (!legacy.success) throw new Error(`ASDM 安装冲突：${markerPath}`);
    }
    changes.set(markerPath, { before: oldMarker, after: Buffer.from(JSON.stringify({ assetIds: Object.keys(manifest.assets).map(Number) })) });
    changes.set(manifestPath, { before: oldManifest, after: Buffer.from(JSON.stringify(manifest, null, 2)) });
    if (!await confirm(commandNames, files.size, skipped)) return undefined;

    const stage = await fs.mkdtemp(path.join(projectRoot, ".yantu-asdm-stage-"));
    const committed: Array<{ target: string; backup?: string; created: boolean }> = [];
    const directories: string[] = [];
    let preserveStage = false;
    const journal = {
      version: 1, assetId,
      changes: [...changes].map(([target, { before, after }], index) => ({
        target, originalSha256: before ? hash(before) : null, installedSha256: after ? hash(after) : null,
        backup: before ? `${index}.old` : null, staged: after ? `${index}.new` : null,
      })),
      committed: 0,
    };
    async function recordTransaction(): Promise<void> {
      const temporary = path.join(stage, "transaction.next");
      await fs.writeFile(temporary, JSON.stringify(journal, null, 2), { mode: 0o600, flush: true });
      await fs.rename(temporary, path.join(stage, "transaction.json"));
    }
    try {
      let index = 0;
      for (const change of changes.values()) {
        if (change.after) await fs.writeFile(path.join(stage, `${index}.new`), change.after, { flag: "wx" });
        index++;
      }
      await recordTransaction();
      index = 0;
      for (const [name, { before, after }] of changes) {
        const current = await readTarget(projectRoot, name);
        if (before ? !current?.equals(before) : current) throw new Error(`安装期间文件发生变化：${name}`);
        const target = path.join(projectRoot, name);
        const createdParent = await fs.mkdir(path.dirname(target), { recursive: true });
        if (createdParent) {
          for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
            directories.push(dir);
            if (dir === createdParent) break;
          }
        }
        const backup = before ? path.join(stage, `${index}.old`) : undefined;
        if (backup) await fs.rename(target, backup);
        const operation = { target, backup, created: false };
        committed.push(operation);
        if (after) {
          await fs.link(path.join(stage, `${index}.new`), target);
          operation.created = true;
        }
        journal.committed = ++index;
        await recordTransaction();
      }
    } catch (error) {
      const failures: unknown[] = [];
      for (const operation of committed.reverse()) {
        try {
          if (operation.created) await fs.unlink(operation.target);
          if (operation.backup) await fs.link(operation.backup, operation.target);
        } catch (rollbackError) { failures.push(rollbackError); }
      }
      for (const directory of directories.sort((a, b) => b.length - a.length)) await fs.rmdir(directory).catch(() => {});
      if (failures.length) {
        preserveStage = true;
        throw new Error(`ASDM 安装回滚未完成，备份留在 ${stage}`);
      }
      throw error;
    } finally {
      if (!preserveStage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
    return commandNames;
  }
}
