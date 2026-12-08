import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parse } from "jsonc-parser";
import { expect, it, vi } from "vitest";
import { installOpenCodeRules } from "./OpenCodeRulesInstaller";

it("installs a project rule, preserves JSONC comments and deduplicates repeat installs", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "opencode-rules-"));
  try {
    const root = path.join(temp, "project");
    const input = path.join(temp, "archive");
    await mkdir(root);
    await mkdir(path.join(input, ".codebuddy", "rules"), { recursive: true });
    const rule = path.join(input, ".codebuddy", "rules", "test.mdc");
    const archive = path.join(temp, "rules.zip");
    async function bundle(content: string) {
      await writeFile(rule, content);
      await rm(archive, { force: true });
      execFileSync("zip", ["-q", "-r", archive, ".codebuddy"], { cwd: input });
      return readFile(archive);
    }
    const config = path.join(root, "opencode.jsonc");
    await writeFile(config, '{\n  // Keep this note.\n  "instructions": ["existing.md"],\n  "model": "other/model",\n}\n');
    const bytes = await bundle("---\nalwaysApply: false\n---\n# Project rules\n");
    const approve = vi.fn(async () => true);
    expect(await installOpenCodeRules(bytes, root, approve)).toBe(1);
    expect(approve).toHaveBeenCalledWith(1, []);
    const target = ".opencode/yantu-rules/test.md";
    const result = await readFile(config, "utf8");
    expect(result).toContain("// Keep this note.");
    expect(parse(result)).toEqual({ instructions: ["existing.md", target], model: "other/model" });
    expect(await readFile(path.join(root, target), "utf8")).toBe("# Project rules\n");
    approve.mockClear();
    await installOpenCodeRules(bytes, root, approve);
    expect(approve).not.toHaveBeenCalled();

    const deny = vi.fn(async () => false);
    expect(await installOpenCodeRules(await bundle("replacement"), root, deny)).toBeUndefined();
    expect(deny).toHaveBeenCalledWith(1, [target]);
    expect(await readFile(path.join(root, target), "utf8")).toBe("# Project rules\n");
    expect(await readFile(config, "utf8")).toBe(result);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
