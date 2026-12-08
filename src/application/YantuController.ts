import { installOpenCodeRules } from "../skills/OpenCodeRulesInstaller";
import * as path from "node:path";
import * as os from "node:os";
import { existsSync, lstatSync, promises as fs } from "node:fs";
import { PlatformClient, platformError, type DeviceLogin } from "../platform/PlatformClient";
import { ServiceUrlValidationError, validateServiceBaseUrl } from "../platform/ServiceUrl";
import { SseClient, type SseEvent } from "../transport/SseClient";
import { archiveResources, parseWebviewMessage, type ChatMessage, type HostMessage, type OsType, type Recommendation, type Session, type SkillUpdate, type WebviewMessage } from "../shared/messages";
import { addInstallStatus, compareVersions, scanPlatformSkills, scanSkills, type PlatformSkill } from "../skills/SkillScanner";
import { parseBundleDescriptor, SkillInstaller } from "../skills/SkillInstaller";
import { DynamicAsdmInstaller } from "../skills/DynamicAsdmInstaller";
import { AsdmInstaller } from "../skills/AsdmInstaller";
import { skillDirectory, realDirectory } from "../host/OpenCodePaths";
import { detectOs, OPEN_CODE_PLATFORM } from "../host/OpenCodeTarget";
import { skillFingerprint } from "../skills/SkillFingerprint";
import { validSkillKey } from "../skills/OpenCodeSkill";
import type { HostPorts } from "./HostPorts";
import { SerialTaskQueue } from "../utils/SerialTaskQueue";

interface ViewState { authenticated: boolean; loginPending?: boolean; userCode?: string; osType: OsType; sessions: Session[]; currentSessionKey?: string; currentRunKey?: string; messages: ChatMessage[]; recommendations: Recommendation[]; asdmRegistration?: "ready" | "migration" | "pending" | "conflict"; asdmAssets?: Record<string, "installed" | "partial" | "conflict">; operation?: string; cancelled?: boolean; skillUpdates: SkillUpdate[]; updatesChecking: boolean; updatesInstalling: boolean; updateError?: string; running: boolean; connection: "idle" | "connecting" | "connected" | "reconnecting" | "closed"; error?: string; }
interface UpdateCandidate extends SkillUpdate { versionIds: number[]; targets: Array<{ directory: string; scope: "project" | "global" }>; }

export class YantuController {
  private sse?: SseClient; private loginAttempt?: DeviceLogin; private disposed = false; private readonly installer = new SkillInstaller(); private readonly eventQueue = new SerialTaskQueue(error => this.fail(error));
  private readonly asdmInstaller: AsdmInstaller;
  private sessionRevision = 0;
  private pendingCancel?: number;
  private asdmRevision = 0;
  private state: ViewState = { authenticated: false, osType: detectOs(), sessions: [], messages: [], recommendations: [], skillUpdates: [], updatesChecking: false, updatesInstalling: false, running: false, connection: "idle" };
  private updateCandidates: UpdateCandidate[] = [];
  constructor(private readonly client: PlatformClient, private readonly host: HostPorts) {
    this.asdmInstaller = host.asdmRegistry ? new DynamicAsdmInstaller() : new AsdmInstaller();
  }

  dispose(): void {
    this.disposed = true;
    this.sessionRevision++;
    this.loginAttempt?.cancel();
    this.sse?.close();
  }

  async dispatch(data: unknown): Promise<void> {
    const message = parseWebviewMessage(data);
    if (!message || this.disposed) return;
    try { await this.handle(message); } catch (error) { if (!this.disposed) this.fail(error); }
  }

