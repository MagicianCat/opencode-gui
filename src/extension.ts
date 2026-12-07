import * as vscode from "vscode";
import { YantuViewProvider } from "./YantuViewProvider";
import { PlatformClient } from "./platform/PlatformClient";
import { resolveMachineSetting } from "./platform/ServiceUrl";
import { buildConfig } from "./BuildConfig";

let logger: vscode.LogOutputChannel;
export function getLogger(): vscode.LogOutputChannel { return logger; }
export function activate(context: vscode.ExtensionContext): void {
  logger = vscode.window.createOutputChannel("研枢·研发助手", { log: true }); context.subscriptions.push(logger);
  const config = () => machineSetting("apiBaseUrl", buildConfig.apiBaseUrl);
  const client = new PlatformClient({ apiBaseUrl: config, secrets: context.secrets });
  const provider = new YantuViewProvider(context.extensionUri, client, buildConfig.webBaseUrl, context.workspaceState);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(YantuViewProvider.viewType, provider), provider);
  logger.info("研枢·研发助手已激活");
}
export function deactivate(): void { logger?.info("研枢·研发助手已停用"); }
export function machineSetting(key: string, fallback: string): string { const inspected = vscode.workspace.getConfiguration("yantuOpenCode").inspect<string>(key); return inspected ? resolveMachineSetting(inspected) || fallback : fallback; }
