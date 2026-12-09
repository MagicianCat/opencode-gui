import * as vscode from "vscode";
import * as os from "node:os";
import * as path from "node:path";
import { TelemetryQueue } from "./telemetry/TelemetryQueue";
import { GenerationStateStore } from "./telemetry/generation/GenerationStateStore";
import { YantuViewProvider } from "./YantuViewProvider";
import { PlatformClient } from "./platform/PlatformClient";
import { resolveMachineSetting } from "./platform/ServiceUrl";
import { TelemetryUploader } from "./telemetry/TelemetryUploader";
import { ensureCodeBuddyHook } from "./telemetry/CodeBuddyHookInstaller";
import { ensureClientInstallationId } from "./telemetry/ClientInstallationId";
import { GenerationTelemetry } from "./telemetry/generation/GenerationTelemetry";
import { buildConfig } from "./BuildConfig";
import { CodeBuddyLogSkillMonitor } from "./telemetry/CodeBuddyLogSkillMonitor";

const ENVIRONMENT_KEY = "yantuAssistant.serverEnvironment";
const productionUrl = "https://yanshu.tkpension.internal";

let logger: vscode.LogOutputChannel;
export function getLogger(): vscode.LogOutputChannel { return logger; }
export function activate(context: vscode.ExtensionContext): void {
  logger = vscode.window.createOutputChannel("研枢·研发助手", { log: true }); context.subscriptions.push(logger);
  const production = buildConfig.serverBuild && context.globalState.get(ENVIRONMENT_KEY) !== "test";
  const environmentLabel = buildConfig.serverBuild ? (production ? "正式服" : "测试服") : undefined;
  const apiBaseUrl = buildConfig.serverBuild
    ? (production ? `${productionUrl}/api/v1` : buildConfig.apiBaseUrl)
    : machineSetting("apiBaseUrl", buildConfig.apiBaseUrl);
  const webBaseUrl = buildConfig.serverBuild
    ? (production ? productionUrl : buildConfig.webBaseUrl)
    : machineSetting("webBaseUrl", buildConfig.webBaseUrl);
  // Bind each extension host to one server for its lifetime, including in-flight requests.
  const client = new PlatformClient({
    apiBaseUrl: () => apiBaseUrl, secrets: context.secrets,
    tokenKey: production ? "yantuAssistant.production.refreshToken" : undefined,
  });
  const home = os.homedir();
  const telemetryRoot = production ? path.join(home, ".codebuddy", "yantu-assistant", "telemetry-production") : undefined;
  const queue = new TelemetryQueue(home, telemetryRoot);
  const generationStore = new GenerationStateStore(home, telemetryRoot);
  void ensureClientInstallationId(context).then(
    id => logger.info(`clientInstallationId 已就绪：${id}`),
    error => logger.error(`clientInstallationId 初始化失败：${error}`));
  const telemetry = new TelemetryUploader(client, { info: message => logger.info(message),
    error: error => logger.error(String(error)) }, queue);
  telemetry.start(); context.subscriptions.push(telemetry);
  const logSkillMonitor = new CodeBuddyLogSkillMonitor({ info: message => logger.info(message), error: message => logger.error(message) }, {
    queue, generationStore, notBeforeMs: production ? Date.now() : undefined,
    activeWorkspaceDirectory: vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0]?.uri.fsPath : undefined,
    structuredEnabled: vscode.workspace.getConfiguration("yantuAssistant").get<boolean>("structuredTelemetryEnabled", true),
  });
  logSkillMonitor.start(); context.subscriptions.push(logSkillMonitor);
  const generationTelemetry = new GenerationTelemetry(client, { error: error => logger.error(String(error)) }, undefined, generationStore);
  generationTelemetry.start(); context.subscriptions.push(generationTelemetry);
  if (!production && vscode.workspace.getConfiguration("yantuAssistant").get<boolean>("telemetryHookCompatibilityMode", false)) {
    void ensureCodeBuddyHook(context.extensionUri, { info: message => logger.info(message), error: message => logger.error(message) }).then(async result => {
      if (!result.restartRequired) return;
      const action = await vscode.window.showInformationMessage("研枢·研发助手兼容采样组件已安装，需要重启 CodeBuddy 后生效。", "立即重启", "稍后");
      if (action === "立即重启") await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }, error => logger.error(`CodeBuddy Hook 兼容模式安装失败：${error instanceof Error ? error.message : String(error)}`));
  }
  const chooseEnvironment = async () => {
    const options = [
      { label: "测试服", description: buildConfig.webBaseUrl, key: "test" },
      { label: "正式服", description: productionUrl, key: "production" },
    ];
    const selected = await vscode.window.showQuickPick(options.map(option => ({
      ...option, detail: option.label === environmentLabel ? "当前环境" : undefined,
    })), { placeHolder: "选择研枢服务环境" });
    if (!selected || selected.label === environmentLabel) return;
    const choice = await vscode.window.showInformationMessage(
      `切换到${selected.label}需要重新加载当前窗口。`, { modal: true }, "切换并重新加载",
    );
    if (choice !== "切换并重新加载") return;
    await context.globalState.update(ENVIRONMENT_KEY, selected.key);
    await vscode.commands.executeCommand("workbench.action.reloadWindow");
  };
  const provider = new YantuViewProvider(context.extensionUri, client, webBaseUrl,
    environmentLabel, environmentLabel ? chooseEnvironment : undefined);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(YantuViewProvider.viewType, provider), provider);
  logger.info("研枢·研发助手已激活");
}
export function deactivate(): void { logger?.info("研枢·研发助手已停用"); }
export function machineSetting(key: string, fallback: string): string { const inspected = vscode.workspace.getConfiguration("yantuAssistant").inspect<string>(key); return inspected ? resolveMachineSetting(inspected) || fallback : fallback; }
