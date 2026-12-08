import * as path from "node:path";
import { applyEdits, modify, parseTree, getNodeValue, type ParseError } from "jsonc-parser";
import { commitAsdm, readTarget, requireAsdmIdle, type AsdmChanges } from "./AsdmFiles";
import { readSafeZip } from "./SafeZip";

const rulesDirectory = ".opencode/yantu-rules";

export async function installOpenCodeRules(archive: Buffer, root: string,
  confirm: (count: number, overwrites: readonly string[]) => Promise<boolean>): Promise<number | undefined> {
  await requireAsdmIdle(root);
  const entries = readSafeZip(archive).filter(entry => !entry.directory &&
    !entry.name.startsWith("__MACOSX/") && /\.(?:mdc|md)$/i.test(entry.name));
  const prefixes = new Set(entries.flatMap(entry => {
    const parts = entry.name.split("/");
    const index = parts.indexOf("rules");
    return index < 0 ? [] : [parts.slice(0, index + 1).join("/") + "/"];
  }));
  if (prefixes.size > 1) throw new Error("规约包包含多个 rules 目录");
  const prefix = [...prefixes][0] ?? "";
  const files = new Map<string, Buffer>();
  const normalized = new Set<string>();
  for (const entry of entries) {
    if (!entry.name.startsWith(prefix)) continue;
    const relative = entry.name.slice(prefix.length).replace(/\.(mdc|md)$/i, ".md");
    const key = relative.normalize("NFC").toLowerCase();
    if (normalized.has(key) || relative.split("/").some(part => !part || part === "." || part === ".." ||
        /[\\:*?"<>|\[\]{}#\x00-\x1f]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new Error(`规约包包含无效或重复路径：${relative}`);
    }
    normalized.add(key);
    const original = new TextDecoder("utf-8", { fatal: true }).decode(entry.data);
    const text = original.replace(/^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, "");
    if (!text.trim()) throw new Error(`规约文件没有正文：${relative}`);
    files.set(path.posix.join(rulesDirectory, relative), Buffer.from(text));
  }
  if (!files.size) throw new Error("规约包没有可安装的 Markdown 规约");

  const changes: AsdmChanges = new Map();
  const overwrites: string[] = [];
  for (const [file, after] of files) {
    const before = await readTarget(root, file);
    if (before?.equals(after)) continue;
    if (before) overwrites.push(file);
    changes.set(file, { before, after });
  }
  const configs = await Promise.all(["opencode.json", "opencode.jsonc"].map(file => readTarget(root, file)));
  const configName = configs[1] || !configs[0] ? "opencode.jsonc" : "opencode.json";
  const before = configs[1] ?? configs[0];
  const original = before?.toString("utf8") ?? "{}\n";
  const errors: ParseError[] = [];
  const tree = parseTree(original, errors, { allowTrailingComma: configName.endsWith(".jsonc") });
  if (errors.length || tree?.type !== "object") throw new Error(`${configName} 格式无效，请修复后重试`);
  const instructionNodes = tree.children?.filter(node => node.children?.[0].value === "instructions") ?? [];
  if (instructionNodes.length > 1) throw new Error(`${configName} 包含重复的 instructions 字段`);
  const instructions: unknown = instructionNodes.length ? getNodeValue(instructionNodes[0].children![1]) : [];
  if (!Array.isArray(instructions) || instructions.some(item => typeof item !== "string")) {
    throw new Error(`${configName} 的 instructions 必须是字符串数组`);
  }
  const added = [...files.keys()].filter(file => !instructions.includes(file) && !instructions.includes("./" + file));
  if (added.length) {
    const options = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: original.includes("\r\n") ? "\r\n" : "\n" } };
    const updated = instructionNodes.length ? added.reduce((config, file) =>
      applyEdits(config, modify(config, ["instructions", -1], file, options)), original)
      : applyEdits(original, modify(original, ["instructions"], added, options));
    changes.set(configName, { before, after: Buffer.from(updated) });
  }
  if (!changes.size) return files.size;
  if (!await confirm(files.size, overwrites)) return;
  await commitAsdm(root, changes);
  return files.size;
}
