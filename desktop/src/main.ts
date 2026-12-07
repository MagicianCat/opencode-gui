import type { Plugin } from "@opencode/plugin/gui";
import { app, dialog, safeStorage, shell } from "electron";
import { z } from "zod/v4";
import { Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { withWriteLock } from "../../src/host/ResourceLock";
import { YantuController } from "../../src/application/YantuController";
import { PlatformClient } from "../../src/platform/PlatformClient";
import { validateServiceBaseUrl } from "../../src/platform/ServiceUrl";
import { parseWebviewMessage, type HostMessage } from "../../src/shared/messages";
import { Bridge, Settings, maxDispatch, maxSnapshot } from "./contract";
import { startTelemetry } from "./telemetry/runtime";
import { AsdmRpc } from "./asdm/rpc";
import localDefaults from "../../config/environments/local.json";
import serverDefaults from "../../config/environments/server.json";

const asdmStatus = z.object({
  protocolVersion: z.literal(2), directory: z.string(), manifestVersion: z.number(), registration: z.string(), errorCode: z.string().optional(),
  externalCommands: z.array(z.string()),
  actions: z.array(z.object({ actionPath: z.string(), preferred: z.string(), reason: z.string() })).max(2000),
});

const permittedOrigins = new Set([...Object.values(localDefaults), ...Object.values(serverDefaults)].map(value => new URL(value).origin));
const locationKey = (serverId: string, sessionId: string) => `${serverId}\n${sessionId}`;

function platformUrl(value: string, api = false): URL {
  if (value.length > 2048) throw new Error("平台地址过长");
  const url = validateServiceBaseUrl(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!loopback && !permittedOrigins.has(url.origin)) || url.search || (api && !/\/api\/v1\/?$/.test(url.pathname))) {
    throw new Error("请使用已批准的平台地址，API 地址需以 /api/v1 结尾");
  }
  return url;
}

