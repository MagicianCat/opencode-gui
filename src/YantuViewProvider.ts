import * as vscode from "vscode";
import * as path from "node:path";
import * as os from "node:os";
import { existsSync, readFileSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { PlatformClient, type DeviceLogin } from "./platform/PlatformClient";
import { ServiceUrlValidationError, validateServiceBaseUrl } from "./platform/ServiceUrl";
import { SseClient, type SseEvent } from "./transport/SseClient";
import { archiveResources, parseWebviewMessage, type ChatMessage, type HostMessage, type OsType, type Recommendation, type Session, type SkillUpdate, type WebviewMessage } from "./shared/messages";
import { addInstallStatus, compareVersions, scanPlatformSkills, scanSkills, type PlatformSkill } from "./skills/SkillScanner";
import { parseBundleDescriptor, SkillInstaller } from "./skills/SkillInstaller";
import { installRules } from "./skills/RulesInstaller";
import { AsdmInstaller } from "./skills/AsdmInstaller";
import { ensureProjectIgnored } from "./skills/ProjectGitignore";
import { getLogger } from "./extension";
import { SerialTaskQueue } from "./utils/SerialTaskQueue";

interface ViewState { authenticated: boolean; loginPending?: boolean; userCode?: string; osType: OsType; sessions: Session[]; currentSessionKey?: string; currentRunKey?: string; messages: ChatMessage[]; recommendations: Recommendation[]; asdmInstalled?: boolean; skillUpdates: SkillUpdate[]; updatesChecking: boolean; updatesInstalling: boolean; updateError?: string; running: boolean; cancelled?: boolean; connection: "idle" | "connecting" | "connected" | "reconnecting" | "closed"; error?: string; }
interface UpdateCandidate extends SkillUpdate { versionIds: number[]; targets: Array<{ directory: string; scope: "project" | "global" }>; }

export class YantuViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = "yantu-assistant.chatView";
  private view?: vscode.WebviewView; private sse?: SseClient; private loginAttempt?: DeviceLogin; private disposed = false; private readonly installer = new SkillInstaller(); private readonly eventQueue = new SerialTaskQueue(error => this.fail(error));
  private runSyncTimer?: ReturnType<typeof setTimeout>;
  private runStreamToken = 0;

  private readonly asdmInstaller = new AsdmInstaller();
  private readonly ignoredAsdmRoots = new Set<string>();
  private readonly workspaceListeners: vscode.Disposable[] = [];
  private state: ViewState = { authenticated: false, osType: detectOs(), sessions: [], messages: [], recommendations: [], skillUpdates: [], updatesChecking: false, updatesInstalling: false, running: false, connection: "idle" };
  private updateCandidates: UpdateCandidate[] = [];
  constructor(private readonly extensionUri: vscode.Uri, private readonly client: PlatformClient, private readonly defaultWebBaseUrl: string,
    private readonly environmentLabel?: string, private readonly chooseEnvironment?: () => Promise<void>) {}
  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view; view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "out")] }; view.webview.html = this.html(view.webview);
    if (!this.workspaceListeners.length) { this.workspaceListeners.push(vscode.window.onDidChangeActiveTextEditor(() => this.sendState()), vscode.workspace.onDidChangeWorkspaceFolders(() => this.sendState())); }
    view.webview.onDidReceiveMessage(async data => { const message = parseWebviewMessage(data); if (!message) return; try { await this.handle(message); } catch (error) { this.fail(error); } });
  }
  dispose(): void { this.disposed = true; this.loginAttempt?.cancel(); this.closeRunStream(); this.workspaceListeners.forEach(listener => listener.dispose()); }

  private async handle(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready": case "refresh": await this.bootstrap(); break;
      case "settings": await this.chooseEnvironment?.(); break;
      case "login": await this.login(); break;
      case "logout": this.loginAttempt?.cancel(); this.closeRunStream(); await this.client.logout(); this.updateCandidates = []; this.state = { ...this.state, authenticated: false, loginPending: false, userCode: undefined, sessions: [], messages: [], recommendations: [], skillUpdates: [], updatesChecking: false, updatesInstalling: false, running: false, currentRunKey: undefined, currentSessionKey: undefined }; this.sendState(); break;
      case "new-session": await this.newSession(); break;
      case "select-session": await this.selectSession(message.sessionKey); break;
      case "delete-session": await this.client.deleteSession(message.sessionKey); await this.bootstrap(); break;
      case "send-message": await this.sendMessage(message.content); break;
      case "cancel-run": if (this.state.currentRunKey) await this.client.cancelRun(this.state.currentRunKey); break;
      case "install-skill": getLogger().info(`[SkillInstall] 收到单项安装请求 runKey=${message.runKey} skillKey=${message.skillKey}`); await this.install(message.runKey, [message.skillKey]); break;
      case "install-all": { const skillKeys = [...new Set(this.state.recommendations.filter(item => (item.runKey ?? this.state.currentRunKey) === message.runKey && (item.status === "missing" || item.status === "update")).map(item => item.skillKey))]; getLogger().info(`[SkillInstall] 收到本轮批量安装请求 runKey=${message.runKey} skillCount=${skillKeys.length} skills=${skillKeys.join(",")}`); await this.install(message.runKey, skillKeys); break; }
      case "open-detail": await this.openDetail(message.detailPath); break;
      case "download-resource-wikis": this.archiveQueue.enqueue(() => this.downloadResourceWikis(message.runKey, message.itemIds)); break;
      case "use-resource-archive": this.archiveQueue.enqueue(() => this.useResourceArchive(message.runKey, message.itemId)); break;
      case "download-wiki": await this.downloadWiki(message.documentIds); break;
      case "install-asdm-tool": await this.installAsdmTool(message.assetId); break;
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
      case "install-updates": await this.installUpdates(message.skillKeys); break;
      case "dismiss-updates": this.updateCandidates = []; this.state.skillUpdates = []; this.state.updateError = undefined; this.sendState(); break;
      case "retry-updates": await this.checkSkillUpdates(); break;
    }
  }
  private async bootstrap(): Promise<void> {
    this.state.authenticated = await this.client.restore(); this.state.error = undefined;
    if (this.state.authenticated) { this.state.sessions = await this.client.sessions(); if (this.state.currentSessionKey && this.state.sessions.some(item => item.sessionKey === this.state.currentSessionKey)) await this.selectSession(this.state.currentSessionKey); }
    this.sendState();
    if (this.state.authenticated && (!this.state.currentSessionKey || this.state.messages.length === 0)) void this.checkSkillUpdates();
  }
  private async login(): Promise<void> {
    if (this.state.loginPending) return;
    this.loginAttempt?.cancel(); this.state.loginPending = true; this.state.userCode = undefined; this.state.error = undefined; this.sendState();
    let login: DeviceLogin | undefined;
    try {
      login = await this.client.beginDeviceLogin(); this.loginAttempt = login; this.state.userCode = login.userCode; this.sendState();
      await vscode.env.openExternal(vscode.Uri.parse(login.verificationUriComplete)); this.notice("info", "已在浏览器打开登录页面，请核对设备码");
      await login.poll(); if (!this.disposed) await this.bootstrap();
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError") && !this.disposed) throw error;
    } finally {
      if (!login || this.loginAttempt === login) { this.loginAttempt = undefined; this.state.loginPending = false; this.state.userCode = undefined; if (!this.disposed) this.sendState(); }
    }
  }
  private async newSession(): Promise<void> { this.state.cancelled = false; const session = await this.client.createSession(this.state.osType); this.closeRunStream(); this.updateCandidates = []; this.state.sessions = [session, ...this.state.sessions]; this.state.currentSessionKey = session.sessionKey; this.state.currentRunKey = undefined; this.state.running = false; this.state.connection = "idle"; this.state.messages = []; this.state.recommendations = []; this.state.skillUpdates = []; this.state.updateError = undefined; this.state.updatesChecking = false; this.sendState(); void this.checkSkillUpdates(); }
  private async selectSession(key: string): Promise<void> { this.state.cancelled = false; this.closeRunStream(); const token = this.runStreamToken; this.updateCandidates = []; this.state.skillUpdates = []; this.state.updateError = undefined; const detail = await this.client.session(key); const local = await scanSkills(this.projectRoot()); if (this.disposed || token !== this.runStreamToken) return; this.state.currentSessionKey = key; this.state.messages = detail.messages; this.state.currentRunKey = detail.latestRun?.runKey ?? [...detail.messages].reverse().find(message => message.runKey)?.runKey; this.state.recommendations = addInstallStatus(detail.recommendations.map(item => normalizeRecommendation(item)).filter((item): item is Recommendation => item !== null), local); this.state.running = detail.latestRun ? ["PENDING", "RUNNING"].includes(detail.latestRun.status) : false; this.state.connection = this.state.running ? "connecting" : "idle"; this.sendState(); if (this.state.running && this.state.currentRunKey) await this.connectRun(this.state.currentRunKey); if (!detail.messages.length) void this.checkSkillUpdates(); }
  private async sendMessage(content: string): Promise<void> {
    if (!this.state.currentSessionKey) await this.newSession(); const sessionKey = this.state.currentSessionKey; if (!sessionKey) return;
    this.state.messages.push({ id: `local-${Date.now()}`, role: "user", content }); this.state.running = true; this.state.cancelled = false; this.state.error = undefined; this.sendState();
    const token = this.runStreamToken;
    const run = await this.client.sendMessage(sessionKey, content, this.state.osType);
    if (this.disposed || token !== this.runStreamToken || this.state.currentSessionKey !== sessionKey) return;
    this.state.currentRunKey = run.runKey;
    this.sendState();
    await this.connectRun(run.runKey);
  }
  private closeRunStream(): void {
    this.runStreamToken++;
    clearTimeout(this.runSyncTimer);
    const stream = this.sse;
    this.sse = undefined;
    stream?.close();
  }
  private isCurrentRun(token: number, sessionKey: string, runKey: string): boolean {
    return !this.disposed && token === this.runStreamToken &&
      this.state.currentSessionKey === sessionKey && this.state.currentRunKey === runKey;
  }
  private async connectRun(runKey: string): Promise<void> {
    this.closeRunStream();
    const token = this.runStreamToken;
    const sessionKey = this.state.currentSessionKey;
    if (!sessionKey) return;
    const headers = await this.client.authorizationHeader();
    const current = () => this.isCurrentRun(token, sessionKey, runKey);
    if (!current()) return;
    const stream = new SseClient(this.client.runEventsUrl(runKey), {
      headers, onUnauthorized: () => this.client.refreshAuthorizationHeader(),
      onEvent: event => this.eventQueue.enqueue(async () => {
        if (current() && this.sse === stream) await this.onEvent(event, runKey, sessionKey, token);
      }),
      onStateChange: state => { if (current() && this.sse === stream) { this.state.connection = state.status; this.sendState(); } },
      onError: error => { if (current() && this.sse === stream) getLogger().error(formatDiagnosticError(error)); }, logger: getLogger(),
    });
    this.sse = stream;
    stream.connect();
    this.scheduleRunSync(sessionKey, runKey, token, 5000);
  }

  private scheduleRunSync(sessionKey: string, runKey: string, token: number, delayMs: number, retries?: number): void {
    clearTimeout(this.runSyncTimer);
    this.runSyncTimer = setTimeout(() => this.eventQueue.enqueue(async () => {
      if (!this.isCurrentRun(token, sessionKey, runKey)) return;
      try {
        const detail = await this.client.session(sessionKey);
        if (!this.isCurrentRun(token, sessionKey, runKey)) return;
        const latest = detail.latestRun;
        if (latest?.runKey === runKey && ["SUCCEEDED", "FAILED", "CANCELLED"].includes(latest.status)) {
          const normalized = detail.recommendations.map(item => normalizeRecommendation(item))
            .filter((item): item is Recommendation => item !== null);
          const local = await scanSkills(this.projectRoot()).catch(() => []);
          if (!this.isCurrentRun(token, sessionKey, runKey)) return;
          this.closeRunStream();
          this.state.messages = detail.messages;
          this.state.recommendations = addInstallStatus(normalized, local);
          this.state.running = false;
          this.state.cancelled = latest.status === "CANCELLED";
          if (latest.status === "FAILED") this.state.error = latest.errorMessage ?? this.state.error ?? "Agent 运行失败";
          this.state.connection = "closed";
          this.sendState();
          return;
        }
      } catch (error) {
        getLogger().warn(`会话结果同步失败：${formatDiagnosticError(error)}`);
      }
      if (this.isCurrentRun(token, sessionKey, runKey) && (retries === undefined || retries > 0))
        this.scheduleRunSync(sessionKey, runKey, token, 5000, retries === undefined ? undefined : retries - 1);
    }), delayMs);
  }
  private async onEvent(event: SseEvent, runKey: string, sessionKey: string, token: number): Promise<void> {
    let payload: Record<string, unknown>; try { const parsed: unknown = JSON.parse(event.data); payload = record(parsed); } catch { return; }
    const type = event.event ?? string(payload.type) ?? string(payload.eventType); const data = record(payload.data ?? payload.payload ?? payload);
    if (type === "message.delta") { const delta = string(data.delta) ?? string(data.content) ?? string(data.text) ?? ""; let assistant = this.state.messages.at(-1); if (!assistant || assistant.role !== "assistant" || assistant.runKey !== runKey) { assistant = { id: string(data.messageKey) ?? `assistant-${Date.now()}`, role: "assistant", content: "", runKey }; this.state.messages.push(assistant); } assistant.content += delta; }
    else if (type === "tool.started" || type === "tool.completed" || type === "tool.failed") { return; }
    else if (type === "recommendation.completed") { const raw = Array.isArray(data.items) ? data.items : Array.isArray(payload.items) ? payload.items : []; const recommendationRunKey = string(data.runKey) ?? string(payload.runKey) ?? runKey; const recommendations = raw.map(item => normalizeRecommendation(item, recommendationRunKey)).filter((item): item is Recommendation => item !== null); const local = await scanSkills(this.projectRoot()); if (!this.isCurrentRun(token, sessionKey, runKey)) return; this.state.recommendations = [...this.state.recommendations, ...addInstallStatus(recommendations, local)]; }
    if (type === "run.completed" && this.state.currentRunKey === runKey) {
      const answer = string(data.message);
      const resources = archiveResources(data.resourceDelivery);
      if (answer?.trim() || resources.length) {
        const assistant = [...this.state.messages].reverse().find(message => message.role === "assistant" && message.runKey === runKey);
        if (assistant) {
          if (answer?.trim()) assistant.content = answer;
          assistant.archiveResources = resources;
        } else this.state.messages.push({ id: `assistant-${runKey}`, role: "assistant", content: answer ?? "", runKey, archiveResources: resources });
      }
    }
    if (type === "run.cancelled" && this.state.currentRunKey === runKey) this.state.cancelled = true;
    if (["run.completed", "run.failed", "run.cancelled", "done"].includes(type ?? "")) {
      this.state.running = false;
      this.state.connection = "closed";
      if (type === "run.failed") this.state.error = string(data.message) ?? string(data.errorMessage) ?? "Agent 运行失败";
      const stream = this.sse;
      this.sse = undefined;
      stream?.close();
      this.scheduleRunSync(sessionKey, runKey, token, 0, 3);
    }
    this.sendState();
  }
  private async install(runKey: string, skillKeys: string[]): Promise<void> {
    const logger = getLogger();
    if (!skillKeys.length) { logger.info(`[SkillInstall] 请求无可安装项 runKey=${runKey}`); this.notice("info", "没有需要安装的 Skill"); return; }
    logger.info(`[SkillInstall] 开始安装 runKey=${runKey} osType=${this.state.osType} skillCount=${skillKeys.length} skills=${skillKeys.join(",")}`);
    const scope = await vscode.window.showQuickPick(this.projectRoot() ? [{ label: "项目", description: "安装到当前项目 .codebuddy/skills", value: "project" }, { label: "全局", description: "安装到用户目录 ~/.codebuddy/skills", value: "global" }] : [{ label: "全局", description: "当前未打开项目", value: "global" }], { placeHolder: "选择 Skill 安装位置" });
    if (!scope) { logger.info(`[SkillInstall] 用户在安装范围选择阶段取消 runKey=${runKey}`); return; }
    const root = scope.value === "project" ? await this.chooseProjectRoot() : os.homedir();
    if (!root) { logger.info(`[SkillInstall] 用户在项目目录选择阶段取消 runKey=${runKey} scope=${scope.value}`); return; }
    const directory = path.join(root, ".codebuddy", "skills");
    logger.info(`[SkillInstall] 已选择目标 runKey=${runKey} scope=${scope.value} directory=${directory}`);
    const existing = skillKeys.filter(key => existsSync(path.join(directory, key)));
    if (existing.length) { logger.info(`[SkillInstall] 检测到目标冲突 runKey=${runKey} skills=${existing.join(",")}`); const answer = await vscode.window.showWarningMessage(`以下 Skill 已存在，将被覆盖：${existing.join("、")}`, { modal: true }, "确认覆盖"); if (answer !== "确认覆盖") { logger.info(`[SkillInstall] 用户取消覆盖 runKey=${runKey}`); return; } }
    const confirmed = await vscode.window.showInformationMessage(`安装 ${skillKeys.join("、")} 到 ${directory}？依赖项也会一并安装。`, { modal: true }, "安装");
    if (confirmed !== "安装") { logger.info(`[SkillInstall] 用户在最终确认阶段取消 runKey=${runKey}`); return; }
    logger.info(`[SkillInstall] 正在创建 Bundle runKey=${runKey}`);
    const metadata = await this.client.createBundle(runKey, this.state.osType, skillKeys); const status = string(metadata.resultStatus) ?? string(metadata.status); const failures = Array.isArray(metadata.failures) ? metadata.failures.map(failureMessage).filter(Boolean) : []; const id = metadata.id ?? metadata.bundleId;
    logger.info(`[SkillInstall] Bundle 返回 runKey=${runKey} bundleId=${String(id ?? "missing")} status=${status ?? "unknown"} failureCount=${failures.length}`);
    if (status === "FAILED" || status === "BUILDING") throw new Error(status === "BUILDING" ? "Bundle 尚未生成完成" : `Bundle 生成失败${failures.length ? `：${failures.join("；")}` : ""}`); if (status && !["AVAILABLE", "COMPLETE", "PARTIAL"].includes(status)) throw new Error(`不支持的 Bundle 状态：${status}`); if (failures.length) this.notice("error", `部分 Skill 无法打包：${failures.join("；")}`); const descriptor = parseBundleDescriptor(metadata); if (!descriptor.items.length) throw new Error("Bundle 没有可安装项"); if (typeof id !== "number" && typeof id !== "string") throw new Error("Bundle 缺少下载 ID");
    logger.info(`[SkillInstall] 正在下载 Bundle runKey=${runKey} bundleId=${id} itemCount=${descriptor.items.length}`);
    const bundle = await this.client.downloadBundle(id);
    logger.info(`[SkillInstall] Bundle 下载完成 runKey=${runKey} bundleId=${id} bytes=${bundle.byteLength}`);
    logger.info(`[SkillInstall] 正在写入 Skill runKey=${runKey} directory=${directory}`);
    const installed = await this.installer.install(bundle, descriptor, directory);
    if (scope.value === "project") await ensureProjectIgnored(root, ".codebuddy");
    logger.info(`[SkillInstall] 安装完成 runKey=${runKey} directory=${directory} installed=${installed.join(",")}`);
    this.notice("info", `已安装：${installed.join("、")}`); this.state.recommendations = addInstallStatus(this.state.recommendations, await scanSkills(this.projectRoot())); this.sendState();
  }
  private async checkSkillUpdates(): Promise<void> {
    if (!this.state.authenticated || this.state.updatesInstalling) return;
    this.state.updatesChecking = true; this.state.updateError = undefined; this.sendState();
    try {
      const local = await scanPlatformSkills(this.projectRoot());
      if (!local.length) { this.updateCandidates = []; this.state.skillUpdates = []; return; }
      const latest = await this.client.checkSkillUpdates(this.state.osType, [...new Set(local.map(item => item.skillKey))]);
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
    } catch (error) { this.state.updatesChecking = false; this.state.updateError = error instanceof Error ? error.message : String(error); this.sendState(); }
    finally { this.state.updatesChecking = false; this.sendState(); }
  }
  private async installUpdates(skillKeys: string[]): Promise<void> {
    const selected = this.updateCandidates.filter(item => skillKeys.includes(item.skillKey)); if (!selected.length) return;
    this.state.updatesInstalling = true; this.state.updateError = undefined; this.sendState();
    try {
      const targets = new Map<string, { directory: string; candidates: UpdateCandidate[] }>();
      for (const candidate of selected) for (const target of candidate.targets) { const directory = path.dirname(target.directory); const current = targets.get(directory) ?? { directory, candidates: [] }; if (!current.candidates.includes(candidate)) current.candidates.push(candidate); targets.set(directory, current); }
      const bundleCache = new Map<string, { bytes: Buffer; descriptor: ReturnType<typeof parseBundleDescriptor> }>();
      for (const target of targets.values()) {
        const ids = target.candidates.map(item => item.latestVersionId);
        for (let offset = 0; offset < ids.length; offset += 50) {
          const chunk = ids.slice(offset, offset + 50); const cacheKey = chunk.join(","); let bundle = bundleCache.get(cacheKey);
          if (!bundle) { const metadata = await this.client.createSkillUpdateBundle(this.state.osType, chunk); const descriptor = parseBundleDescriptor(metadata); if (!descriptor.items.length) throw new Error("更新 Bundle 没有可安装项"); const status = string(metadata.resultStatus) ?? string(metadata.status); if (status === "FAILED" || status === "BUILDING") throw new Error(status === "BUILDING" ? "更新 Bundle 尚未生成完成" : "更新 Bundle 生成失败"); const id = metadata.id ?? metadata.bundleId; if (typeof id !== "number" && typeof id !== "string") throw new Error("更新 Bundle 缺少下载 ID"); bundle = { bytes: await this.client.downloadBundle(id), descriptor }; bundleCache.set(cacheKey, bundle); }
          const { bytes, descriptor } = bundle;
          const collisions = await this.unmarkedCollisions(descriptor.items.map(item => item.skillKey), target.directory); if (collisions.length) { const answer = await vscode.window.showWarningMessage(`目标目录存在非平台安装的 Skill，将被覆盖：${collisions.join("、")}`, { modal: true }, "确认覆盖"); if (answer !== "确认覆盖") continue; }
          await this.installer.install(bytes, descriptor, target.directory);
          if (target.candidates.some(candidate => candidate.targets.some(location => location.directory === path.join(target.directory, candidate.skillKey) && location.scope === "project"))) await ensureProjectIgnored(path.dirname(path.dirname(target.directory)), ".codebuddy");
        }
      }
      this.notice("info", `已更新 ${selected.map(item => item.skillKey).join("、")}`); this.state.updatesInstalling = false; await this.checkSkillUpdates();
    } catch (error) { this.state.updateError = error instanceof Error ? error.message : String(error); this.sendState(); this.notice("error", this.state.updateError); }
    finally { this.state.updatesInstalling = false; this.sendState(); }
  }
  private async unmarkedCollisions(skillKeys: string[], directory: string): Promise<string[]> { const collisions: string[] = []; for (const key of skillKeys) { const target = path.join(directory, key); if (!existsSync(target)) continue; try { const marker = JSON.parse(readFileSync(path.join(target, ".yantu-platform-skill.json"), "utf8")) as Record<string, unknown>; if (marker.source === "yantu-platform") continue; } catch { /* no marker */ } collisions.push(key); } return collisions; }
  private projectRoot(): string | undefined { const active = vscode.window.activeTextEditor && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri); return active?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath; }
  private async chooseProjectRoot(placeHolder = "选择要安装 Skill 的工作区"): Promise<string | undefined> { const active = vscode.window.activeTextEditor && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri); if (active) return active.uri.fsPath; const folders = vscode.workspace.workspaceFolders ?? []; if (folders.length <= 1) return folders[0]?.uri.fsPath; const picked = await vscode.window.showQuickPick(folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, value: folder.uri.fsPath })), { placeHolder }); return picked?.value; }
  private webBaseUrl(): string { return validateServiceBaseUrl(this.defaultWebBaseUrl).toString(); }
  private readonly archiveQueue = new SerialTaskQueue(error => this.fail(error));

  private async useResourceArchive(runKey: string, itemId: string): Promise<void> {
    const item = this.state.messages.find(message => message.role === "assistant" && message.runKey === runKey &&
      message.archiveResources?.some(resource => resource.itemId === itemId))?.archiveResources?.find(resource => resource.itemId === itemId);
    if (!item) throw new Error("当前会话没有该资源，请重新查询");
    if (item.type === "ASDM-TOOL") {
      await this.installAsdmTool(item.assetId, async () => (await this.client.downloadResourceArchive(runKey, itemId)).bytes);
      return;
    }
    if (item.type === "DOCUMENT" || item.type === "CONTEXT") {
      const isWiki = item.type === "DOCUMENT";
      const extension = isWiki ? "md" : "zip";
      const archive = await this.client.downloadResourceArchive(runKey, itemId);
      const name = (archive.filename ?? item.title).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 160);
      const filename = name.toLowerCase().endsWith(`.${extension}`) ? name : `${name || (isWiki ? "Wiki 文档" : "上下文包")}.${extension}`;
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(os.homedir(), filename)), filters: isWiki ? { "Markdown 文件": ["md"] } : { "ZIP 文件": ["zip"] },
      });
      if (!target) return;
      await vscode.workspace.fs.writeFile(target, archive.bytes);
      void vscode.window.showInformationMessage(isWiki ? "Wiki 文档已保存" : "上下文 ZIP 已保存");
      return;
    }

    const global = { label: "全局", description: "安装到 ~/.codebuddy/rules", value: "global" };
    const project = { label: "项目", description: "安装到项目的 .codebuddy/rules", value: "project" };
    const scope = await vscode.window.showQuickPick(vscode.workspace.workspaceFolders?.length ? [project, global] : [global],
      { placeHolder: "选择规约安装位置" });
    if (!scope) return;
    const root = scope.value === "project" ? await this.chooseProjectRoot("选择要安装规约的工作区") : os.homedir();
    if (!root) return;
    const { bytes } = await this.client.downloadResourceArchive(runKey, itemId);
    const count = await installRules(bytes, root, async names =>
      await vscode.window.showWarningMessage(
        `目标位置已有 ${names.length} 个同名规约文件（${names.slice(0, 5).join("、")}${names.length > 5 ? "…" : ""}），是否覆盖？`,
        { modal: true }, "确认覆盖",
      ) === "确认覆盖");
    if (count !== undefined) void vscode.window.showInformationMessage(
      `已安装 ${count} 个规约文件到${scope.label}的 .codebuddy/rules 文件夹`,
    );
  }

  private async downloadResourceWikis(runKey: string, itemIds: string[]): Promise<void> {
    const ids = [...new Set(itemIds)];
    const items = this.state.messages.filter(message => message.role === "assistant" && message.runKey === runKey)
      .flatMap(message => message.archiveResources ?? []);
    if (ids.some(id => !items.some(item => item.itemId === id && item.type === "DOCUMENT")))
      throw new Error("当前会话没有该 Wiki 文档，请重新查询");
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), "wiki-documents.zip")), filters: { "ZIP 文件": ["zip"] },
    });
    if (!target) return;
    await vscode.workspace.fs.writeFile(target, await this.client.downloadResourceWikis(runKey, ids));
    void vscode.window.showInformationMessage(`已下载 ${ids.length} 篇 Wiki 文档`);
  }

  private async downloadWiki(documentIds: number[]): Promise<void> {
    const ids = [...new Set(documentIds)];
    const single = ids.length === 1;
    const filename = single ? `wiki-${ids[0]}.md` : "wiki-documents.zip";
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(os.homedir(), filename)), filters: single ? { "Markdown 文件": ["md"] } : { "ZIP 文件": ["zip"] } });
    if (!target) return;
    const bytes = single ? await this.client.downloadWikiDocument(ids[0]!) : await this.client.downloadWikiDocuments(ids);
    await vscode.workspace.fs.writeFile(target, bytes);
    this.notice("info", `已下载 ${ids.length} 篇 Wiki 文档`);
  }
  private async installAsdmTool(assetId: number | undefined, download?: () => Promise<Buffer>): Promise<void> {
    const projectRoot = this.projectRoot();
    if (!projectRoot) { void vscode.window.showErrorMessage("请先打开项目，再安装 ASDM 工具包"); return; }
    if (existsSync(path.join(projectRoot, ".asdm")) || existsSync(path.join(projectRoot, ".codebuddy", "commands"))) {
      const answer = await vscode.window.showWarningMessage("安装将替换项目中的 .asdm，并清空重建 .codebuddy/commands。是否继续？", { modal: true }, "确认覆盖");
      if (answer !== "确认覆盖") return;
    }
    const archive = download ? await download() : await this.client.downloadAsdmTool(assetId!);
    await this.asdmInstaller.install(archive, projectRoot, assetId);
    this.sendState();
    void vscode.window.showInformationMessage("ASDM 工具包已安装到当前项目的 .asdm 文件夹");
  }
  private async openDetail(detailPath: string): Promise<void> { const base = new URL(this.webBaseUrl()); const target = new URL(detailPath, base); if (target.origin !== base.origin) throw new Error("Skill 详情链接不属于已配置的平台地址"); await vscode.env.openExternal(vscode.Uri.parse(target.toString())); }
  private fail(error: unknown): void { const message = error instanceof Error ? error.message : String(error); getLogger().error(formatDiagnosticError(error)); this.state.running = false; if (error instanceof ServiceUrlValidationError) { this.state.error = undefined; this.sendState(); return; } this.state.error = message; this.sendState(); this.notice("error", message); }
  private notice(level: "info" | "error", message: string): void { void this.post({ type: "notice", level, message }); }
  private sendState(): void {
    const root = this.projectRoot();
    try { this.state.asdmInstalled = !!root && statSync(path.join(root, ".asdm")).isDirectory(); } catch { this.state.asdmInstalled = false; }
    if (root && this.state.asdmInstalled && !this.ignoredAsdmRoots.has(root)) {
      this.ignoredAsdmRoots.add(root);
      void this.asdmInstaller.ensureIgnored(root).catch(error => { this.ignoredAsdmRoots.delete(root); getLogger().error(formatDiagnosticError(error)); });
    }
    void this.post({ type: "state", ...this.state, environmentLabel: this.environmentLabel });
  }
  private post(message: HostMessage): Thenable<boolean> | undefined { return this.view?.webview.postMessage(message); }
  private html(webview: vscode.Webview): string { const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "main.js")); const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "main.css")); const nonce = randomBytes(16).toString("base64"); return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';"><link href="${style}" rel="stylesheet"><title>研枢·研发助手</title></head><body><div id="root"></div><script type="module" nonce="${nonce}" src="${script}"></script></body></html>`; }
}
function detectOs(): OsType { return process.platform === "win32" ? "WINDOWS" : process.platform === "darwin" ? "MACOS" : "LINUX"; }
function record(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }
function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function normalizeRecommendation(value: unknown, fallbackRunKey?: string): Recommendation | null { const item = record(value); const skillKey = string(item.skillKey) ?? string(item.key); if (!skillKey) return null; return { skillKey, runKey: string(item.runKey) ?? fallbackRunKey, name: string(item.name), description: string(item.description), version: string(item.version), versionId: typeof item.versionId === "number" ? item.versionId : undefined, reason: string(item.reason), detailPath: string(item.detailPath), status: "missing" }; }
function failureMessage(value: unknown): string { const failure = record(value); const key = string(failure.skillKey); const message = string(failure.message) ?? string(failure.reason) ?? string(failure.errorMessage); return [key, message].filter(Boolean).join(": "); }
function isCurrent(local: PlatformSkill, latestVersion: string, latestVersionId: number): boolean { if (local.skillVersionId !== undefined && local.skillVersionId === latestVersionId) return true; return compareVersions(local.version, latestVersion) >= 0; }
function toPublicUpdate(candidate: UpdateCandidate): SkillUpdate { return { skillKey: candidate.skillKey, name: candidate.name, localVersion: candidate.localVersion, latestVersion: candidate.latestVersion, latestVersionId: candidate.latestVersionId, scopes: candidate.scopes, installing: false }; }
function formatDiagnosticError(error: unknown): string { if (!(error instanceof Error)) return String(error); const cause = error.cause instanceof Error ? `\nCaused by: ${error.cause.stack ?? error.cause.message}` : error.cause === undefined ? "" : `\nCaused by: ${String(error.cause)}`; return `${error.stack ?? `${error.name}: ${error.message}`}${cause}`; }
