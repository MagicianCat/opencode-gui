export function renderAsdmCommand(toolset: string, action: string, bytes: Buffer): Buffer {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n");
  const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  const body = text.slice(frontmatter?.[0].length ?? 0).trim();
  // OpenCode interpolates these tokens before sending the prompt.
  if (!body || (!frontmatter && text.startsWith("---\n")) || /!`[^\x60]*`|\$\d+\b|\$ARGUMENTS\b|(?:^|\s)@(?:\.?\.?\/|[\w.-]+\/)/m.test(body)) {
    throw new Error(`ASDM action 无法安全转换：${toolset}/${action}`);
  }
  const description = `ASDM · ${toolset} / ${action}`;
  return Buffer.from(`---\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n\n调用参数：$ARGUMENTS\n`);
}
