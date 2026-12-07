import { createHash, randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { readSafeZip } from "../skills/SafeZip";
import { OPEN_CODE_PLATFORM } from "../host/OpenCodeTarget";
import { archiveResources, type ChatMessage, type OsType, type Session } from "../shared/messages";
import { validateServiceBaseUrl } from "./ServiceUrl";

const TOKEN_KEY = "yantuOpenCode.refreshToken";
const TokenSchema = z.object({ accessToken: z.string(), refreshToken: z.string().optional() }).passthrough();
const DeviceSchema = z.object({ deviceCode: z.string(), userCode: z.string(), verificationUri: z.string().url(), expiresIn: z.number().positive(), pollInterval: z.number().positive().optional().default(3) }).passthrough();
const RunSchema = z.object({ runKey: z.string(), status: z.string().optional(), platform: z.string().optional(), osType: z.string().optional() }).passthrough();

export interface PlatformClientOptions {
  apiBaseUrl: () => string;
  secrets: {
    get(key: string): PromiseLike<string | undefined>;
    store(key: string, value: string): PromiseLike<void>;
    delete(key: string): PromiseLike<void>;
  };
  clientName?: string;
}
export interface SessionDetail {
  messages: ChatMessage[];
  latestRun?: { runKey: string; status: string };
  recommendations: unknown[];
}
export interface DeviceLogin { userCode: string; verificationUriComplete: string; poll: () => Promise<void>; cancel: () => void; }
export interface SkillUpdateResult { skillKey: string; displayName?: string; latestVersionId: number; latestVersion: string; }

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export class PlatformClient {
  private accessToken?: string;
  private authEpoch = 0;
  private refreshPending?: Promise<void>;
  constructor(private readonly options: PlatformClientOptions) {}

  async restore(): Promise<boolean> {
    this.baseUrl();
    if (this.accessToken) return true;
    const epoch = this.authEpoch;
    const refreshToken = await this.options.secrets.get(TOKEN_KEY);
    if (!refreshToken || epoch !== this.authEpoch) return false;
    try { await this.refresh(refreshToken); return true; }
    catch (error) {
      if (!(error instanceof HttpError) || ![401, 403].includes(error.status)) throw error;
      if (epoch === this.authEpoch) await this.options.secrets.delete(TOKEN_KEY);
      return false;
    }
  }

  async beginDeviceLogin(): Promise<DeviceLogin> {
    const epoch = this.authEpoch;
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const device = DeviceSchema.parse(await this.requestRaw("/auth/ide/authorizations", { method: "POST", body: JSON.stringify({ clientName: this.options.clientName ?? "OpenCode / 研枢·研发助手", codeChallenge: challenge, codeChallengeMethod: "S256" }), signal: AbortSignal.timeout(12000) }));
    const controller = new AbortController(); const verification = new URL(device.verificationUri); verification.search = ""; verification.searchParams.set("user_code", device.userCode);
    return {
      userCode: device.userCode,
      verificationUriComplete: verification.toString(),
      cancel: () => controller.abort(),
      poll: async () => {
        const deadline = Date.now() + device.expiresIn * 1000;
        while (Date.now() < deadline) {
          if (controller.signal.aborted) throw abortError();
          const polling = new AbortController();
          const cancel = () => polling.abort();
          controller.signal.addEventListener("abort", cancel, { once: true });
          const timeout = setTimeout(() => polling.abort(), Math.max(0, Math.min(15000, deadline - Date.now())));
          let response: Response;
          try {
            response = await fetch(this.url("/auth/ide/token"), {
              ...this.jsonInit("POST", { deviceCode: device.deviceCode, codeVerifier: verifier }),
              redirect: "error", signal: polling.signal,
            });
          } catch (error) {
            if (controller.signal.aborted) throw abortError();
            if (polling.signal.aborted) throw new Error(Date.now() >= deadline ? "登录授权已过期，请重试" : "登录服务响应超时，请重试");
            throw error;
          } finally {
            clearTimeout(timeout);
            controller.signal.removeEventListener("abort", cancel);
          }
          if (response.status === 202 || response.status === 428) {
            await response.body?.cancel();
            await delay(Math.max(0, Math.min(deadline - Date.now(), device.pollInterval * 1000)), controller.signal);
            continue;
          }
          if (!response.ok) throw await toHttpError(response);
          const tokens = TokenSchema.parse(await response.json());
          if (controller.signal.aborted || epoch !== this.authEpoch) throw abortError();
          this.authEpoch++;
          this.refreshPending = undefined;
          await this.acceptTokens(tokens);
          return;
        }
        throw new Error("登录授权已过期，请重试");
      },
    };
  }

  async logout(): Promise<void> {
    this.invalidate();
    const refreshToken = await this.options.secrets.get(TOKEN_KEY);
    await this.options.secrets.delete(TOKEN_KEY);
    if (refreshToken) {
      try { await this.requestRaw("/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken }) }); } catch { /* local logout still succeeds */ }
    }
  }

  invalidate(): void {
    this.authEpoch++;
    this.accessToken = undefined;
    this.refreshPending = undefined;
  }

  async sessions(): Promise<Session[]> {
    const value = await this.request("/agent/sessions");
    const records = Array.isArray(value) ? value : readArray(value, "content", "items", "records");
    return records.map(normalizeSession).filter((item): item is Session => item !== null);
  }

  async session(sessionKey: string): Promise<SessionDetail> {
    const value = asRecord(await this.request(`/agent/sessions/${encodeURIComponent(sessionKey)}`));
    const messages = readArray(value, "messages").map(normalizeMessage).filter((item): item is NonNullable<ReturnType<typeof normalizeMessage>> => item !== null);
    const latest = asRecord(value.latestRun); const latestRun = typeof latest.runKey === "string" && typeof latest.status === "string" ? { runKey: latest.runKey, status: latest.status } : undefined;
    const latestRecommendation = asRecord(value.latestRecommendation); const fromLatest = readArray(latestRecommendation, "items").map(item => ({ ...asRecord(item), runKey: latestRun?.runKey }));
    const fromMessages = readArray(value, "messages").flatMap(message => { const row = asRecord(message); const runKey = typeof row.runKey === "string" ? row.runKey : undefined; return readArray(row.recommendation, "items").map(item => ({ ...asRecord(item), runKey })); });
    return { messages, latestRun, recommendations: fromMessages.length ? fromMessages : fromLatest };
  }

  async createSession(osType: OsType): Promise<Session> {
    const value = await this.request("/agent/sessions", { method: "POST", body: JSON.stringify({ profileKey: "skill-advisor", context: { platform: OPEN_CODE_PLATFORM, osType } }) });
    const session = normalizeSession(asRecord(value).session ?? value);
    if (!session) throw new Error("平台返回了无效的会话");
    return session;
  }

  async deleteSession(sessionKey: string): Promise<void> { await this.request(`/agent/sessions/${encodeURIComponent(sessionKey)}`, { method: "DELETE" }); }

  async sendMessage(sessionKey: string, content: string, osType: OsType): Promise<z.infer<typeof RunSchema>> {
    return RunSchema.parse(await this.request(`/agent/sessions/${encodeURIComponent(sessionKey)}/messages`, { method: "POST", body: JSON.stringify({ content, context: { platform: OPEN_CODE_PLATFORM, osType } }) }));
  }

  async cancelRun(runKey: string): Promise<void> { await this.authorizedFetch(`/agent/runs/${encodeURIComponent(runKey)}:cancel`, { method: "POST" }); }
  async downloadResourceWikis(runKey: string, itemIds: string[]): Promise<Buffer> {
    const response = await this.authorizedFetch(`/agent/runs/${encodeURIComponent(runKey)}/wiki-downloads`, {
      method: "POST", body: JSON.stringify({ itemIds }), signal: AbortSignal.timeout(120000),
    });
    const bytes = await zipDownload(response);
    const entries = readSafeZip(bytes).filter(entry => !entry.directory);
    if (entries.length !== itemIds.length || entries.some(entry => !entry.name.toLowerCase().endsWith(".md"))) {
      throw new Error("Wiki ZIP 中文档数量或格式不匹配");
    }
    return bytes;
  }

  async downloadResourceArchive(runKey: string, itemId: string, format: "md" | "zip"): Promise<Buffer> {
    const response = await this.authorizedFetch(
      `/agent/runs/${encodeURIComponent(runKey)}/resource-downloads/${encodeURIComponent(itemId)}`,
      { signal: AbortSignal.timeout(120000) },
    );
    return format === "zip" ? zipDownload(response) : markdownDownload(response);
  }

  async downloadWikiDocuments(documentIds: number[]): Promise<Buffer> {
    const response = await this.authorizedFetch("/wiki/documents:download", {
      method: "POST", body: JSON.stringify({ documentIds }), signal: AbortSignal.timeout(60000),
    });
    const bytes = await boundedDownload(response, 100 * 1024 * 1024);
    const documents = readSafeZip(bytes).filter(entry => !entry.directory);
    if (documents.length !== documentIds.length || documents.some(entry => !entry.name.endsWith(".md"))) {
      throw new Error("Wiki ZIP 中文档数量或格式不匹配");
    }
    return bytes;
  }
  async downloadWikiDocument(documentId: number): Promise<Buffer> {
    const response = await this.authorizedFetch(`/wiki/documents/${documentId}/download`, { signal: AbortSignal.timeout(60000) });
    return markdownDownload(response);
  }
  async asdmToolMetadata(assetId: number): Promise<{ filename: string; wikiTitle?: string }> {
    const value = asRecord(await this.request(`/asdm-tool-assets/${assetId}`));
    if (typeof value.filename !== "string" || !value.filename.trim()) throw new Error("工具包文件名响应无效");
    return { filename: value.filename, wikiTitle: typeof value.wikiTitle === "string" ? value.wikiTitle : undefined };
  }
  async downloadAsdmTool(assetId: number): Promise<Buffer> {
    const response = await this.authorizedFetch(`/asdm-tool-assets/${assetId}/download`, { signal: AbortSignal.timeout(120000) });
    return zipDownload(response);
  }
  async wikiDocumentMetadata(documentId: number): Promise<{ id: number; title: string }> {
    const value = asRecord(await this.request(`/wiki/documents/${documentId}/metadata`));
    if (value.id !== documentId || typeof value.title !== "string") throw new Error("文档名称响应无效");
    return { id: documentId, title: value.title };
  }
  async createBundle(runKey: string, osType: OsType, skillKeys: string[]): Promise<Record<string, unknown>> {
    return asRecord(await this.request(`/agent/runs/${encodeURIComponent(runKey)}/bundle`, { method: "POST", body: JSON.stringify({ platform: OPEN_CODE_PLATFORM, osType, skillKeys }) }));
  }
  async checkSkillUpdates(osType: OsType, skillKeys: string[]): Promise<SkillUpdateResult[]> {
    const value = asRecord(await this.request("/skill-updates:check", { method: "POST", body: JSON.stringify({ platform: OPEN_CODE_PLATFORM, osType, skillKeys }) }));
    return readArray(value, "items").map(item => { const row = asRecord(item); return { skillKey: String(row.skillKey ?? ""), displayName: typeof row.displayName === "string" ? row.displayName : undefined, latestVersionId: Number(row.latestVersionId), latestVersion: String(row.latestVersion ?? "") }; }).filter(item => item.skillKey && Number.isFinite(item.latestVersionId) && item.latestVersion);
  }
  async createSkillUpdateBundle(osType: OsType, rootVersionIds: number[]): Promise<Record<string, unknown>> {
    return asRecord(await this.request("/bundles", { method: "POST", body: JSON.stringify({ platform: OPEN_CODE_PLATFORM, osType, rootVersionIds, includeDependencies: true }) }));
  }
  async downloadBundle(id: string | number): Promise<Buffer> {
    const response = await this.authorizedFetch(`/bundles/${encodeURIComponent(String(id))}/download`, { signal: AbortSignal.timeout(120000) });
    return zipDownload(response);
  }
  async telemetryAccount(): Promise<string> {
    await this.authorizationHeader();
    return this.tokenSubject();
  }

  private tokenSubject(): string {
    const payload = this.accessToken?.split(".")[1] ?? "";
    try {
      const { sub } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (typeof sub === "string" && /^\d+$/.test(sub)) return sub;
    } catch { /* invalid token */ }
    throw new HttpError(401, "无法识别遥测账号");
  }

  async postTelemetry(account: string, route: "generations" | "skill-usage-events" | "command-usage-events",
    body: object, signal: AbortSignal): Promise<void> {
    const response = await this.authorizedFetch(`/telemetry/${route}`, { ...this.jsonInit("POST", body), signal }, account);
    await response.body?.cancel();
  }

  async authorizationHeader(): Promise<Record<string, string>> {
    this.baseUrl();
    if (!this.accessToken && !(await this.restore())) throw new HttpError(401, "未登录");
    return { Authorization: `Bearer ${this.accessToken}` };
  }
  async refreshAuthorizationHeader(): Promise<Record<string, string>> {
    this.baseUrl();
    const refreshToken = await this.options.secrets.get(TOKEN_KEY);
    if (!refreshToken) throw new HttpError(401, "登录已失效");
    await this.refresh(refreshToken);
    return this.authorizationHeader();
  }
  runEventsUrl(runKey: string): string { return this.url(`/agent/runs/${encodeURIComponent(runKey)}/events`); }

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.authorizedFetch(path, init);
    if (response.status === 204) return undefined;
    return response.json();
  }
  private async authorizedFetch(path: string, init: RequestInit, expectedAccount?: string): Promise<Response> {
    if (!this.accessToken && !(await this.restore())) throw new HttpError(401, "未登录");
    const epoch = this.authEpoch;
    const tokenUsed = this.accessToken;
    if (expectedAccount && expectedAccount !== this.tokenSubject()) throw new HttpError(401, "遥测账号已变化");
    let response = await fetch(this.url(path), this.withAuth(init));
    if (response.status === 401) {
      if (epoch !== this.authEpoch) throw new HttpError(401, "登录状态已变化");
      if (tokenUsed === this.accessToken) {
        const token = await this.options.secrets.get(TOKEN_KEY);
        if (!token || epoch !== this.authEpoch) throw await toHttpError(response);
        await response.body?.cancel();
        await this.refresh(token);
      } else await response.body?.cancel();
      if (epoch !== this.authEpoch) throw new HttpError(401, "登录状态已变化");
      if (expectedAccount && expectedAccount !== this.tokenSubject()) throw new HttpError(401, "遥测账号已变化");
      response = await fetch(this.url(path), this.withAuth(init));
    }
    if (!response.ok) throw await toHttpError(response);
    return response;
  }
  private refresh(refreshToken: string): Promise<void> {
    if (this.refreshPending) return this.refreshPending;
    const epoch = this.authEpoch;
    const pending = (async () => {
      const tokens = TokenSchema.parse(await this.requestRaw("/auth/refresh", {
        method: "POST", body: JSON.stringify({ refreshToken }),
      }));
      if (epoch !== this.authEpoch) throw new HttpError(401, "登录状态已变化");
      await this.acceptTokens(tokens, refreshToken);
    })().finally(() => { if (this.refreshPending === pending) this.refreshPending = undefined; });
    this.refreshPending = pending;
    return pending;
  }
  private async acceptTokens(tokens: z.infer<typeof TokenSchema>, fallback?: string): Promise<void> {
    this.accessToken = tokens.accessToken;
    const refreshToken = tokens.refreshToken ?? fallback;
    if (refreshToken) await this.options.secrets.store(TOKEN_KEY, refreshToken);
  }
  private async requestRaw(path: string, init: RequestInit): Promise<unknown> {
    const response = await fetch(this.url(path), { ...this.jsonInit(init.method ?? "GET"), signal: AbortSignal.timeout(15000), ...init, redirect: "error", headers: { "Content-Type": "application/json", ...(init.headers ?? {}) } });
    if (!response.ok) throw await toHttpError(response);
    return response.status === 204 ? undefined : response.json();
  }
  private withAuth(init: RequestInit): RequestInit { return { signal: AbortSignal.timeout(30000), ...init, redirect: "error", headers: { "Content-Type": "application/json", ...(init.headers ?? {}), Authorization: `Bearer ${this.accessToken}` } }; }
  private jsonInit(method: string, body?: unknown): RequestInit { return { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }; }
  private baseUrl(): URL { return validateServiceBaseUrl(this.options.apiBaseUrl()); }
  private url(path: string): string { return `${this.baseUrl().toString().replace(/\/$/, "")}${path}`; }
}

function asRecord(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }
function readArray(value: unknown, ...keys: string[]): unknown[] { const record = asRecord(value); for (const key of keys) if (Array.isArray(record[key])) return record[key] as unknown[]; return []; }
function normalizeSession(value: unknown): Session | null { const r = asRecord(value); const key = r.sessionKey ?? r.key ?? r.id; if (typeof key !== "string") return null; return { ...r, sessionKey: key, title: typeof r.title === "string" ? r.title : "新对话", createdAt: typeof r.createdAt === "string" ? r.createdAt : undefined, updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : undefined } as Session; }
function normalizeMessage(value: unknown): ChatMessage | null { const r = asRecord(value); const id = r.messageKey ?? r.id ?? r.sequenceNo ?? r.sequence; const rawRole = r.role ?? r.senderType; const role = rawRole === "USER" || rawRole === "user" ? "user" : rawRole === "ASSISTANT" || rawRole === "assistant" ? "assistant" : null; const content = r.content ?? r.text; if ((typeof id !== "string" && postsafe(id) === undefined) || !role || typeof content !== "string") return null; return { id: typeof id === "string" ? id : String(id), role, content, runKey: typeof r.runKey === "string" ? r.runKey : undefined, createdAt: typeof r.createdAt === "string" ? r.createdAt : undefined, archiveResources: archiveResources(r.resourceDelivery) }; }
function postsafe(value: unknown): string | undefined { return typeof value === "number" ? String(value) : undefined; }
async function toHttpError(response: Response): Promise<HttpError> { let message = `${response.status} ${response.statusText}`; try { const body = asRecord(await response.json()); message = platformError(body.code ?? body.errorCode) ?? String(body.message ?? body.error ?? message); } catch { /* use status */ } return new HttpError(response.status, message); }
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const cancel = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}
function abortError(): Error { const error = new Error("登录已取消"); error.name = "AbortError"; return error; }


export function platformError(code: unknown): string | undefined {
  if (code === "AGENT_BUNDLE_CONTEXT_MISMATCH") return "请在 OpenCode 中重新提问，获取可安装的 Skill 推荐";
  if (code === "PLATFORM_NOT_AVAILABLE") return "研枢平台尚未启用 OpenCode 或暂不可用";
  if (code === "BUNDLE_ARTIFACT_NOT_FOUND") return "该 Skill 暂无适用于 OpenCode 的可用产物";
}

async function markdownDownload(response: Response): Promise<Buffer> {
  if (!/^text\/(?:markdown|plain)(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new Error("Wiki 下载没有返回 Markdown");
  }
  const bytes = await boundedDownload(response, 50 * 1024 * 1024);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (/^\s*(?:<!doctype html|<html[\s>])/i.test(text)) throw new Error("Wiki 下载返回了 HTML 页面");
  return bytes;
}

async function zipDownload(response: Response): Promise<Buffer> {
  const bytes = await boundedDownload(response, 250 * 1024 * 1024);
  if (bytes.length < 4 || bytes.readUInt32LE() !== 0x04034b50) throw new Error("下载未返回有效 ZIP");
  return bytes;
}

async function boundedDownload(response: Response, limit: number): Promise<Buffer> {
  const body = response.body;
  if (!body) throw new Error("下载响应为空");
  if (Number(response.headers.get("content-length")) > limit) {
    await body.cancel();
    throw new Error("下载文件超过体积上限");
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("下载文件超过体积上限");
      chunks.push(value);
    }
    if (!size) throw new Error("下载响应为空");
    return Buffer.concat(chunks, size);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
