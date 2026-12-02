import { expect, test } from "@playwright/test";

test("renders login and authenticated chat vertical slice", async ({ page }) => {
  await page.addInitScript(() => {
    const sent: unknown[] = [];
    Object.assign(window, { __sent: sent, acquireVsCodeApi: () => ({ postMessage: (message: unknown) => sent.push(message) }) });
  });
  await page.goto("/src/webview/index.html");
  await expect(page.getByText("连接研发助手平台")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new MessageEvent("message", { data: { type: "state", authenticated: true, osType: "MACOS", sessions: [], messages: [{ id: "1", role: "assistant", content: "欢迎使用 **研途助手**" }], tools: [{ callId: "1", name: "工具调用", status: "completed" }], recommendations: [{ skillKey: "springboot-tdd", name: "Spring Boot TDD", version: "1.0.0", status: "missing", reason: "适合当前项目" }], running: false, connection: "closed", currentRunKey: "run-1" } })));
  await expect(page.getByText("工具调用")).toHaveCount(0);
  await page.getByRole("button", { name: /推荐 Skill/ }).click();
  await expect(page.getByText("Spring Boot TDD")).toBeVisible();
  await expect(page.getByText("未安装")).toBeVisible();
  await page.getByPlaceholder("向研途助手提问…").fill("推荐测试 Skill");
  await page.getByRole("button", { name: "发送" }).click();
  const sent = await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent);
  expect(sent).toContainEqual({ type: "send-message", content: "推荐测试 Skill" });
});

test("does not send Enter while an IME composition is active", async ({ page }) => {
  await page.addInitScript(() => {
    const sent: unknown[] = [];
    Object.assign(window, { __sent: sent, acquireVsCodeApi: () => ({ postMessage: (message: unknown) => sent.push(message) }) });
  });
  await page.goto("/src/webview/index.html");
  await page.evaluate(() => window.dispatchEvent(new MessageEvent("message", { data: { type: "state", authenticated: true, osType: "MACOS", sessions: [], messages: [], recommendations: [], running: false, connection: "closed" } })));
  const input = page.getByPlaceholder("向研途助手提问…");
  await input.fill("skill");
  await input.evaluate(element => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(event, "isComposing", { value: true });
    element.dispatchEvent(event);
  });
  expect(await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent)).not.toContainEqual({ type: "send-message", content: "skill" });
  await expect(input).toHaveValue("skill");
  await input.press("Enter");
  expect(await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent)).toContainEqual({ type: "send-message", content: "skill" });
});

test("restores Markdown formatting inside a host with a CSS reset", async ({ page }) => {
  await page.goto("/src/webview/index.html");
  await page.addStyleTag({ content: `
    :where(p, h2, ul, ol, li, blockquote, pre) { margin: 0; padding: 0; }
    :where(h2, strong) { font-size: inherit; font-weight: inherit; }
    :where(ul, ol) { list-style: none; }
    :where(a) { color: inherit; text-decoration: none; }
  ` });
  await page.evaluate(() => window.dispatchEvent(new MessageEvent("message", { data: {
    type: "state", authenticated: true, osType: "MACOS", sessions: [], recommendations: [],
    running: false, connection: "closed", messages: [{
      id: "markdown", role: "assistant",
      content: "## 维护安排\n\n**影响范围**\n\n- 云产品服务\n- 数据库服务\n\n1. 核实状态\n2. 查看结果\n\n[打开文档](https://example.com/doc)\n\n> 请留意通知\n\n```txt\nmaintenance\n```\n\n| 项目 | 状态 |\n| --- | --- |\n| 系统 | 维护中 |",
    }],
  } })));
  const answer = page.locator(".message.assistant .content");
  await expect(answer.getByRole("heading", { name: "维护安排" })).toHaveCSS("font-weight", "650");
  await expect(answer.locator("ul")).toHaveCSS("list-style-type", "disc");
  await expect(answer.locator("ol")).toHaveCSS("list-style-type", "decimal");
  await expect(answer.getByRole("link", { name: "打开文档" })).toHaveCSS("text-decoration-line", "underline");
  await expect(answer.locator("blockquote")).toHaveCSS("border-inline-start-width", "3px");
  await expect(answer.locator("pre")).toHaveCSS("white-space", "pre");
  await expect(answer.getByRole("table")).toBeVisible();
});