function canEncrypt(): boolean {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || !["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend()));
}

function snapshot(message: HostMessage): string {
  const json = JSON.stringify(message);
  if (json.length <= maxSnapshot) return json;
  if (message.type !== "state") return "";
  const compact = { ...message, messages: message.messages.slice(-12).map(row => ({ ...row, content: row.content.slice(-30_000) })),
    recommendations: message.recommendations.slice(-80), sessions: message.sessions.slice(0, 80), error: "历史过长，仅显示近期内容。" };
  const encoded = JSON.stringify(compact);
  return encoded.length <= maxSnapshot ? encoded : JSON.stringify({ ...compact, messages: [], recommendations: [], sessions: [] });
}

export const main: Plugin.MainSetup = ctx => {
  const defaults = process.platform === "win32" ? serverDefaults : localDefaults;
  const config = ctx.storage.store("platform", { schema: Settings, initial: defaults });
  const windows = new Map<number, { bind: string; instance: string; controller: YantuController; snapshot: string }>();
  const revisions = new Map<number, number>();
  let client = makeClient();
  let loginWindow: number | undefined;
  const telemetry = startTelemetry(path.join(app.getPath("userData"), "yantu-telemetry"), ctx.app.version,
    () => ({ client, apiBaseUrl: config.value.apiBaseUrl }));

  function makeClient(): PlatformClient {
    const api = platformUrl(config.value.apiBaseUrl, true);
    const origin = createHash("sha256").update(api.origin).digest("hex");
    const encrypted = ctx.storage.store(`credential:${origin}`, { schema: Schema.String, initial: "" });
    let memory: string | undefined;
    return new PlatformClient({
      apiBaseUrl: () => api.toString(),
      clientName: "OpenCode Desktop / 研枢·研发助手",
      secrets: {
        async get() { return memory ?? (encrypted.value && canEncrypt() ? safeStorage.decryptString(Buffer.from(encrypted.value, "base64")) : undefined); },
        async store(_key, token) {
          memory = token;
          if (canEncrypt()) encrypted.set(safeStorage.encryptString(token).toString("base64"));
        },
        async delete() { memory = undefined; encrypted.set(""); },
      },
    });
  }

  function clear(window: number) {
    windows.get(window)?.controller.dispose();
    windows.delete(window);
    revisions.set(window, (revisions.get(window) ?? 0) + 1);
  }

  async function confirm(window: number, title: string, detail: string | undefined, action: string) {
    const parent = ctx.windows.get(window);
    if (!parent || parent.isDestroyed()) return false;
    const answer = await dialog.showMessageBox(parent, {
      type: "question", message: title, detail, buttons: ["取消", action], defaultId: 0, cancelId: 0,
    });
    return answer.response === 1;
  }

  const provider = ctx.provide(Bridge, {
    state: window => typeof window === "number" ? windows.get(window)?.snapshot ?? "" : "",
    async bind({ serverId, sessionId, instance }, caller) {
      const window = caller.window;
      if (serverId.length > 1024 || !/^[\w-]{1,160}$/.test(sessionId) || !ctx.windows.get(window)) throw new Error("无效的 OpenCode 会话");
      const bind = locationKey(serverId, sessionId);
      if (!/^[a-f0-9-]{36}$/.test(instance)) throw new Error("无效的面板实例");
      clear(window);
      const revision = revisions.get(window);
      let project: string | undefined;
      if (serverId === "sidecar" && ctx.serverEndpoints.get(serverId)?.sameMachine) {
        try {
          const session = await ctx.client.session.get({ sessionID: sessionId }, { signal: caller.signal });
          const directory = session.location.directory;
          if (path.isAbsolute(directory)) {
            const canonical = await fs.realpath(directory);
            if (canonical !== path.parse(canonical).root && (await fs.stat(canonical)).isDirectory()) project = canonical;
          }
        } catch (error) {
          ctx.log.write("warn", "无法验证研枢·研发助手项目位置", {
            kind: error instanceof Error ? error.name : "UnknownError",
            code: error instanceof Error ? (error as NodeJS.ErrnoException).code ?? "" : "",
          });
        }
      }
      if (ctx.signal.aborted || caller.signal.aborted || revision !== revisions.get(window)) throw new Error("会话已切换");
      const root = project;
      const selection = ctx.storage.store(`session:${createHash("sha256").update(bind).digest("hex")}`, {
        schema: Schema.String, initial: "",
      });
      let sessionKey = selection.value;
      const controller = new YantuController(client, {
        post(message) {
          const entry = windows.get(window);
          if (!entry || entry.controller !== controller) return;
          const encoded = snapshot(message);
          if (encoded && message.type === "state") {
            entry.snapshot = encoded;
            provider.changed(window);
          } else if (encoded) provider.emit("message", encoded, window);
        },
        log: { info() {}, error() { ctx.log.write("warn", "研枢·研发助手操作失败"); } },
        getSession: () => sessionKey || undefined,
        async setSession(key) { sessionKey = key ?? ""; selection.set(sessionKey); },
        async asdmRegistry(refresh) {
          if (!root || revisions.get(window) !== revision || !ctx.serverEndpoints.get(serverId)?.sameMachine) {
            throw new Error("仅本机已验证项目支持 ASDM 命令");
          }
          const rpc = ctx.client.rpc(AsdmRpc);
          const options = { location: { directory: root }, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(8000)]) };
          let result: z.infer<typeof asdmStatus> | undefined;
          for (let attempt = 0; attempt < 4; attempt++) {
            try { result = asdmStatus.parse(await (refresh ? rpc.refresh({}, options) : rpc.status({}, options))); break; }
            catch {
              if (options.signal.aborted || revisions.get(window) !== revision) break;
              await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
            }
          }
          if (!result || result.protocolVersion !== 2 || result.directory !== root || revisions.get(window) !== revision) {
            throw new Error("无法连接 ASDM Server，请重启 OpenCode Desktop 后重试");
          }
          if (refresh && result.registration !== "ready") {
            ctx.log.write("warn", "ASDM 命令注册未就绪", { code: result.errorCode });
          }
          return result;
        },
        webBaseUrl: () => config.value.webBaseUrl,
        async openExternal(value) {
          const url = validateServiceBaseUrl(value);
          if (![platformUrl(config.value.apiBaseUrl, true).origin, platformUrl(config.value.webBaseUrl).origin].includes(url.origin)) {
            throw new Error("链接不属于已配置的研枢平台");
          }
          await shell.openExternal(url.toString());
        },
        confirm: (title, detail, action) => confirm(window, title, detail, action),
        async choose(items, title) {
          const parent = ctx.windows.get(window);
          if (!parent || parent.isDestroyed()) return;
          const answer = await dialog.showMessageBox(parent, {
            type: "question", message: title, detail: items.map(item => `${item.label}：${item.description}`).join("\n"),
            buttons: ["取消", ...items.map(item => item.value === "global" ? "本机全局" : item.label)],
            defaultId: 0, cancelId: 0,
          });
          return items[answer.response - 1];
        },
        projectRoot: () => root,
        async chooseProjectRoot() { return root; },
        async saveFile(filename, extension) {
          const parent = ctx.windows.get(window);
          if (!parent || parent.isDestroyed()) return;
          const result = await dialog.showSaveDialog(parent, {
            defaultPath: path.join(app.getPath("downloads"), filename),
            filters: [{ name: extension === "md" ? "Markdown" : "ZIP", extensions: [extension] }],
          });
          return result.canceled ? undefined : result.filePath;
        },
        async writeFile(file, bytes) {
          if (revisions.get(window) !== revision) throw new Error("当前会话已切换");
          const stage = path.join(path.dirname(file), `.yantu-wiki-${randomUUID()}`);
          try {
            await fs.writeFile(stage, bytes, { flag: "wx", mode: 0o600 });
            if (revisions.get(window) !== revision) throw new Error("当前会话已切换");
            await fs.rename(stage, file);
          } finally { await fs.rm(stage, { force: true }); }
        },
        async withWriteLock(directory, operation) {
          if (revisions.get(window) !== revision || ctx.signal.aborted) throw new Error("当前会话已切换");
          if (root && directory === root) {
            const live = await ctx.client.session.get({ sessionID: sessionId }, { signal: ctx.signal });
            if (!ctx.serverEndpoints.get(serverId)?.sameMachine ||
                await fs.realpath(live.location.directory) !== root ||
                revisions.get(window) !== revision) throw new Error("项目位置已变化");
          }
          return withWriteLock(directory, operation);
        },
      });
      windows.set(window, { bind, instance, controller, snapshot: "" });
      provider.changed(window);
      return !!root;
    },
    unbind(instance, caller) {
      if (windows.get(caller.window)?.instance !== instance) return;
      clear(caller.window);
      provider.changed(caller.window);
    },
    async dispatch(raw, caller) {
      if (raw.length > maxDispatch) return;
      let data: unknown;
      try { data = JSON.parse(raw); } catch { return; }
      if (!data || typeof data !== "object" || !("message" in data) || !("instance" in data)) return;
      const message = parseWebviewMessage(data.message);
      const entry = windows.get(caller.window);
      if (!entry || entry.instance !== data.instance || !message) return;
      if (message.type === "login") {
        if (loginWindow !== undefined) return;
        loginWindow = caller.window;
        const resume = telemetry.pauseForAccountChange();
        try { await entry.controller.dispatch(message); }
        finally { loginWindow = undefined; resume(); }
        for (const [window, other] of windows) if (window !== caller.window) void other.controller.dispatch({ type: "refresh" });
      } else if (message.type === "logout") {
        const resume = telemetry.pauseForAccountChange();
        try {
          for (const window of [...windows.keys()]) if (window !== caller.window) clear(window);
          await entry.controller.dispatch(message);
        } finally { resume(); }
        provider.emit("configurationChanged", true);
      } else await entry.controller.dispatch(message);
    },
    settings: () => ({ values: config.value, defaults, secure: canEncrypt(), host: ctx.app.version }),
    async configure(input, caller) {
      const next = { apiBaseUrl: platformUrl(input.apiBaseUrl, true).toString().replace(/\/$/, ""),
        webBaseUrl: platformUrl(input.webBaseUrl).toString() };
      if (next.apiBaseUrl === config.value.apiBaseUrl && next.webBaseUrl === config.value.webBaseUrl) return;
      if (!await confirm(caller.window, "更改研枢地址？", Object.values(next).join("\n"), "保存")) return;
      for (const window of [...windows.keys()]) clear(window);
      const resume = telemetry.pauseForAccountChange();
      try {
        client.invalidate();
        config.set(next);
        client = makeClient();
      } finally { resume(); }
      provider.emit("configurationChanged", true);
    },
  });
  ctx.windows.on("close", window => { clear(window.id); revisions.delete(window.id); });
  ctx.onCleanup(() => {
    telemetry.dispose();
    client.invalidate();
    for (const window of [...windows.keys()]) clear(window);
  });
};
