export function validSkillKey(key: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) && key.length <= 64;
}

export function skillMetadata(markdown: string): { name?: string; description?: string } {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
  if (!block) return {};
  const value = (key: string) => {
    const match = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(block);
    const raw = match?.[1]?.trim() ?? "";
    if (!raw || /^(?:null|~|#.*)$/.test(raw)) return undefined;
    if (/^[|>][+-]?(?:\d)?$/.test(raw)) {
      return block.slice(match!.index + match![0].length).match(/^\r?\n[ \t]+([^\r\n]+)/)?.[1]?.trim();
    }
    const text = raw.replace(/\s+#.*$/, "").trim();
    return text.replace(/^(["'])(.*)\1$/, "$2").trim() || undefined;
  };
  return { name: value("name"), description: value("description") };
}