  private async handle(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready": case "refresh": await this.bootstrap(); void this.refreshAsdm(); break;
      case "login": await this.login(); break;
      case "logout": this.sessionRevision++; await this.host.setSession(undefined); this.loginAttempt?.cancel(); this.sse?.close(); await this.client.logout(); this.updateCandidates = []; this.state = { ...this.state, authenticated: false, loginPending: false, userCode: undefined, sessions: [], messages: [], recommendations: [], skillUpdates: [], updatesChecking: false, updatesInstalling: false, running: false, currentRunKey: undefined, currentSessionKey: undefined }; this.sendState(); break;
      case "new-session": await this.newSession(); break;
      case "select-session": await this.selectSession(message.sessionKey); break;
      case "delete-session": {
        if (!await this.host.confirm("删除这条研枢会话？", undefined, "删除")) break;
        await this.client.deleteSession(message.sessionKey);
        if (this.state.currentSessionKey === message.sessionKey) {
          this.resetSession();
          await this.host.setSession(undefined);
        }
        await this.bootstrap();
        break;
      }
      case "send-message": await this.sendMessage(message.content); break;
      case "cancel-run":
        if (this.state.running && !this.state.currentRunKey) this.pendingCancel = this.sessionRevision;
        if (this.state.running && this.state.currentRunKey) {
          await this.client.cancelRun(this.state.currentRunKey).catch(error =>
            this.notice("error", error instanceof Error ? error.message : String(error)));
        }
        break;
      case "install-skill": this.host.log.info(`[SkillInstall] 收到单项安装请求 runKey=${message.runKey} skillKey=${message.skillKey}`); await this.resourceOperation("正在安装 Skill…", () => this.install(message.runKey, [message.skillKey])); break;
      case "install-all": { const skillKeys = [...new Set(this.state.recommendations.filter(item => (item.runKey ?? this.state.currentRunKey) === message.runKey && (item.status === "missing" || item.status === "update")).map(item => item.skillKey))]; this.host.log.info(`[SkillInstall] 收到本轮批量安装请求 runKey=${message.runKey} skillCount=${skillKeys.length} skills=${skillKeys.join(",")}`); await this.resourceOperation("正在安装 Skill…", () => this.install(message.runKey, skillKeys)); break; }
      case "open-detail":
        await this.openDetail(message.detailPath).catch(error =>
          this.notice("error", error instanceof Error ? error.message : "暂时无法打开链接"));
        break;
      case "download-wiki": await this.resourceOperation("正在下载 Wiki…", () => this.downloadWiki(message.documentIds)); break;
      case "download-resource-wikis": await this.resourceOperation("正在下载 Wiki…", () => this.downloadResourceWikis(message.runKey, message.itemIds)); break;
      case "use-resource-archive": await this.resourceOperation("正在处理资源…", () => this.useResourceArchive(message.runKey, message.itemId)); break;
      case "migrate-asdm": await this.resourceOperation("正在升级 ASDM 命令…", () => this.migrateAsdm(), false); break;
      case "refresh-asdm": await this.refreshAsdm(true); break;
      case "install-asdm-tool": await this.resourceOperation("正在安装 ASDM…", () => this.installAsdmTool(message.assetId)); break;
      case "wiki-metadata-request": {
        const title = await this.client.wikiDocumentMetadata(message.documentId).then(value => value.title, () => "文档已不可访问");
        void this.post({ type: "wiki-metadata", documentId: message.documentId, title });
        break;
      }
      case "asdm-metadata-request": {
        const title = await this.client.asdmToolMetadata(message.assetId).then(value => value.wikiTitle || value.filename, () => "工具包已不可访问");
        void this.post({ type: "asdm-metadata", assetId: message.assetId, title });
        break;
      }
      case "install-updates": await this.resourceOperation("正在更新 Skill…", () => this.installUpdates(message.skillKeys)); break;
      case "dismiss-updates": this.updateCandidates = []; this.state.skillUpdates = []; this.state.updateError = undefined; this.sendState(); break;
      case "retry-updates": await this.checkSkillUpdates(); break;
    }
  }
  private async bootstrap(): Promise<void> {
    const revision = this.sessionRevision;
    const authenticated = await this.client.restore();
    const sessions = authenticated ? await this.client.sessions() : [];
    if (revision !== this.sessionRevision) return;
    this.state.authenticated = authenticated;
    this.state.sessions = sessions;
    this.state.error = undefined;
    const saved = this.state.currentSessionKey ?? this.host.getSession();
    if (saved && sessions.some(item => item.sessionKey === saved)) await this.selectSession(saved);
    else {
      this.resetSession();
      await this.host.setSession(undefined);
    }
    this.sendState();
    if (authenticated && !this.state.messages.length) void this.checkSkillUpdates();
  }
  private async login(): Promise<void> {
    if (this.state.loginPending) return;
    this.loginAttempt?.cancel(); this.state.loginPending = true; this.state.userCode = undefined; this.state.error = undefined; this.sendState();
    let login: DeviceLogin | undefined;
    try {
      login = await this.client.beginDeviceLogin();
      if (this.disposed) { login.cancel(); return; }
      this.loginAttempt = login; this.state.userCode = login.userCode; this.sendState();
      await this.host.openExternal(login.verificationUriComplete); this.notice("info", "已在浏览器打开登录页面，请核对设备码");
      await login.poll(); if (!this.disposed) await this.bootstrap();
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError") && !this.disposed) throw error;
    } finally {
      if (!login || this.loginAttempt === login) { this.loginAttempt = undefined; this.state.loginPending = false; this.state.userCode = undefined; if (!this.disposed) this.sendState(); }
    }
  }
  private resetSession(): number {
    this.sessionRevision++;
    this.sse?.close();
    this.updateCandidates = [];
    Object.assign(this.state, {
      currentSessionKey: undefined, currentRunKey: undefined, messages: [], recommendations: [],
      skillUpdates: [], updateError: undefined, updatesChecking: false, cancelled: false,
      running: false, connection: "idle", error: undefined,
    });
    return this.sessionRevision;
  }

  private async newSession(): Promise<void> {
    const revision = this.resetSession();
    this.state.running = true;
    this.sendState();
    const session = await this.client.createSession(this.state.osType);
    if (revision !== this.sessionRevision) return;
    this.state.sessions = [session, ...this.state.sessions];
    this.state.currentSessionKey = session.sessionKey;
    this.state.running = false;
    await this.host.setSession(session.sessionKey);
    this.sendState();
    void this.checkSkillUpdates();
  }

  private async selectSession(key: string): Promise<void> {
    const revision = this.resetSession();
    this.state.running = true;
    this.sendState();
    const [detail, local] = await Promise.all([this.client.session(key), scanSkills(this.projectRoot())]);
    if (revision !== this.sessionRevision) return;
    this.state.currentSessionKey = key;
    this.state.messages = detail.messages;
    this.state.currentRunKey = detail.latestRun?.runKey ?? [...detail.messages].reverse().find(message => message.runKey)?.runKey;
    this.state.recommendations = addInstallStatus(detail.recommendations.map(item => normalizeRecommendation(item)).filter((item): item is Recommendation => item !== null), local);
    this.state.running = !!detail.latestRun && ["PENDING", "RUNNING"].includes(detail.latestRun.status);
    this.state.cancelled = detail.latestRun?.status === "CANCELLED";
    this.state.connection = this.state.running ? "connecting" : "idle";
    await this.host.setSession(key);
    if (revision !== this.sessionRevision) return;
    this.sendState();
    if (this.state.running && this.state.currentRunKey) await this.connectRun(this.state.currentRunKey);
    if (!detail.messages.length) void this.checkSkillUpdates();
  }

  private async sendMessage(content: string): Promise<void> {
    if (this.state.running) return;
    if (!this.state.currentSessionKey) {
      const creation = this.newSession();
      const revision = this.sessionRevision;
      await creation;
      if (revision !== this.sessionRevision) return;
    }
    const sessionKey = this.state.currentSessionKey;
    if (!sessionKey) return;
    const revision = this.sessionRevision;
    this.pendingCancel = undefined;
    this.state.currentRunKey = undefined;
    this.state.messages.push({ id: `local-${Date.now()}`, role: "user", content });
    this.state.running = true;
    this.state.cancelled = false;
    this.state.error = undefined;
    this.sendState();
    try {
      const run = await this.client.sendMessage(sessionKey, content, this.state.osType);
      if (revision !== this.sessionRevision) return;
      this.state.currentRunKey = run.runKey;
      if (this.pendingCancel === revision) {
        this.pendingCancel = undefined;
        await this.client.cancelRun(run.runKey).catch(() => this.notice("error", "暂时无法停止生成，请重试"));
      }
      if (revision === this.sessionRevision) await this.connectRun(run.runKey);
    } catch (error) {
      if (revision === this.sessionRevision) this.fail(error);
    }
  }

  private async connectRun(runKey: string): Promise<void> {
    this.sse?.close();
    const revision = this.sessionRevision;
    const current = () => revision === this.sessionRevision && this.state.currentRunKey === runKey;
    const headers = await this.client.authorizationHeader();
    if (!current()) return;
    const seen = new Set<string>();
    this.sse = new SseClient(this.client.runEventsUrl(runKey), {
      headers,
      onUnauthorized: () => this.client.refreshAuthorizationHeader(),
      onEvent: event => this.eventQueue.enqueue(async () => {
        if (!current() || (event.id && seen.has(event.id))) return;
        if (event.id) seen.add(event.id);
        await this.onEvent(event, runKey, current);
      }),
      onStateChange: state => { if (current()) { this.state.connection = state.status; this.sendState(); } },
      onError: error => { if (current()) this.fail(error); },
    });
    this.sse.connect();
  }
  private async onEvent(event: SseEvent, runKey: string, current: () => boolean): Promise<void> {
    let payload: Record<string, unknown>; try { const parsed: unknown = JSON.parse(event.data); payload = record(parsed); } catch { return; }
    const type = event.event ?? string(payload.type) ?? string(payload.eventType); const data = record(payload.data ?? payload.payload ?? payload);
    if (type === "message.delta") { const delta = string(data.delta) ?? string(data.content) ?? string(data.text) ?? ""; let assistant = this.state.messages.at(-1); if (!assistant || assistant.role !== "assistant" || assistant.runKey !== runKey) { assistant = { id: string(data.messageKey) ?? `assistant-${Date.now()}`, role: "assistant", content: "", runKey }; this.state.messages.push(assistant); } assistant.content += delta; }
    else if (type === "tool.started" || type === "tool.completed" || type === "tool.failed") { return; }
    else if (type === "recommendation.completed") { const raw = Array.isArray(data.items) ? data.items : Array.isArray(payload.items) ? payload.items : []; const recommendationRunKey = string(data.runKey) ?? string(payload.runKey) ?? runKey; const recommendations = raw.map(item => normalizeRecommendation(item, recommendationRunKey)).filter((item): item is Recommendation => item !== null); const local = await scanSkills(this.projectRoot()); if (!current()) return; this.state.recommendations = [...this.state.recommendations.filter(item => item.runKey !== recommendationRunKey), ...addInstallStatus(recommendations, local)]; }
    if (type === "run.completed") {
      const answer = string(data.message);
      const resources = archiveResources(data.resourceDelivery);
      if (answer?.trim() || resources.length) {
        const assistant = [...this.state.messages].reverse().find(message => message.role === "assistant" && message.runKey === runKey);
        if (assistant) {
          if (answer?.trim()) assistant.content = answer;
          assistant.archiveResources = resources;
        } else this.state.messages.push({ id: `assistant-${runKey}`, role: "assistant", content: answer ?? "", runKey, archiveResources: resources });
      } else if (this.state.currentSessionKey) {
        // After a backend restart the recovered terminal event can carry only the run key.
        const [detail, local] = await Promise.all([this.client.session(this.state.currentSessionKey), scanSkills(this.projectRoot())]);
        if (!current()) return;
        this.state.messages = detail.messages;
        this.state.recommendations = addInstallStatus(
          detail.recommendations.map(item => normalizeRecommendation(item)).filter((item): item is Recommendation => item !== null), local,
        );
      }
    }
    if (type === "run.failed") this.state.error = string(data.message) ?? "研枢 Agent 运行失败，请重试";
    if (type === "run.cancelled" && this.state.currentRunKey === runKey) this.state.cancelled = true;
    if (["run.completed", "run.failed", "run.cancelled", "done"].includes(type ?? "")) { this.state.running = false; this.state.connection = "closed"; this.sse?.close(); }
    this.sendState();
  }
  private async install(runKey: string, skillKeys: string[]): Promise<void> {
    const logger = this.host.log;
    if (skillKeys.some(key => !this.state.recommendations.some(item => item.runKey === runKey && item.skillKey === key))) {
      throw new Error("请从当前会话的推荐卡片安装 Skill");
    }
    if (!skillKeys.length) { logger.info(`[SkillInstall] 请求无可安装项 runKey=${runKey}`); this.notice("info", "没有需要安装的 Skill"); return; }
    logger.info(`[SkillInstall] 开始安装 runKey=${runKey} osType=${this.state.osType} skillCount=${skillKeys.length} skills=${skillKeys.join(",")}`);
    const scope = await this.host.choose([
      ...(this.projectRoot() ? [{ label: "项目", description: ".opencode/skills", value: "project" }] : []),
      { label: "全局", description: skillDirectory(), value: "global" },
    ], "选择 Skill 安装位置");
    if (!scope) return;
    const root = scope.value === "project" ? await this.chooseProjectRoot("Skill") : undefined;
    if (scope.value === "project" && !root) return;
    const directory = skillDirectory(root);
    await this.checkSkillDirectory(directory, root);
    for (let offset = 0; offset < skillKeys.length; offset += 40) {
      const keys = skillKeys.slice(offset, offset + 40);
      try {
        if (!await this.installRecommendedBatch(runKey, keys, directory, root)) return;
      } catch (error) {
        this.notice("error", `${keys.join("、")}：${error instanceof Error ? error.message : String(error)}`);
        if (skillKeys.length <= 40 || this.disposed) return;
      }
    }
  }

  private async installRecommendedBatch(runKey: string, skillKeys: string[], directory: string, root?: string): Promise<boolean> {
    const logger = this.host.log;
    await this.checkSkillDirectory(directory, root);
    logger.info(`[SkillInstall] 正在创建 Bundle runKey=${runKey}`);
    const metadata = await this.client.createBundle(runKey, this.state.osType, skillKeys); const status = string(metadata.resultStatus) ?? string(metadata.status); const failures = Array.isArray(metadata.failures) ? metadata.failures.map(failureMessage).filter(Boolean) : []; const id = metadata.id ?? metadata.bundleId;
    logger.info(`[SkillInstall] Bundle 返回 runKey=${runKey} bundleId=${String(id ?? "missing")} status=${status ?? "unknown"} failureCount=${failures.length}`);
    if (status === "FAILED" || status === "UNAVAILABLE" || status === "BUILDING") throw new Error(status === "BUILDING" ? "Bundle 尚未生成完成，请稍后重试" : platformError(metadata.errorCode) ?? `Bundle 生成失败${failures.length ? `：${failures.join("；")}` : ""}`); if (status && !["AVAILABLE", "COMPLETE", "PARTIAL"].includes(status)) throw new Error(`不支持的 Bundle 状态：${status}`); const descriptor = parseBundleDescriptor(metadata); if (!descriptor.items.length) throw new Error("Bundle 没有可安装项"); if (typeof id !== "number" && typeof id !== "string") throw new Error("Bundle 缺少下载 ID");
    this.validateBundleTarget(metadata);
    const keys = descriptor.items.map(item => item.skillKey);
    const approved = await this.existingSkills(keys, directory);
    const existing = [...approved.keys()];
    const compatibility = await this.compatibleCollisions(keys, root);
    const details = [
      `将安装到 ${directory}，包含 ${keys.join("、")}。`,
      existing.length ? `将替换：${existing.join("、")}。` : "",
      compatibility.length ? `兼容目录有同名 Skill，请核对 OpenCode 发现结果：${compatibility.join("、")}。` : "",
    ].filter(Boolean).join("\n");
    const confirmed = await this.host.confirm("安装 OpenCode Skill？", details, "安装");
    if (!confirmed) return false;
    this.phase("正在下载 Skill Bundle…");
    const bundle = await this.client.downloadBundle(id);
    this.phase("正在验证并写入 Skill…");
    await this.checkSkillDirectory(directory, root);
    const installed = await this.host.withWriteLock(root ?? directory, async () => {
      await this.checkSkillDirectory(directory, root);
      return this.installer.install(bundle, descriptor, directory, approved);
    });
    await this.reportInstalled(installed, directory, "已安装", failures);
    this.state.recommendations = addInstallStatus(this.state.recommendations, await scanSkills(this.projectRoot()));
    this.sendState();
    return true;
  }

  private async checkSkillDirectory(directory: string, root?: string): Promise<void> {
    if (this.disposed || (root && this.projectRoot() !== root)) {
      throw new Error("目标项目已从工作区移除");
    }
    await realDirectory(root ?? path.dirname(path.dirname(directory)), directory);
  }

  private async existingSkills(keys: string[], directory: string): Promise<Map<string, string>> {
    const approved = new Map<string, string>();
    for (const key of keys) {
      if (!validSkillKey(key)) throw new Error(`OpenCode Skill ID 无效：${key}`);
      const target = path.join(directory, key);
      try { lstatSync(target); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      approved.set(key, await skillFingerprint(target));
    }
    return approved;
  }

  private async compatibleCollisions(keys: string[], root?: string): Promise<string[]> {
    const roots = [...new Set([root, os.homedir()].filter((value): value is string => !!value))];
    return keys.filter(key => roots.some(base => [".agents", ".claude"].some(kind =>
      existsSync(path.join(base, kind, "skills", key, "SKILL.md")),
    )));
  }

  private validateBundleTarget(metadata: Record<string, unknown>): void {
    const matchesOs = (os: unknown) => os === undefined || os === "ANY" || os === this.state.osType;
    if ((metadata.platform !== undefined && metadata.platform !== OPEN_CODE_PLATFORM) ||
        !matchesOs(metadata.osType) ||
        (Array.isArray(metadata.items) && metadata.items.some(item => !matchesOs(record(item).artifactOsType)))) {
      throw new Error("Bundle 的平台或操作系统与当前 OpenCode 目标不匹配");
    }
  }

  private async reportInstalled(keys: string[], directory: string, action: string, failures: string[] = []): Promise<void> {
    const undiscoverable = [];
    for (const key of keys) {
      const marker = record(JSON.parse(await fs.readFile(path.join(directory, key, ".yantu-platform-skill.json"), "utf8")));
      if (marker.discoverable === false) undiscoverable.push(key);
    }
    const warnings = [...failures];
    if (undiscoverable.length) warnings.push(`缺少 description，OpenCode 可能无法发现：${undiscoverable.join("、")}`);
    this.notice(warnings.length ? "error" : "info", [`${action}：${keys.join("、")}`, ...warnings].join("；"));
  }

  private async checkSkillUpdates(): Promise<void> {
    if (!this.state.authenticated || this.state.updatesInstalling || this.state.updatesChecking) return;
    const revision = this.sessionRevision;
    this.state.updatesChecking = true; this.state.updateError = undefined; this.sendState();
    try {
      const local = await scanPlatformSkills(this.projectRoot());
      if (revision !== this.sessionRevision) return;
      if (!local.length) { this.updateCandidates = []; this.state.skillUpdates = []; return; }
      const latest = await this.client.checkSkillUpdates(this.state.osType, [...new Set(local.map(item => item.skillKey))]);
      if (revision !== this.sessionRevision) return;
      const byKey = new Map(latest.map(item => [item.skillKey, item]));
      const grouped = new Map<string, UpdateCandidate>();
      const localByKey = new Map<string, PlatformSkill[]>();
      for (const item of local) localByKey.set(item.skillKey, [...(localByKey.get(item.skillKey) ?? []), item]);
      for (const [skillKey, installed] of localByKey) {
        const remote = byKey.get(skillKey); if (!remote || !installed.some(item => !isCurrent(item, remote.latestVersion, remote.latestVersionId))) continue;
        // Once a Skill is stale, keep all of its platform-marked locations bound to one card.
        grouped.set(skillKey, { skillKey, name: remote.displayName, localVersion: installed.map(item => item.version).sort(compareVersions)[0] ?? "", latestVersion: remote.latestVersion, latestVersionId: remote.latestVersionId, scopes: [...new Set(installed.map(item => item.scope))], versionIds: [remote.latestVersionId], targets: installed.map(item => ({ directory: item.directory, scope: item.scope })) });
      }
      this.updateCandidates = [...grouped.values()]; this.state.skillUpdates = this.updateCandidates.map(toPublicUpdate); this.state.updatesChecking = false; this.sendState();
    } catch (error) { if (revision !== this.sessionRevision) return; this.state.updatesChecking = false; this.state.updateError = error instanceof Error ? error.message : String(error); this.sendState(); }
    finally { if (revision === this.sessionRevision) { this.state.updatesChecking = false; this.sendState(); } }
  }
  private async installUpdates(skillKeys: string[]): Promise<void> {
    const selected = this.updateCandidates.filter(item => skillKeys.includes(item.skillKey)); if (!selected.length) return;
    this.state.updatesInstalling = true; this.state.updateError = undefined; this.sendState();
    let updated = false;
    try {
      const targets = new Map<string, { directory: string; candidates: UpdateCandidate[] }>();
      for (const candidate of selected) for (const target of candidate.targets) { const directory = path.dirname(target.directory); const current = targets.get(directory) ?? { directory, candidates: [] }; if (!current.candidates.includes(candidate)) current.candidates.push(candidate); targets.set(directory, current); }
      const bundleCache = new Map<string, { bytes: Buffer; descriptor: ReturnType<typeof parseBundleDescriptor> }>();
      for (const target of targets.values()) {
        const ids = target.candidates.map(item => item.latestVersionId);
        for (let offset = 0; offset < ids.length; offset += 50) {
          const chunk = ids.slice(offset, offset + 50); const cacheKey = chunk.join(","); let bundle = bundleCache.get(cacheKey);
          if (!bundle) { const metadata = await this.client.createSkillUpdateBundle(this.state.osType, chunk); this.validateBundleTarget(metadata); const failures = Array.isArray(metadata.failures) ? metadata.failures.map(failureMessage).filter(Boolean) : []; if (failures.length) this.notice("error", failures.join("；")); const descriptor = parseBundleDescriptor(metadata); if (!descriptor.items.length) throw new Error("更新 Bundle 没有可安装项"); const status = string(metadata.resultStatus) ?? string(metadata.status); if (status === "FAILED" || status === "BUILDING") throw new Error(status === "BUILDING" ? "更新 Bundle 尚未生成完成" : "更新 Bundle 生成失败"); const id = metadata.id ?? metadata.bundleId; if (typeof id !== "number" && typeof id !== "string") throw new Error("更新 Bundle 缺少下载 ID"); bundle = { bytes: await this.client.downloadBundle(id), descriptor }; bundleCache.set(cacheKey, bundle); }
          const { bytes, descriptor } = bundle;
          const root = target.directory === skillDirectory() ? undefined : path.dirname(path.dirname(target.directory));
          await this.checkSkillDirectory(target.directory, root);
          const local = await scanPlatformSkills(root);
          const marked = new Set(local.filter(item => path.dirname(item.directory) === target.directory).map(item => item.skillKey));
          const approved = await this.existingSkills(descriptor.items.map(item => item.skillKey), target.directory);
          const collisions = [...approved.keys()].filter(key => !marked.has(key));
          if (collisions.length) {
            const answer = await this.host.confirm(`将替换 ${target.directory} 中的本地 Skill：${collisions.join("、")}`, undefined, "确认覆盖");
            if (!answer) continue;
          }
          const installed = await this.host.withWriteLock(root ?? target.directory, async () => {
            await this.checkSkillDirectory(target.directory, root);
            return this.installer.install(bytes, descriptor, target.directory, approved);
          });
          await this.reportInstalled(installed, target.directory, "已更新");
          updated ||= installed.length > 0;
        }
      }
      if (updated) this.state.recommendations = addInstallStatus(this.state.recommendations, await scanSkills(this.projectRoot()));
      this.state.updatesInstalling = false; await this.checkSkillUpdates();
    } catch (error) { this.state.updateError = error instanceof Error ? error.message : String(error); this.sendState(); this.notice("error", this.state.updateError); }
    finally { this.state.updatesInstalling = false; this.sendState(); }
  }
  private projectRoot(): string | undefined { return this.host.projectRoot(); }
  private chooseProjectRoot(resource: string): PromiseLike<string | undefined> { return this.host.chooseProjectRoot(resource); }
  private webBaseUrl(): string { return validateServiceBaseUrl(this.host.webBaseUrl()).toString(); }
  private async downloadWiki(documentIds: number[]): Promise<void> {
    const ids = [...new Set(documentIds)];
    const single = ids.length === 1;
    const filename = single ? `wiki-${ids[0]}.md` : "wiki-documents.zip";
    const target = await this.host.saveFile(filename, single ? "md" : "zip");
    if (!target) return;
    this.phase("正在下载并验证 Wiki…");
    const bytes = single ? await this.client.downloadWikiDocument(ids[0]!) : await this.client.downloadWikiDocuments(ids);
    this.phase("正在保存 Wiki…");
    await this.host.writeFile(target, bytes);
    this.notice("info", `已下载 ${ids.length} 篇 Wiki 文档`);
  }
  private resourcesForRun(runKey: string) {
    return this.state.messages.filter(message => message.role === "assistant" && message.runKey === runKey)
      .flatMap(message => message.archiveResources ?? []);
  }

  private async downloadResourceWikis(runKey: string, itemIds: string[]): Promise<void> {
    const ids = [...new Set(itemIds)];
    const resources = this.resourcesForRun(runKey);
    if (ids.some(id => !resources.some(item => item.itemId === id && item.type === "DOCUMENT"))) {
      throw new Error("当前会话没有该 Wiki 文档");
    }
    const target = await this.host.saveFile("wiki-documents.zip", "zip");
    if (!target) return;
    await this.host.writeFile(target, await this.client.downloadResourceWikis(runKey, ids));
    this.notice("info", `已下载 ${ids.length} 篇 Wiki 文档`);
  }

  private async useResourceArchive(runKey: string, itemId: string): Promise<void> {
    const item = this.resourcesForRun(runKey).find(resource => resource.itemId === itemId);
    if (!item) throw new Error("当前会话没有该资源");
    if (item.type === "ASDM-TOOL") {
      if (!item.assetId) throw new Error("ASDM 工具包缺少资产 ID");
      await this.installAsdmTool(item.assetId, {
        title: item.title, download: () => this.client.downloadResourceArchive(runKey, itemId, "zip"),
      });
      return;
    }
    if (item.type === "RULES") {
      await this.installProjectRules(item.title, runKey, itemId);
      return;
    }
    const format = item.type === "DOCUMENT" ? "md" : "zip";
    const name = item.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 160) || "resource";
    const filename = name.toLowerCase().endsWith(`.${format}`) ? name : `${name}.${format}`;
    const target = await this.host.saveFile(filename, format);
    if (!target) return;
    await this.host.writeFile(target, await this.client.downloadResourceArchive(runKey, itemId, format));
    this.notice("info", "已下载资源");
  }

  private async installProjectRules(title: string, runKey: string, itemId: string): Promise<void> {
    if (!this.projectRoot()) throw new Error("请先打开本地项目，再安装规约");
    const root = await this.chooseProjectRoot("规约");
    if (!root) return;
    this.phase("正在下载规约…");
    const bytes = await this.client.downloadResourceArchive(runKey, itemId, "zip");
    const installed = await this.host.withWriteLock(root, async () => {
      if (this.disposed || this.projectRoot() !== root) throw new Error("目标项目已变化");
      return installOpenCodeRules(bytes, root, async (count, overwrites) => {
        const replaced = overwrites.length ? `\n将覆盖 ${overwrites.length} 个文件：\n${overwrites.slice(0, 10).join("\n")}` : "";
        const accepted = await this.host.confirm(`安装 ${title} 为项目常驻规约？`,
          `工作区：${root}\nOpenCode 将自动加载 ${count} 个规约文件。${replaced}`, "安装");
        if (this.disposed || this.projectRoot() !== root) throw new Error("目标项目已变化");
        return accepted;
      });
    });
    if (installed !== undefined) this.notice("info", `已配置 ${installed} 个项目规约。请重新打开项目会话以加载规约。`);
  }

  private async installAsdmTool(assetId: number, resource?: { title: string; download: () => Promise<Buffer> }): Promise<void> {
    if (!this.projectRoot()) throw new Error("请先打开本地项目，再安装 ASDM 工具包");
    const root = await this.chooseProjectRoot("ASDM");
    if (!root) return;
    const registry = await this.requireAsdmRegistry();
    const title = resource?.title ?? await this.client.asdmToolMetadata(assetId).then(value => value.wikiTitle ?? value.filename);
    this.phase("正在下载 ASDM 工具包…");
    const bytes = await (resource ? resource.download() : this.client.downloadAsdmTool(assetId));
    const confirm = async (_commands: string[], count: number, conflictHints: readonly string[], replacing = false) => {
      const note = this.host.asdmRegistry && conflictHints.length ? `\n命令冲突：${conflictHints.join("、")}` : "";
      const replacement = replacing ? "确认后，当前工作区只注册新工具包的 ASDM 命令。\n" : "";
      const answer = await this.host.confirm(
        replacing ? `用 ${title} 覆盖现有 ASDM 命令？` : `安装 ${title}？`,
        `${replacement}工作区：${root}\n文件：${count} 个${note}`, replacing ? "确认覆盖" : "安装",
      );
      if (!answer) return false;
      if (this.disposed || this.projectRoot() !== root) throw new Error("目标项目已从工作区移除");
      this.phase("正在写入 ASDM 文件和命令…");
      return true;
    };
    const names = await this.host.withWriteLock(root, () => this.asdmInstaller instanceof DynamicAsdmInstaller
      ? this.asdmInstaller.install(bytes, root, assetId, confirm, registry?.externalCommands, registry?.manifestVersion === 2 && registry.actions.length > 0)
      : this.asdmInstaller.install(bytes, root, assetId, confirm));
    if (!names) return;
    if (this.host.asdmRegistry) {
      await this.refreshAsdm(true);
      this.notice("info", this.state.asdmRegistration === "ready" ? "已安装 ASDM，命令已注册到 OpenCode" : "ASDM 文件已安装，请查看命令注册状态");
      return;
    }
    await this.refreshAsdm();
    this.notice("info", `已安装 ASDM，可在 OpenCode 中使用 ${names.map(name => "/" + name).join("、")}`);
  }

  private async requireAsdmRegistry() {
    if (!this.host.asdmRegistry) return;
    const status = await this.host.asdmRegistry(true);
    if (status.errorCode === "ASDM_INSTALL_LOCKED") {
      throw new Error("当前项目正在安装资源，或上次中断留下了安装锁。请等待当前安装完成，或完全退出 Desktop 后检查该项目的安装锁。");
    }
    if (status.errorCode === "ASDM_RECOVERY_REQUIRED") {
      throw new Error("发现未完成的 ASDM 安装记录。请保留项目中的 .yantu-asdm-stage-* 目录和备份，检查安装记录后再重试。");
    }
    if (status.registration !== "ready") throw new Error("OpenCode ASDM 命令注册失败，请查看 Desktop 日志后重试");
    return status;
  }

  private async migrateAsdm(): Promise<void> {
    const root = this.projectRoot();
    if (!root || !(this.asdmInstaller instanceof DynamicAsdmInstaller)) throw new Error("当前项目无法升级 ASDM 命令");
    await this.requireAsdmRegistry();
    const installer = this.asdmInstaller;
    const migrated = await this.host.withWriteLock(root, () => installer.migrate(root, async (names, count, retained) => {
      const details = [`将移除 ${count} 个校验通过的旧命令文件，保留所有原 action。`, ...names];
      if (retained.length) details.push(`保留已修改文件：${retained.join("、")}`);
      const accepted = await this.host.confirm("升级 ASDM 命令？", details.join("\n"), "升级");
      if (this.disposed || this.projectRoot() !== root) throw new Error("目标项目已变化");
      return accepted;
    }));
    if (!migrated) return;
    await this.refreshAsdm(true);
    this.notice("info", this.state.asdmRegistration === "ready" ? "ASDM 命令已升级" : "ASDM 清单已升级，请查看命令注册状态");
  }

  async refreshAsdm(refresh = false): Promise<void> {
    const root = this.projectRoot();
    const revision = ++this.asdmRevision;
    this.state.asdmAssets = {};
    this.sendState();
    const [assets, registry] = await Promise.all([
      root ? this.asdmInstaller.status(root).catch(() => ({})) : {},
      root && this.host.asdmRegistry ? this.host.asdmRegistry(refresh).catch(() => undefined) : undefined,
    ]);
    if (revision !== this.asdmRevision) return;
    this.state.asdmAssets = assets;
    this.state.asdmRegistration = !root || !this.host.asdmRegistry ? undefined :
      registry?.manifestVersion === 1 ? "migration" :
      !registry || registry.registration !== "ready" ? "pending" :
      registry.actions.some(action => !action.preferred) ? "conflict" : registry.manifestVersion === 2 ? "ready" : undefined;
    this.sendState();
  }

  private phase(message: string): void {
    this.state.operation = message;
    this.sendState();
  }

  private async resourceOperation(label: string, operation: () => Promise<void>, requiresLogin = true): Promise<void> {
    if (this.state.operation) return;
    if (requiresLogin && !this.state.authenticated) { this.notice("error", "请先登录研枢·研发助手"); return; }
    this.phase(label);
    try { await operation(); }
    catch (error) { this.notice("error", error instanceof Error ? error.message : String(error)); }
    finally { this.state.operation = undefined; this.sendState(); }
  }
  private async openDetail(detailPath: string): Promise<void> { const base = new URL(this.webBaseUrl()); const target = new URL(detailPath, base); if (target.origin !== base.origin) throw new Error("Skill 详情链接不属于已配置的平台地址"); await this.host.openExternal(target.toString()); }
  private fail(error: unknown): void { const message = error instanceof Error ? error.message : String(error); this.host.log.error(formatDiagnosticError(error)); this.state.running = false; if (error instanceof ServiceUrlValidationError) { this.state.error = `${message}。请检查 yantuOpenCode.apiBaseUrl 和 yantuOpenCode.webBaseUrl 设置。`; this.sendState(); return; } this.state.error = message; this.sendState(); this.notice("error", message); }
  private notice(level: "info" | "error", message: string): void { void this.post({ type: "notice", level, message }); }
  private sendState(): void { void this.post({ type: "state", ...this.state }); }
  private post(message: HostMessage): void { if (!this.disposed) this.host.post(message); }

}
function record(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }
function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function normalizeRecommendation(value: unknown, fallbackRunKey?: string): Recommendation | null { const item = record(value); const skillKey = string(item.skillKey) ?? string(item.key); if (!skillKey) return null; return { skillKey, runKey: string(item.runKey) ?? fallbackRunKey, name: string(item.name), description: string(item.description), version: string(item.version), versionId: typeof item.versionId === "number" ? item.versionId : undefined, reason: string(item.reason), detailPath: string(item.detailPath), status: "missing" }; }
function failureMessage(value: unknown): string { const failure = record(value); const key = string(failure.skillKey); const message = platformError(failure.errorCode) ?? string(failure.message) ?? string(failure.reason) ?? string(failure.errorMessage); return [key, message].filter(Boolean).join(": "); }
function isCurrent(local: PlatformSkill, latestVersion: string, latestVersionId: number): boolean { if (local.skillVersionId !== undefined && local.skillVersionId === latestVersionId) return true; return compareVersions(local.version, latestVersion) >= 0; }
function toPublicUpdate(candidate: UpdateCandidate): SkillUpdate { return { skillKey: candidate.skillKey, name: candidate.name, localVersion: candidate.localVersion, latestVersion: candidate.latestVersion, latestVersionId: candidate.latestVersionId, scopes: candidate.scopes, installing: false }; }
function formatDiagnosticError(error: unknown): string {
  return `研枢操作失败（${error instanceof Error ? error.name : "UnknownError"}）`;
}
