import { expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { installRules } from "./RulesInstaller";

it("installs the rules subtree, preserves unrelated files and only overwrites with confirmation", async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "yantu-rules-"));
  try {
    const source = path.join(root, "source");
    const target = path.join(root, "project");
    await fs.mkdir(path.join(source, "wrapper/rules"), { recursive: true });
    await fs.mkdir(path.join(source, "wrapper/skills/example"), { recursive: true });
    await fs.writeFile(path.join(source, "wrapper/rules/git.mdc"), "new");
    await fs.writeFile(path.join(source, "wrapper/skills/example/SKILL.md"), "ignore");
    const zip = path.join(root, "package.zip");
    execFileSync("zip", ["-qr", zip, "wrapper"], { cwd: source });
    const archive = await fs.readFile(zip);
    const rules = path.join(target, ".codebuddy/rules");
    await fs.mkdir(rules, { recursive: true });
    await fs.writeFile(path.join(rules, "git.mdc"), "old");
    await fs.writeFile(path.join(rules, "local.mdc"), "keep");
    expect(await installRules(archive, target, async names => {
      expect(names).toEqual(["git.mdc"]);
      return false;
    })).toBeUndefined();
    expect(await fs.readFile(path.join(rules, "git.mdc"), "utf8")).toBe("old");
    expect(await installRules(archive, target, async () => true)).toBe(1);
    expect(await fs.readFile(path.join(rules, "git.mdc"), "utf8")).toBe("new");
    expect(await fs.readdir(rules)).toEqual(["git.mdc", "local.mdc"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
