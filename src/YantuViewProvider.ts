import * as vscode from "vscode";
import * as path from "node:path";
import * as os from "node:os";
import { existsSync, lstatSync, promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { PlatformClient, platformError, type DeviceLogin } from "./platform/PlatformClient";
import { ServiceUrlValidationError, validateServiceBaseUrl } from "./platform/ServiceUrl";
import { SseClient, type SseEvent } from "./transport/SseClient";
import { parseWebviewMessage, type ChatMessage, type HostMessage, type OsType, type Recommendation, type Session, type SkillUpdate, type WebviewMessage } from "./shared/messages";
import { addInstallStatus, compareVersions, scanPlatformSkills, scanSkills, type PlatformSkill } from "./skills/SkillScanner";
import { parseBundleDescriptor, SkillInstaller } from "./skills/SkillInstaller";
import { AsdmInstaller } from "./skills/AsdmInstaller";
import { skillDirectory, realDirectory } from "./host/OpenCodePaths";
import { detectOs, OPEN_CODE_PLATFORM } from "./host/OpenCodeTarget";
import { validSkillKey } from "./skills/OpenCodeSkill";
import { getLogger, machineSetting } from "./extension";
import { SerialTaskQueue } from "./utils/SerialTaskQueue";

interface ViewState { authenticated: boolean; loginPending?: boolean; userCode?: string; osType: OsType; sessions: Session[]; currentSessionKey?: string; currentRunKey?: string; messages: ChatMessage[]; recommendations: Recommendation[]; asdmAssets?: Record<string, "installed" | "partial" | "conflict">; operation?: string; cancelled?: boolean; skillUpdates: SkillUpdate[]; updatesChecking: boolean; updatesInstalling: boolean; updateError?: string; running: boolean; connection: "idle" | "connecting" | "connected" | "reconnecting" | "closed"; error?: string; }
interface UpdateCandidate extends SkillUpdate { versionIds: number[]; targets: Array<{ directory: string; scope: "project" | "global" }>; }

export class YantuViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = "yantu-assistant-opencode.chatView";
  private view?: vscode.WebviewView; private sse?: SseClient; private loginAttempt?: DeviceLogin; private disposed = false; private readonly installer = new SkillInstaller(); private readonly eventQueue = new SerialTaskQueue(error => this.fail(error));
  private readonly asdmInstaller = new AsdmInstaller();
  private sessionRevision = 0;
  private asdmRevision = 0;
  private readonly workspaceListeners: vscode.Disposable[] = [];
  private state: ViewState = { authenticated: false, osType: detectOs(), sessions: [], messages: [], recommendations: [], skillUpdates: [], updatesChecking: false, updatesInstalling: false, running: false, connection: "idle" };
  private updateCandidates: UpdateCandidate[] = [];
  constructor(private readonly extensionUri: vscode.Uri, private readonly client: PlatformClient, private readonly defaultWebBaseUrl: string, private readonly storage: vscode.Memento) {}
  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view; view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "out")] }; view.webview.html = this.html(view.webview);
    if (!this.workspaceListeners.length) {
      this.workspaceListeners.push(vscode.window.onDidChangeActiveTextEditor(() => void this.refreshAsdm()), vscode.workspace.onDidChangeWorkspaceFolders(() => void this.refreshAsdm()));
    }
    let listener: vscode.Disposable;
    const disposal = view.onDidDispose(() => {
      listener.dispose();
      disposal.dispose();
      if (this.view !== view) return;
      this.view = undefined;
      this.sessionRevision++;
      this.loginAttempt?.cancel();
      this.loginAttempt = undefined;
      this.state.loginPending = false;
      this.state.userCode = undefined;
      this.sse?.close();
    });
    listener = view.webview.onDidReceiveMessage(async data => {
      if (this.view !== view) return;
      const message = parseWebviewMessage(data);
      if (!message) return;
      try { await this.handle(message); } catch (error) { if (this.view === view) this.fail(error); }
    });
    void this.refreshAsdm();
  }
  dispose(): void { this.disposed = true; this.loginAttempt?.cancel(); this.sse?.close(); this.workspaceListeners.forEach(listener => listener.dispose()); }

  private async handle(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready": case "refresh": await this.bootstrap(); break;
      case "login": await this.login(); break;
      case "logout": this.sessionRevision++; await this.storage.update("sessionKey", undefined); this.loginAttempt?.cancel(); this.sse?.close(); await this.client.logout(); this.updateCandidates = []; this.state = { ...this.state, authenticated: false, loginPending: false, userCode: undefined, sessions: [], messages: [], recommendations: [], skillUpdates: [], updatesChecking: false, updatesInstalling: false, running: false, currentRunKey: undefined, currentSessionKey: undefined }; this.sendState(); break;
      case "new-session": await this.newSession(); break;
      case "select-session": await this.selectSession(message.sessionKey); break;
      case "delete-session": {
        const answer = await vscode.window.showWarningMessage("删除这条研枢会话？", { modal: true }, "删除");
        if (answer !== "删除") break;
        await this.client.deleteSession(message.sessionKey);
        if (this.state.currentSessionKey === message.sessionKey) {
          this.resetSession();
          await this.storage.update("sessionKey", undefined);
        }
        await this.bootstrap();
        break;
      }
      case "send-message": await this.sendMessage(message.content); break;
      case "cancel-run":
        if (this.state.running && this.state.currentRunKey) {
          await this.client.cancelRun(this.state.currentRunKey).catch(error =>
            this.notice("error", error instanceof Error ? error.message : String(error)));
        }
        break;
      case "install-skill": getLogger().info(`[SkillInstall] 收到单项安装请求 runKey=${message.runKey} skillKey=${message.skillKey}`); await this.resourceOperation("正在安装 Skill…", () => this.install(message.runKey, [message.skillKey])); break;
      case "install-all": { const skillKeys = [...new Set(this.state.recommendations.filter(item => (item.runKey ?? this.state.currentRunKey) === message.runKey && (item.status === "missing" || item.status === "update")).map(item => item.skillKey))]; getLogger().info(`[SkillInstall] 收到本轮批量安装请求 runKey=${message.runKey} skillCount=${skillKeys.length} skills=${skillKeys.join(",")}`); await this.resourceOperation("正在安装 Skill…", () => this.install(message.runKey, skillKeys)); break; }
      case "open-detail": await this.openDetail(message.detailPath); break;
      case "download-wiki": await this.resourceOperation("正在下载 Wiki…", () => this.downloadWiki(message.documentIds)); break;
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
    const saved = this.state.currentSessionKey ?? this.storage.get<string>("sessionKey");
    if (saved && sessions.some(item => item.sessionKey === saved)) await this.selectSession(saved);
    else {
      this.resetSession();
      await this.storage.update("sessionKey", undefined);
    }
    this.sendState();
    if (authenticated && !this.state.messages.length) void this.checkSkillUpdates();
  }
  private async login(): Promise<void> {
    if (this.state.loginPending) return;
    this.loginAttempt?.cancel(); this.state.loginPending = true; this.state.userCode = undefined; this.state.error = undefined; this.sendState();
    const view = this.view;
    let login: DeviceLogin | undefined;
    try {
      login = await this.client.beginDeviceLogin();
      if (this.disposed || this.view !== view) { login.cancel(); return; }
      this.loginAttempt = login; this.state.userCode = login.userCode; this.sendState();
      await vscode.env.openExternal(vscode.Uri.parse(login.verificationUriComplete)); this.notice("info", "已在浏览器打开登录页面，请核对设备码");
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
    await this.storage.update("sessionKey", session.sessionKey);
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
    await this.storage.update("sessionKey", key);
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
      await this.connectRun(run.runKey);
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
      if (answer?.trim()) {
        const assistant = [...this.state.messages].reverse().find(message => message.role === "assistant" && message.runKey === runKey);
        if (assistant) assistant.content = answer;
        else this.state.messages.push({ id: `assistant-${runKey}`, role: "assistant", content: answer, runKey });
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
    const logger = getLogger();
    if (!skillKeys.length) { logger.info(`[SkillInstall] 请求无可安装项 runKey=${runKey}`); this.notice("info", "没有需要安装的 Skill"); return; }
    logger.info(`[SkillInstall] 开始安装 runKey=${runKey} osType=${this.state.osType} skillCount=${skillKeys.length} skills=${skillKeys.join(",")}`);
    const scope = await vscode.window.showQuickPick([
      ...((vscode.workspace.workspaceFolders?.length ?? 0) > 0 ? [{ label: "项目", description: ".opencode/skills", value: "project" }] : []),
      { label: "全局", description: skillDirectory(), value: "global" },
    ], { placeHolder: "选择 Skill 安装位置" });
    if (!scope) return;
    const root = scope.value === "project" ? await this.chooseProjectRoot("Skill") : undefined;
    if (scope.value === "project" && !root) return;
    const directory = skillDirectory(root);
    await this.checkSkillDirectory(directory, root);
    logger.info(`[SkillInstall] 正在创建 Bundle runKey=${runKey}`);
    const metadata = await this.client.createBundle(runKey, this.state.osType, skillKeys); const status = string(metadata.resultStatus) ?? string(metadata.status); const failures = Array.isArray(metadata.failures) ? metadata.failures.map(failureMessage).filter(Boolean) : []; const id = metadata.id ?? metadata.bundleId;
    logger.info(`[SkillInstall] Bundle 返回 runKey=${runKey} bundleId=${String(id ?? "missing")} status=${status ?? "unknown"} failureCount=${failures.length}`);
    if (status === "FAILED" || status === "UNAVAILABLE" || status === "BUILDING") throw new Error(status === "BUILDING" ? "Bundle 尚未生成完成，请稍后重试" : platformError(metadata.errorCode) ?? `Bundle 生成失败${failures.length ? `：${failures.join("；")}` : ""}`); if (status && !["AVAILABLE", "COMPLETE", "PARTIAL"].includes(status)) throw new Error(`不支持的 Bundle 状态：${status}`); const descriptor = parseBundleDescriptor(metadata); if (!descriptor.items.length) throw new Error("Bundle 没有可安装项"); if (typeof id !== "number" && typeof id !== "string") throw new Error("Bundle 缺少下载 ID");
    this.validateBundleTarget(metadata);
    const keys = descriptor.items.map(item => item.skillKey);
    const existing = await this.existingSkills(keys, directory);
    const compatibility = await this.compatibleCollisions(keys, root);
    const details = [
      `将安装到 ${directory}，包含 ${keys.join("、")}。`,
      existing.length ? `将替换：${existing.join("、")}。` : "",
      compatibility.length ? `兼容目录有同名 Skill，请核对 OpenCode 发现结果：${compatibility.join("、")}。` : "",
    ].filter(Boolean).join("\n");
    const confirmed = await vscode.window.showInformationMessage("安装 OpenCode Skill？", { modal: true, detail: details }, "安装");
    if (confirmed !== "安装") return;
    this.phase("正在下载 Skill Bundle…");
    const bundle = await this.client.downloadBundle(id);
    this.phase("正在验证并写入 Skill…");
    await this.checkSkillDirectory(directory, root);
    const installed = await this.installer.install(bundle, descriptor, directory, new Set(existing));
    await this.reportInstalled(installed, directory, "已安装", failures);
    this.state.recommendations = addInstallStatus(this.state.recommendations, await scanSkills(this.projectRoot()));
    this.sendState();
  }

  private async checkSkillDirectory(directory: string, root?: string): Promise<void> {
    if (root && !vscode.workspace.workspaceFolders?.some(folder => folder.uri.fsPath === root)) {
      throw new Error("目标项目已从工作区移除");
    }
    await realDirectory(root ?? path.parse(directory).root, directory);
  }

  private async existingSkills(keys: string[], directory: string): Promise<string[]> {
    for (const key of keys) if (!validSkillKey(key)) throw new Error(`OpenCode Skill ID 无效：${key}`);
    return keys.filter(key => {
      try { return !!lstatSync(path.join(directory, key)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    });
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
          const existing = await this.existingSkills(descriptor.items.map(item => item.skillKey), target.directory);
          const collisions = existing.filter(key => !marked.has(key));
          if (collisions.length) {
            const answer = await vscode.window.showWarningMessage(`将替换 ${target.directory} 中的本地 Skill：${collisions.join("、")}`, { modal: true }, "确认覆盖");
            if (answer !== "确认覆盖") continue;
          }
          const installed = await this.installer.install(bytes, descriptor, target.directory, new Set(existing));
          await this.reportInstalled(installed, target.directory, "已更新");
          updated ||= installed.length > 0;
        }
      }
      if (updated) this.state.recommendations = addInstallStatus(this.state.recommendations, await scanSkills(this.projectRoot()));
      this.state.updatesInstalling = false; await this.checkSkillUpdates();
    } catch (error) { this.state.updateError = error instanceof Error ? error.message : String(error); this.sendState(); this.notice("error", this.state.updateError); }
    finally { this.state.updatesInstalling = false; this.sendState(); }
  }
  private projectRoot(): string | undefined {
    const folders = vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === "file") ?? [];
    const active = vscode.window.activeTextEditor && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
    return folders.find(folder => folder.uri.toString() === active?.uri.toString())?.uri.fsPath ?? (folders.length === 1 ? folders[0]?.uri.fsPath : undefined);
  }
  private async chooseProjectRoot(resource: string): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === "file") ?? [];
    if (folders.length < 2) return folders[0]?.uri.fsPath;
    const picked = await vscode.window.showQuickPick(folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, value: folder.uri.fsPath })), { placeHolder: `选择要安装 ${resource} 的工作区` });
    return picked?.value;
  }
  private webBaseUrl(): string { return validateServiceBaseUrl(machineSetting("webBaseUrl", this.defaultWebBaseUrl)).toString(); }
  private async downloadWiki(documentIds: number[]): Promise<void> {
    const ids = [...new Set(documentIds)];
    const single = ids.length === 1;
    const filename = single ? `wiki-${ids[0]}.md` : "wiki-documents.zip";
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(os.homedir(), filename)), filters: single ? { "Markdown 文件": ["md"] } : { "ZIP 文件": ["zip"] } });
    if (!target) return;
    this.phase("正在下载并验证 Wiki…");
    const bytes = single ? await this.client.downloadWikiDocument(ids[0]!) : await this.client.downloadWikiDocuments(ids);
    this.phase("正在保存 Wiki…");
    await vscode.workspace.fs.writeFile(target, bytes);
    this.notice("info", `已下载 ${ids.length} 篇 Wiki 文档`);
  }
  private async installAsdmTool(assetId: number): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === "file")) throw new Error("请先打开本地项目，再安装 ASDM 工具包");
    const root = await this.chooseProjectRoot("ASDM");
    if (!root) return;
    const metadata = await this.client.asdmToolMetadata(assetId);
    this.phase("正在下载 ASDM 工具包…");
    const bytes = await this.client.downloadAsdmTool(assetId);
    const names = await this.asdmInstaller.install(bytes, root, assetId, async (commands, count) => {
      const answer = await vscode.window.showInformationMessage(
        `安装 ${metadata.wikiTitle ?? metadata.filename}？`,
        { modal: true, detail: `工作区：${root}\n文件：${count} 个\n命令：${commands.map(name => "/" + name).join("、")}` }, "安装",
      );
      if (answer !== "安装") return false;
      if (!vscode.workspace.workspaceFolders?.some(folder => folder.uri.fsPath === root)) throw new Error("目标项目已从工作区移除");
      this.phase("正在写入 ASDM 文件和命令…");
      return true;
    });
    if (!names) return;
    await this.refreshAsdm();
    this.notice("info", `已安装 ASDM，可在 OpenCode 中使用 ${names.map(name => "/" + name).join("、")}`);
  }

  private async refreshAsdm(): Promise<void> {
    const root = this.projectRoot();
    const revision = ++this.asdmRevision;
    this.state.asdmAssets = {};
    this.sendState();
    const assets = root ? await this.asdmInstaller.status(root).catch(() => ({})) : {};
    if (revision !== this.asdmRevision) return;
    this.state.asdmAssets = assets;
    this.sendState();
  }

  private phase(message: string): void {
    this.state.operation = message;
    this.sendState();
  }

  private async resourceOperation(label: string, operation: () => Promise<void>): Promise<void> {
    if (this.state.operation) return;
    if (!this.state.authenticated) { this.notice("error", "请先登录研途助手"); return; }
    this.phase(label);
    try { await operation(); }
    catch (error) { this.notice("error", error instanceof Error ? error.message : String(error)); }
    finally { this.state.operation = undefined; this.sendState(); }
  }
  private async openDetail(detailPath: string): Promise<void> { const base = new URL(this.webBaseUrl()); const target = new URL(detailPath, base); if (target.origin !== base.origin) throw new Error("Skill 详情链接不属于已配置的平台地址"); await vscode.env.openExternal(vscode.Uri.parse(target.toString())); }
  private fail(error: unknown): void { const message = error instanceof Error ? error.message : String(error); getLogger().error(formatDiagnosticError(error)); this.state.running = false; if (error instanceof ServiceUrlValidationError) { this.state.error = `${message}。请检查 yantuOpenCode.apiBaseUrl 和 yantuOpenCode.webBaseUrl 设置。`; this.sendState(); return; } this.state.error = message; this.sendState(); this.notice("error", message); }
  private notice(level: "info" | "error", message: string): void { void this.post({ type: "notice", level, message }); }
  private sendState(): void { void this.post({ type: "state", ...this.state }); }
  private post(message: HostMessage): Thenable<boolean> | undefined { return this.view?.webview.postMessage(message); }
  private html(webview: vscode.Webview): string { const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "main.js")); const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "main.css")); const nonce = randomBytes(16).toString("base64"); return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';"><link href="${style}" rel="stylesheet"><title>研途助手</title></head><body><div id="root"></div><script type="module" nonce="${nonce}" src="${script}"></script></body></html>`; }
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
