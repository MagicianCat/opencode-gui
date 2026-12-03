import { promises as fs } from "node:fs";
import * as path from "node:path";

async function readGitPointer(file: string): Promise<string> {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > 8192) throw new Error("Invalid Git worktree pointer");
  const value = (await fs.readFile(file, "utf8")).trim();
  if (!value || /[\r\n\0]/.test(value)) throw new Error("Invalid Git worktree pointer");
  return value;
}

/** Only inherit from the SDK's canonical checkout after verifying Git's links in both directions. */
export async function linkedCheckout(root: string, canonical: string): Promise<string | undefined> {
  try {
    const checkout = await fs.realpath(canonical);
    if (!path.relative(root, checkout) || checkout === path.parse(checkout).root) return;
    const worktreeGit = path.join(root, ".git");
    const gitdir = /^gitdir: (.+)$/.exec(await readGitPointer(worktreeGit))?.[1];
    if (!gitdir) return;
    const admin = await fs.realpath(path.resolve(root, gitdir));
    const commonGit = path.join(checkout, ".git");
    if (!(await fs.lstat(commonGit)).isDirectory()) return;
    if (path.relative(path.join(commonGit, "worktrees"), path.dirname(admin))) return;
    const common = await fs.realpath(path.resolve(admin, await readGitPointer(path.join(admin, "commondir"))));
    const backlink = await fs.realpath(path.resolve(admin, await readGitPointer(path.join(admin, "gitdir"))));
    if (path.relative(commonGit, common) || path.relative(worktreeGit, backlink)) return;
    return checkout;
  } catch { /* No verified linked checkout. */ }
}
