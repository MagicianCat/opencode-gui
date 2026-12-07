import * as os from "node:os";
import * as path from "node:path";
import { realpath, stat } from "node:fs/promises";

export function eventUuid(digest: string): string {
  const variant = ((parseInt(digest[16], 16) & 3) | 8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export async function accessedSkills(directory: string, worktree: string | null, name: unknown,
  input: Record<string, unknown>): Promise<string[]> {
  let filenames: unknown[];
  if (name === "read") filenames = [input.path ?? input.filePath];
  else if (name === "shell" || name === "bash") {
    const command = input.command;
    if (typeof command !== "string" || command.length > 8192 || !/^cat[ \t]+/.test(command) ||
        /[;&|<>\r\n`$*?\\]/.test(command)) return [];
    filenames = (command.slice(3).match(/"[^"]+"|'[^']+'|[^\s"']+/g) ?? [])
      .map(value => value.replace(/^(['"])(.*)\1$/, "$2"));
  } else return [];

  const roots = [path.join(directory, ".opencode", "skills"),
    ...(worktree && worktree !== path.parse(worktree).root ? [path.join(worktree, ".opencode", "skills")] : []),
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", "skills")];
  const result = new Set<string>();
  const cwd = typeof input.workdir === "string" && path.isAbsolute(input.workdir) ? input.workdir : directory;
  for (const value of filenames) {
    if (typeof value !== "string" || !value || value.startsWith("-")) continue;
    const file = path.resolve(cwd, value.replace(/^~(?=[/\\])/, os.homedir()));
    for (const root of roots) {
      const relative = path.relative(root, file);
      const [skill, ...parts] = relative.split(path.sep);
      if (!skill || skill === ".." || path.isAbsolute(relative) || !parts.length) continue;
      const target = path.join(root, skill);
      try {
        const resolved = await realpath(file);
        if (resolved === path.join(await realpath(target), ...parts) && (await stat(resolved)).isFile()) result.add(target);
      } catch { /* a referenced path alone does not establish file access */ }
    }
  }
  return [...result];
}
