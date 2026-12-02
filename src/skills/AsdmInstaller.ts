import { lstatSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { z } from "zod/v4";
import { hash, readTarget, requireAsdmIdle, commitAsdm } from "./AsdmFiles";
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
    await requireAsdmIdle(projectRoot);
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

    await commitAsdm(projectRoot, changes, assetId);
    return commandNames;
  }
}
