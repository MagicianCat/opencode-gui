import * as os from "node:os";
import * as path from "node:path";
import { promises as fs } from "node:fs";

export function skillDirectory(project?: string): string {
  return project
    ? path.join(project, ".opencode", "skills")
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", "skills");
}

export async function realDirectory(root: string, directory: string): Promise<void> {
  let current = root;
  for (const part of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (stat && !stat.isDirectory()) throw new Error(`安装目录不是普通目录：${current}`);
  }
}
