import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsdmInstaller } from "./AsdmInstaller";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function archive(files: Record<string, string>): Buffer {
  const root = mkdtempSync(path.join(tmpdir(), "asdm-archive-")); roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(root, name); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, content);
  }
  const zip = path.join(tmpdir(), `asdm-test-${Date.now()}-${Math.random()}.zip`);
  execFileSync("zip", ["-q", "-r", zip, "."], { cwd: root });
  const bytes = readFileSync(zip); rmSync(zip); return bytes;
}

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "asdm-project-"));
  roots.push(root);
  return root;
}

const source = ".asdm/toolsets/design/actions/review.md";
const command = ".opencode/commands/review.md";

describe("AsdmInstaller", () => {
  it("inlines actions, preserves existing files and records per-asset status", async () => {
    const root = project();
    const installer = new AsdmInstaller();
    mkdirSync(path.join(root, ".opencode/commands"), { recursive: true });
    writeFileSync(path.join(root, ".opencode/commands/custom.md"), "custom");
    writeFileSync(path.join(root, ".gitignore"), "node_modules\n");
    const action = "---\nregistry_id: design\n---\n# Review requirements";
    await expect(installer.install(archive({
      ["package/" + source]: action,
      "package/.asdm/toolsets/design/actions/internal/step.md": "step",
      "package/.asdm/contexts/context/index.md": "context",
      "package/README.md": "ignored",
    }), root, 42)).resolves.toEqual(["review"]);
    expect(readFileSync(path.join(root, source), "utf8")).toBe(action);
    expect(readFileSync(path.join(root, command), "utf8")).toContain("# Review requirements\n\n调用参数：$ARGUMENTS");
    expect(existsSync(path.join(root, ".opencode/commands/step.md"))).toBe(false);
    expect(existsSync(path.join(root, "README.md"))).toBe(false);
    expect(readFileSync(path.join(root, ".opencode/commands/custom.md"), "utf8")).toBe("custom");
    expect(readFileSync(path.join(root, ".gitignore"), "utf8")).toBe("node_modules\n");
    expect(await installer.status(root)).toEqual({ "42": "installed" });
    rmSync(path.join(root, command));
    expect(await installer.status(root)).toEqual({ "42": "partial" });
  });

  it("updates managed files and preserves other assets", async () => {
    const root = project();
    const installer = new AsdmInstaller();
    await installer.install(archive({ [source]: "old", ".asdm/toolsets/design/actions/stale.md": "old" }), root, 42);
    await expect(installer.install(archive({ ".asdm/toolsets/其他工具/actions/review.md": "other" }), root, 43)).resolves.toEqual(["其他工具-review"]);
    await installer.install(archive({ [source]: "new" }), root, 42);
    expect(readFileSync(path.join(root, command), "utf8")).toContain("new");
    expect(existsSync(path.join(root, ".opencode/commands/stale.md"))).toBe(false);
    expect(await installer.status(root)).toEqual({ "42": "installed", "43": "installed" });
    writeFileSync(path.join(root, source), "edited");
    expect(await installer.status(root)).toMatchObject({ "42": "conflict" });
    await expect(installer.install(archive({ [source]: "latest" }), root, 42)).rejects.toThrow("冲突");
    expect(readFileSync(path.join(root, source), "utf8")).toBe("edited");
  });

  it("rolls back files and commands when commit fails", async () => {
    const root = project();
    const installer = new AsdmInstaller();
    await installer.install(archive({ [source]: "old" }), root, 42);
    const link = fs.link.bind(fs);
    const injected = vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
      if (String(from).endsWith(".new") && String(to).endsWith("review.md") && String(to).includes(".opencode")) {
        throw new Error("injected failure");
      }
      await link(from, to);
    });
    try {
      await expect(installer.install(archive({ [source]: "new" }), root, 42)).rejects.toThrow("injected failure");
    } finally {
      injected.mockRestore();
    }
    expect(readFileSync(path.join(root, source), "utf8")).toBe("old");
    expect(readFileSync(path.join(root, command), "utf8")).toContain("old");
    expect(await installer.status(root)).toEqual({ "42": "installed" });
    expect((await fs.readdir(root)).some(name => name.startsWith(".yantu-asdm-stage-"))).toBe(false);
  });

  it("preserves the CodeBuddy-only action while installing OpenCode commands from the same bundle", async () => {
    const root = project();
    const legacy = ".asdm/toolsets/action-to-codebuddy/actions/action-to-codebuddy.md";
    const web = ".asdm/toolsets/code-dev-sc274/actions/prd-code-web.md";
    const legacyBody = "Generate CodeBuddy references.\n  @.asdm/toolsets/design/actions/review.md";
    const webBody = "Use @vue/test-utils to test components.";
    const confirm = vi.fn(async () => true);
    await expect(new AsdmInstaller().install(archive({
      [legacy]: legacyBody, [web]: webBody, [source]: "Review",
    }), root, 42, confirm)).resolves.toEqual(["prd-code-web", "review"]);
    expect(confirm).toHaveBeenCalledWith(["prd-code-web", "review"], 5, ["action-to-codebuddy/action-to-codebuddy"]);
    expect(readFileSync(path.join(root, legacy), "utf8")).toBe(legacyBody);
    expect(existsSync(path.join(root, ".opencode/commands/action-to-codebuddy.md"))).toBe(false);
    expect(readFileSync(path.join(root, ".opencode/commands/prd-code-web.md"), "utf8")).toContain(webBody);
  });

  it("does not write anything after cancellation or unsupported action syntax", async () => {
    const root = project();
    const installer = new AsdmInstaller();
    await expect(installer.install(archive({ [source]: "review" }), root, 42, async () => false)).resolves.toBeUndefined();
    await expect(installer.install(archive({ [source]: "!`echo hi`" }), root, 42)).rejects.toThrow("无法安全转换");
    expect(await fs.readdir(root)).toEqual([]);
  });
});
