import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DynamicAsdmInstaller } from "./DynamicAsdmInstaller";
import { allocateCommands } from "./AsdmBindings";
import { loadManifest } from "./AsdmManifest";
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

  it("installs on volumes that do not support hard links", async () => {
    const root = project();
    const failure = Object.assign(new Error("Hard links unavailable"), { code: "ENOTSUP" });
    const injected = vi.spyOn(fs, "link").mockRejectedValue(failure);
    try {
      await new AsdmInstaller().install(archive({ [source]: "original" }), root, 42);
      expect(readFileSync(path.join(root, source), "utf8")).toBe("original");
      expect((await fs.readdir(root)).some(name => name.startsWith(".yantu-asdm-stage-"))).toBe(false);
    } finally {
      injected.mockRestore();
    }
  });

  it("rolls back only new directories without using the recursive mkdir return value", async () => {
    const root = project();
    const existing = path.join(root, ".asdm");
    mkdirSync(existing);
    const mkdir = fs.mkdir.bind(fs);
    const created = vi.spyOn(fs, "mkdir").mockImplementation(async (directory, options) => {
      if (options && typeof options === "object" && options.recursive) {
        throw new Error("ASDM must not depend on recursive mkdir");
      }
      await mkdir(directory);
      return undefined;
    });
    const publish = vi.spyOn(fs, "link").mockRejectedValueOnce(new Error("injected failure after directory creation"));
    try {
      await expect(new AsdmInstaller().install(archive({ [source]: "original" }), root, 42))
        .rejects.toThrow("injected failure after directory creation");
      expect(await fs.readdir(root)).toEqual([".asdm"]);
      expect(await fs.readdir(existing)).toEqual([]);
    } finally {
      publish.mockRestore();
      created.mockRestore();
    }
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

  it("migrates only hash-matching legacy commands and preserves user changes", async () => {
    const root = project();
    const legacy = new AsdmInstaller();
    const review = ".asdm/toolsets/design/actions/review.md";
    const second = ".asdm/toolsets/design/actions/plan.md";
    await legacy.install(archive({ [review]: "source", [second]: "plan source" }), root, 42);
    const modified = path.join(root, ".opencode/commands/plan.md");
    writeFileSync(modified, "user edit");
    writeFileSync(path.join(root, ".opencode/commands/other.md"), "user command");
    const dynamic = new DynamicAsdmInstaller();
    await expect(dynamic.migrate(root, async () => false)).resolves.toBe(false);
    expect((await loadManifest(root))?.value.version).toBe(1);
    await expect(dynamic.migrate(root, async () => true)).resolves.toBe(true);
    expect(existsSync(path.join(root, ".opencode/commands/review.md"))).toBe(false);
    expect(readFileSync(modified, "utf8")).toBe("user edit");
    expect(readFileSync(path.join(root, ".opencode/commands/other.md"), "utf8")).toBe("user command");
    expect(readFileSync(path.join(root, review), "utf8")).toBe("source");
    const manifest = (await loadManifest(root))?.value;
    if (manifest?.version !== 2) throw new Error("Expected manifest V2");
    const names = allocateCommands(manifest, ["plan"]).bindings.map(row => row.name);
    expect(names).toEqual(["asdm-design-plan", "asdm-design-review"]);
  });

  it("installs native action assets without generating copied command files", async () => {
    const root = project();
    const raw = "# Action\n@.asdm/contexts/rules.md\n$ARGUMENTS\n!`shell example`";
    await expect(new DynamicAsdmInstaller().install(archive({ [source]: raw }), root, 42, async () => true))
      .resolves.toEqual(["asdm-design-review"]);
    expect(readFileSync(path.join(root, source), "utf8")).toBe(raw);
    expect(existsSync(path.join(root, ".opencode/commands"))).toBe(false);
  });

  it("uses full names for duplicate aliases and rejects ambiguous full names before writing", async () => {
    const root = project();
    const dynamic = new DynamicAsdmInstaller();
    await expect(dynamic.install(archive({
      ".asdm/toolsets/a/actions/work.md": "A",
      ".asdm/toolsets/b/actions/work.md": "B",
    }), root, 42, async () => true)).resolves.toEqual(["asdm-a-work", "asdm-b-work"]);
    await expect(dynamic.install(archive({
      ".asdm/toolsets/a-b/actions/c.md": "Ambiguous A",
      ".asdm/toolsets/a/actions/b-c.md": "Ambiguous B",
    }), root, 43, async () => true)).rejects.toThrow("完整命令重名");
    expect(existsSync(path.join(root, ".asdm/toolsets/a-b/actions/c.md"))).toBe(false);
  });

  it("replaces project ASDM commands only after confirmation", async () => {
    const root = project();
    const installer = new DynamicAsdmInstaller();
    const stale = ".asdm/toolsets/design/actions/stale.md";
    const next = ".asdm/toolsets/another/actions/fresh.md";
    await installer.install(archive({ [source]: "old", [stale]: "old" }), root, 42, async () => true);
    const confirm = vi.fn(async () => false);
    const archiveBytes = archive({ [source]: "replaced", [next]: "new" });
    await expect(installer.install(archiveBytes, root, 43, confirm)).resolves.toBeUndefined();
    expect(confirm.mock.calls[0]).toEqual([["fresh", "asdm-design-review"], 2,
      ["/review 已占用，改用 /asdm-design-review"], true]);
    expect(await installer.status(root)).toEqual({ "42": "installed" });
    expect(readFileSync(path.join(root, source), "utf8")).toBe("old");
    expect(existsSync(path.join(root, next))).toBe(false);
    await installer.install(archiveBytes, root, 43, async () => true);
    expect(await installer.status(root)).toEqual({ "43": "installed" });
    expect(existsSync(path.join(root, stale))).toBe(false);
    expect(readFileSync(path.join(root, source), "utf8")).toBe("replaced");
  });

  it("replaces legacy generated commands and leaves custom commands intact", async () => {
    const root = project();
    await new AsdmInstaller().install(archive({ [source]: "old" }), root, 42);
    const custom = path.join(root, ".opencode/commands/custom.md");
    writeFileSync(custom, "local");
    const installer = new DynamicAsdmInstaller();
    const newAction = ".asdm/toolsets/another/actions/fresh.md";
    const confirm = vi.fn(async () => true);
    await installer.install(archive({ [newAction]: "fresh" }), root, 43, confirm);
    expect(confirm).toHaveBeenCalledWith(["fresh"], 1, [], true);
    expect(existsSync(path.join(root, command))).toBe(false);
    expect(readFileSync(custom, "utf8")).toBe("local");
    expect(await installer.status(root)).toEqual({ "43": "installed" });
  });

  it("excludes the entire legacy toolset and previews only usable fallback names", async () => {
    const root = project();
    const legacyRoot = ".asdm/toolsets/action-to-codebuddy";
    const zip = archive({
      [legacyRoot + "/actions/action-to-codebuddy.md"]: "legacy",
      [legacyRoot + "/README.md"]: "legacy documentation",
      [source]: "Original",
    });
    const installer = new DynamicAsdmInstaller();
    const confirm = vi.fn(async () => true);
    await installer.install(zip, root, 42, confirm);
    expect(confirm).toHaveBeenCalledWith(["asdm-design-review"], 1, [
      "/review 已占用，改用 /asdm-design-review",
    ], false);
    expect(existsSync(path.join(root, legacyRoot))).toBe(false);
    expect(readFileSync(path.join(root, source), "utf8")).toBe("Original");

    const upgraded = project();
    await new AsdmInstaller().install(zip, upgraded, 42);
    await installer.migrate(upgraded, async () => true);
    expect(existsSync(path.join(upgraded, legacyRoot))).toBe(true);
    await installer.install(zip, upgraded, 42, async () => true);
    expect(existsSync(path.join(upgraded, legacyRoot))).toBe(false);
  });

  it("does not write anything after cancellation or unsupported action syntax", async () => {
    const root = project();
    const installer = new AsdmInstaller();
    await expect(installer.install(archive({ [source]: "review" }), root, 42, async () => false)).resolves.toBeUndefined();
    await expect(installer.install(archive({ [source]: "!`echo hi`" }), root, 42)).rejects.toThrow("无法安全转换");
    expect(await fs.readdir(root)).toEqual([]);
  });
});
