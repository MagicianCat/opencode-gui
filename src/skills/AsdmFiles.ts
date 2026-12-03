import { createHash } from "node:crypto";
import { promises as fs, existsSync, constants } from "node:fs";
import * as path from "node:path";
import { retryFileOperation } from "../host/retryFileOperation";
import { realDirectory } from "../host/OpenCodePaths";

export function hash(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

export async function readTarget(root: string, relative: string): Promise<Buffer | undefined> {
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

export class AsdmRecoveryRequiredError extends Error {}

export async function requireAsdmIdle(projectRoot: string): Promise<void> {
  const pending = (await fs.readdir(projectRoot, { withFileTypes: true })).find(entry =>
    entry.isDirectory() && entry.name.startsWith(".yantu-asdm-stage-") &&
    existsSync(path.join(projectRoot, entry.name, "transaction.json")),
  );
  if (pending) throw new AsdmRecoveryRequiredError(`发现未清理的 ASDM 安装记录，请检查 ${path.join(projectRoot, pending.name)}`);
}

async function publishFile(from: string, to: string): Promise<void> {
  try {
    await retryFileOperation(() => fs.link(from, to));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EPERM"].includes(code ?? "")) throw error;
    // Some Windows volumes do not support hard links. Never overwrite a concurrent destination.
    await retryFileOperation(() => fs.copyFile(from, to, constants.COPYFILE_EXCL));
  }
}

function descendantPath(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
  return relative;
}

async function createParents(root: string, relativeFile: string, created: string[]): Promise<void> {
  let directory = root;
  for (const part of relativeFile.split(path.sep).slice(0, -1)) {
    directory = path.join(directory, part);
    try {
      await retryFileOperation(() => fs.mkdir(directory));
      created.push(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await fs.lstat(directory)).isDirectory()) throw new Error(`安装目录不是普通目录：${directory}`);
    }
  }
}

export type AsdmChanges = Map<string, { before?: Buffer; after?: Buffer }>;

export async function commitAsdm(projectRoot: string, changes: AsdmChanges, assetId?: number): Promise<void> {
  projectRoot = path.resolve(projectRoot);
  for (const name of changes.keys()) {
    if (path.isAbsolute(name) || !descendantPath(projectRoot, path.resolve(projectRoot, name))) {
      throw new Error(`ASDM 安装目标越界：${name}`);
    }
  }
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
    await retryFileOperation(() => fs.rename(temporary, path.join(stage, "transaction.json")));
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
      const target = path.resolve(projectRoot, name);
      if (after) await createParents(projectRoot, path.relative(projectRoot, target), directories);
      const backup = before ? path.join(stage, `${index}.old`) : undefined;
      if (backup) await retryFileOperation(() => fs.rename(target, backup));
      const operation = { target, backup, created: false };
      committed.push(operation);
      if (after) {
        await publishFile(path.join(stage, `${index}.new`), target);
        operation.created = true;
      }
      journal.committed = ++index;
      await recordTransaction();
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const operation of committed.reverse()) {
      try {
        if (operation.created) await retryFileOperation(() => fs.unlink(operation.target));
        if (operation.backup) await publishFile(operation.backup, operation.target);
      } catch (rollbackError) { failures.push(rollbackError); }
    }
    for (const directory of directories.reverse()) {
      if (!descendantPath(projectRoot, directory)) continue;
      await realDirectory(projectRoot, directory)
        .then(() => retryFileOperation(() => fs.rmdir(directory)))
        .catch(() => {});
    }
    if (failures.length) {
      preserveStage = true;
      throw new Error(`ASDM 安装回滚未完成，备份留在 ${stage}`);
    }
    throw error;
  } finally {
    if (!preserveStage) {
      try { await fs.rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch (error) {
        throw new AsdmRecoveryRequiredError(`无法清理 ASDM 安装目录，请保留 ${stage}（${(error as NodeJS.ErrnoException).code ?? "未知错误"}）`);
      }
    }
  }
}
