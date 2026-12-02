import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import * as path from "node:path";

/** Bind an overwrite confirmation to the existing tree, including its file content. */
export async function skillFingerprint(directory: string): Promise<string> {
  const digest = createHash("sha256");
  let count = 0;
  let total = 0;
  async function walk(relative: string): Promise<void> {
    if (++count > 10000) throw new Error("同名 Skill 文件数超过安全检查上限");
    const filename = path.join(directory, relative);
    const info = await fs.lstat(filename);
    digest.update(JSON.stringify([relative, info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs]));
    if (info.isDirectory()) {
      for (const entry of (await fs.readdir(filename)).sort()) await walk(path.join(relative, entry));
      return;
    }
    if (!relative || !info.isFile()) throw new Error("同名 Skill 含符号链接或非普通文件，无法安全覆盖");
    total += info.size;
    if (total > 250 * 1024 * 1024) throw new Error("同名 Skill 超过安全检查大小");
    const file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await file.stat();
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) throw new Error("同名 Skill 已变化");
      let read = 0;
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        read += chunk.length;
        if (read > info.size) throw new Error("同名 Skill 已变化");
        digest.update(chunk);
      }
      const finished = await file.stat();
      if (read !== info.size || finished.mtimeMs !== info.mtimeMs || finished.ctimeMs !== info.ctimeMs) throw new Error("同名 Skill 已变化");
    } finally { await file.close(); }
  }
  await walk("");
  return digest.digest("hex");
}
