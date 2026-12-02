import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import * as path from "node:path";

async function canonicalTarget(directory: string): Promise<string> {
  try { return await fs.realpath(directory); }
  catch (error) {
    const parent = path.dirname(directory);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) throw error;
    return path.join(await canonicalTarget(parent), path.basename(directory));
  }
}

export class ResourceLockBusyError extends Error {}

export async function withWriteLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const real = await canonicalTarget(directory);
  const locks = path.join(homedir(), ".cache", "yantu-opencode-desktop-locks");
  await fs.mkdir(locks, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(locks)).isDirectory()) throw new Error("安装锁目录无效");
  const lock = path.join(locks, createHash("sha256").update(real).digest("hex"));
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new ResourceLockBusyError(`该目录正在安装资源，或存在上一次中断留下的安装锁：${lock}`);
  }
  try { return await operation(); }
  finally { await fs.rmdir(lock); }
}

