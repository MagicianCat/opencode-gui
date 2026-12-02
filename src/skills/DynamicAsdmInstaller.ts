import { promises as fs } from "node:fs";
import * as path from "node:path";
import { realDirectory } from "../host/OpenCodePaths";
import { AsdmInstaller } from "./AsdmInstaller";
import { commitAsdm, hash, readTarget, requireAsdmIdle, type AsdmChanges } from "./AsdmFiles";
import {
  assetPath, descriptor, loadManifest, manifestPath, markerPath, oldCommandPath, parseManifest,
  validateAction, type Descriptor, type DynamicManifest,
} from "./AsdmManifest";
import { allocateCommands, requireUniqueFullNames } from "./AsdmBindings";
import { readSafeZip } from "./SafeZip";

type Confirm = (commands: string[], count: number, notes: readonly string[]) => Promise<boolean>;
const excludedToolset = ".asdm/toolsets/action-to-codebuddy";
const excluded = (name: string) => name === excludedToolset || name.startsWith(excludedToolset + "/");
const verifiedHashes = (files: Map<string, Buffer>) => Object.fromEntries([...files].map(([name, bytes]) => [name, hash(bytes)]));

export class DynamicAsdmInstaller extends AsdmInstaller {
  override async status(root: string): ReturnType<AsdmInstaller["status"]> {
    const loaded = await loadManifest(root);
    if (!loaded || loaded.value.version === 1) return super.status(root);
    const result: Awaited<ReturnType<AsdmInstaller["status"]>> = {};
    for (const [id, asset] of Object.entries(loaded.value.assets)) {
      let state: "installed" | "partial" | "conflict" = "installed";
      for (const [name, digest] of Object.entries(asset.files)) {
        const bytes = await readTarget(root, name).catch(() => null);
        if (bytes === null || (bytes && hash(bytes) !== digest)) { state = "conflict"; break; }
        if (!bytes) state = "partial";
      }
      result[id] = state;
    }
    return result;
  }

  override async install(archive: Buffer, root: string, id: number, confirm: Confirm, external: readonly string[] = []): Promise<string[] | undefined> {
    await requireAsdmIdle(root);
    const loaded = await loadManifest(root);
    if (loaded?.value.version === 1) throw new Error("请先升级项目中已安装的旧版 ASDM 命令");
    const manifest: DynamicManifest = loaded?.value ?? { version: 2, mode: "server-command", revision: 0, assets: {} };

    const entries = readSafeZip(archive);
    const roots = new Set(entries.flatMap(entry => {
      const parts = entry.name.split("/");
      const index = parts.indexOf(".asdm");
      return index < 0 ? [] : [parts.slice(0, index + 1).join("/") + "/"];
    }));
    if (roots.size !== 1) throw new Error("工具包必须包含唯一的 .asdm 根目录");
    const prefix = [...roots][0];
    const files = new Map<string, Buffer>();
    const commands: Record<string, Descriptor> = {};
    const conflictHints: string[] = [];
    for (const entry of entries) {
      if (entry.directory || !entry.name.startsWith(prefix)) continue;
      const relative = ".asdm/" + entry.name.slice(prefix.length);
      if (!assetPath(relative)) throw new Error(`工具包路径无效：${relative}`);
      if (excluded(relative)) continue;
      files.set(relative, entry.data);
      const command = descriptor(relative);
      if (command) {
        validateAction(entry.data);
        commands[relative] = command;
      }
    }
    if (!Object.keys(commands).length) throw new Error("工具包没有可安装的 OpenCode action");

    const previous = manifest.assets[id]?.files ?? {};
    const owners = Object.entries(manifest.assets).filter(([key]) => key !== String(id));
    const changes: AsdmChanges = new Map();
    for (const name of new Set([...files.keys(), ...Object.keys(previous)])) {
      const before = await readTarget(root, name);
      const after = files.get(name);
      const shared = owners.some(([, owner]) => Object.prototype.hasOwnProperty.call(owner.files, name));
      if (shared && !after) continue;
      if (excluded(name) && before && hash(before) !== previous[name]) continue;
      if (before && after?.equals(before)) continue;
      if (shared || (before && hash(before) !== previous[name])) throw new Error(`ASDM 安装冲突：${name}`);
      if (before || after) changes.set(name, { before, after });
    }
    manifest.assets[id] = { files: verifiedHashes(files), commands };
    manifest.revision++;
    requireUniqueFullNames(manifest);
    const plan = allocateCommands(manifest, external).status.filter(action => Object.prototype.hasOwnProperty.call(commands, action.actionPath));
    const names = plan.flatMap(action => action.preferred ? [action.preferred] : []);
    for (const action of plan) {
      if (action.reason === "SHORT_NAME_CONFLICT") conflictHints.push(`/${action.shortName} 已占用，改用 /${action.fullName}`);
    }
    await this.prepareCommit(root, changes, manifest, loaded?.bytes);
    if (!await confirm(names, files.size, conflictHints)) return;
    await commitAsdm(root, changes, id);
    const emptyCandidates = new Set<string>();
    for (const name of changes.keys()) {
      if (!excluded(name)) continue;
      for (let dir = path.posix.dirname(name); excluded(dir); dir = path.posix.dirname(dir)) emptyCandidates.add(dir);
    }
    for (const dir of [...emptyCandidates].sort((a, b) => b.length - a.length)) {
      const directory = path.join(root, dir);
      await realDirectory(root, directory).then(() => fs.rmdir(directory)).catch(() => {}); // Keep non-empty directories and user files.
    }
    return names;
  }

  async migrate(root: string, confirm: Confirm): Promise<boolean> {
    await requireAsdmIdle(root);
    const loaded = await loadManifest(root);
    if (!loaded || loaded.value.version === 2) return false;
    const manifest: DynamicManifest = { version: 2, mode: "server-command", revision: 1, assets: {} };
    const changes: AsdmChanges = new Map();
    const retained = new Set<string>();
    const mapped = new Map<string, string>();
    const names: string[] = [];
    for (const [id, asset] of Object.entries(loaded.value.assets)) {
      const commands: Record<string, Descriptor> = {};
      for (const [relative, legacy] of Object.entries(asset.commands)) {
        if (mapped.has(legacy) && mapped.get(legacy) !== relative) throw new Error(`旧命令归属冲突：${legacy}`);
        mapped.set(legacy, relative);
        const action = descriptor(relative)!;
        commands[relative] = action;
        names.push(`/${path.basename(legacy, ".md")} → /${action.name}`);
        const before = await readTarget(root, legacy);
        if (!before) continue;
        if (hash(before) === asset.files[legacy]) changes.set(legacy, { before });
        else retained.add(legacy);
      }
      const files = Object.fromEntries(Object.entries(asset.files).filter(([name]) => !oldCommandPath(name)));
      manifest.assets[id] = { files, commands };
    }
    requireUniqueFullNames(manifest);
    await this.prepareCommit(root, changes, manifest, loaded.bytes);
    if (!await confirm(names, changes.size - 2, [...retained])) return false;
    await commitAsdm(root, changes);
    return true;
  }

  private async prepareCommit(root: string, changes: AsdmChanges, manifest: DynamicManifest, old?: Buffer): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2));
    parseManifest(bytes);
    changes.set(markerPath, { before: await readTarget(root, markerPath), after: Buffer.from(JSON.stringify({
      assetIds: Object.keys(manifest.assets).map(Number),
    })) });
    changes.set(manifestPath, { before: old, after: bytes });
  }
}
