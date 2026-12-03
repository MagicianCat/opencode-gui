import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { linkedCheckout } from "./LinkedCheckout";

it("accepts a Git-linked worktree and rejects an unrelated checkout or copied pointer", async () => {
  const tmp = await fs.mkdtemp(path.join(tmpdir(), "yantu-worktree-"));
  try {
    const main = path.join(tmp, "main");
    const worktree = path.join(tmp, "tree");
    const unrelated = path.join(tmp, "unrelated");
    await fs.mkdir(main);
    await fs.mkdir(unrelated);
    const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
    git("init");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
    git("worktree", "add", "--detach", worktree);
    expect(await linkedCheckout(await fs.realpath(worktree), main)).toBe(await fs.realpath(main));
    expect(await linkedCheckout(await fs.realpath(worktree), unrelated)).toBeUndefined();
    await fs.copyFile(path.join(worktree, ".git"), path.join(unrelated, ".git"));
    expect(await linkedCheckout(await fs.realpath(unrelated), main)).toBeUndefined();
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
