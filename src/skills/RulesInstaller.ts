import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { readSafeZip } from "./SafeZip";

export async function installRules(
  archive: Buffer, root: string, confirmOverwrite: (names: string[]) => Promise<boolean>,
): Promise<number | undefined> {
  const entries = readSafeZip(archive).filter(entry => !entry.directory &&
    !entry.name.startsWith("__MACOSX/") && path.posix.basename(entry.name) !== ".DS_Store");
  const ruleRoots = new Set(entries.flatMap(entry => {
    const parts = entry.name.split("/");
    const index = parts.indexOf("rules");
    return index >= 0 && index < parts.length - 1 ? [parts.slice(0, index + 1).join("/") + "/"] : [];
  }));
  if (ruleRoots.size > 1) throw new Error("规约包包含多个 rules 目录，无法确定安装内容");
  const prefix = [...ruleRoots][0];
  const files = entries.filter(entry => prefix ? entry.name.startsWith(prefix) : /\.(mdc|md)$/i.test(entry.name))
    .map(entry => ({ name: prefix ? entry.name.slice(prefix.length) : entry.name, data: entry.data }));
  if (!files.length) throw new Error("规约包中没有可安装的规约文件");
  const names = new Set<string>();
  for (const { name } of files) {
    const key = name.normalize("NFC").toLowerCase();
    if (name.split("/").some(part => !part || part === "." || /[:\x00-\x1f]/.test(part)) || names.has(key))
      throw new Error(`规约包包含无效或重复路径：${name}`);
    names.add(key);
  }
  for (const key of names) {
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (names.has(parts.slice(0, i).join("/"))) throw new Error("规约包存在文件与目录路径冲突");
    }
  }

  const directory = path.join(root, ".codebuddy", "rules");
  const operations = [];
  for (const file of files) {
    const target = path.join(directory, file.name);
    const parent = path.dirname(target);
    await checkParents(root, parent);
    const stat = await statIfPresent(target);
    if (stat && !stat.isFile()) throw new Error(`规约目标不是普通文件：${file.name}`);
    operations.push({ ...file, target, parent, previous: stat ? await fs.readFile(target) : undefined });
  }
  const conflicts = operations.filter(item => item.previous !== undefined).map(item => item.name);
  if (conflicts.length && !await confirmOverwrite(conflicts)) return undefined;

  const written: typeof operations = [];
  try {
    for (const item of operations) {
      await checkParents(root, item.parent);
      await fs.mkdir(item.parent, { recursive: true });
      if (item.previous !== undefined) {
        const stat = await statIfPresent(item.target);
        if (!stat?.isFile() || !(await fs.readFile(item.target)).equals(item.previous))
          throw new Error(`规约文件已变动，请重试：${item.name}`);
      }
      const stage = path.join(item.parent, `.yantu-rule-${randomUUID()}.tmp`);
      try {
        await fs.writeFile(stage, item.data, { flag: "wx" });
        if (item.previous === undefined) await fs.link(stage, item.target);
        else await fs.rename(stage, item.target);
        written.push(item);
      } finally {
        await fs.unlink(stage).catch(() => {});
      }
    }
  } catch (error) {
    await Promise.all(written.reverse().map(item => item.previous === undefined
      ? fs.unlink(item.target) : fs.writeFile(item.target, item.previous)));
    throw error;
  }
  return written.length;
}

async function checkParents(root: string, parent: string): Promise<void> {
  let dir = root;
  for (const segment of path.relative(root, parent).split(path.sep)) {
    dir = path.join(dir, segment);
    const stat = await statIfPresent(dir);
    if (stat && !stat.isDirectory()) throw new Error(`规约安装目录不是普通目录：${dir}`);
  }
}

async function statIfPresent(file: string) {
  try { return await fs.lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
