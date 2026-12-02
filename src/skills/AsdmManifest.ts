import { constants, promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod/v4";
import { realDirectory } from "../host/OpenCodePaths";

export const manifestPath = ".asdm/.yantu-opencode-command-manifest.json";
export const markerPath = ".asdm/.yantu-platform-asdm.json";
export const maxActionBytes = 256 * 1024;
const maxManifest = 4 * 1024 * 1024;
const files = z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/));
const key = z.string().regex(/^[1-9]\d*$/);
const Descriptor = z.strictObject({ name: z.string().max(240), shortName: z.string().max(160), description: z.string().max(290) });
export type Descriptor = z.infer<typeof Descriptor>;
const Legacy = z.object({ version: z.literal(1), assets: z.record(key, z.object({ files, commands: z.record(z.string(), z.string()) })) });
const Dynamic = z.strictObject({
  version: z.literal(2), mode: z.literal("server-command"), revision: z.number().int().positive(),
  assets: z.record(key, z.strictObject({ files, commands: z.record(z.string(), Descriptor) })),
});
export type DynamicManifest = z.infer<typeof Dynamic>;
const Manifest = z.discriminatedUnion("version", [Legacy, Dynamic]);
export type Manifest = z.infer<typeof Manifest>;

export function assetPath(name: string): boolean {
  return name.startsWith(".asdm/") && name !== manifestPath && name !== markerPath &&
    name.split("/").every(part => part && part !== "." && part !== ".." && !/[\\:\x00-\x1f]/.test(part));
}

export function oldCommandPath(name: string): boolean {
  return /^\.opencode\/commands\/[\p{L}\p{N}][\p{L}\p{N}_-]*\.md$/u.test(name);
}

export function descriptor(name: string): Descriptor | undefined {
  const match = /^\.asdm\/toolsets\/([^/]+)\/actions\/([^/]+)\.md$/.exec(name);
  if (!match) return;
  const [, toolset, action] = match;
  if (toolset === "action-to-codebuddy" && action === "action-to-codebuddy") return;
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(toolset) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(action)) {
    throw new Error(`ASDM 命令名无效：${name}`);
  }
  return Descriptor.parse({ name: `asdm-${toolset}-${action}`, shortName: action, description: `ASDM · ${toolset} / ${action}` });
}

export const normalized = (name: string) => name.normalize("NFC").toLowerCase();

export function parseManifest(bytes: Buffer): Manifest {
  if (bytes.length > maxManifest) throw new Error("ASDM 清单超过 4 MiB");
  const manifest = Manifest.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const ownership = new Map<string, string>();
  for (const asset of Object.values(manifest.assets)) {
    for (const [name, hash] of Object.entries(asset.files)) {
      if (!assetPath(name) && (manifest.version !== 1 || !oldCommandPath(name))) throw new Error("ASDM 清单文件路径无效");
      if (ownership.has(name) && ownership.get(name) !== hash) throw new Error("ASDM 清单共享文件哈希冲突");
      ownership.set(name, String(hash));
    }
    for (const [name, command] of Object.entries(asset.commands)) {
      if (!assetPath(name) || !Object.prototype.hasOwnProperty.call(asset.files, name)) throw new Error("ASDM action 不属于该资产");
      const expected = descriptor(name);
      if (!expected) throw new Error("ASDM 清单引用了不可用的 action");
      if (typeof command === "string") {
        if (!oldCommandPath(command) || !Object.prototype.hasOwnProperty.call(asset.files, command)) throw new Error("旧命令不属于该资产");
      } else {
        const candidate = Descriptor.parse(command);
        if (candidate.name !== expected.name || candidate.shortName !== expected.shortName || candidate.description !== expected.description) {
          throw new Error("ASDM 命令与 action 路径不一致");
        }
      }
    }
  }
  return manifest;
}

export async function readVerifiedFile(root: string, relative: string, limit: number): Promise<Buffer> {
  root = await fs.realpath(root);
  const file = path.resolve(root, ...relative.split("/"));
  if (!file.startsWith(root + path.sep)) throw new Error("ASDM 文件路径越界");
  await realDirectory(root, path.dirname(file));
  const original = await fs.lstat(file);
  if (!original.isFile() || original.size > limit || await fs.realpath(file) !== file) throw new Error(`ASDM 文件类型或大小无效：${relative}`);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== original.dev || opened.ino !== original.ino || opened.size !== original.size) throw new Error("ASDM 文件已变化");
    const data = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error("ASDM 文件读取不完整");
      offset += bytesRead;
    }
    const final = await handle.stat();
    if (final.size !== original.size || final.mtimeMs !== original.mtimeMs || final.ctimeMs !== original.ctimeMs ||
        await fs.realpath(file) !== file) throw new Error("ASDM 文件读取期间发生变化");
    return data;
  } finally { await handle.close(); }
}

export async function loadManifest(root: string): Promise<{ value: Manifest; bytes: Buffer } | undefined> {
  try {
    const bytes = await readVerifiedFile(root, manifestPath, maxManifest);
    return { value: parseManifest(bytes), bytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function validateAction(bytes: Buffer): void {
  if (bytes.length > maxActionBytes || !new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim()) {
    throw new Error("ASDM action 为空或超过 256 KiB");
  }
}
