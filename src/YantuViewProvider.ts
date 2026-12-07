import * as vscode from "vscode";
import * as path from "node:path";
import * as os from "node:os";
import { randomBytes } from "node:crypto";
import { PlatformClient } from "./platform/PlatformClient";
import { YantuController } from "./application/YantuController";
import { getLogger, machineSetting } from "./extension";

export class YantuViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = "yantu-assistant-opencode.chatView";
  private controller?: YantuController;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly client: PlatformClient,
    private readonly defaultWebBaseUrl: string,
    private readonly storage: vscode.Memento,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.controller?.dispose();
    let selectedRoot: string | undefined;
    const roots = () => vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === "file") ?? [];
    const projectRoot = () => {
      const folders = roots();
      const active = vscode.window.activeTextEditor?.document.uri;
      return folders.find(folder => folder.uri.fsPath === selectedRoot)?.uri.fsPath ??
        (active && vscode.workspace.getWorkspaceFolder(active)?.uri.scheme === "file" ? vscode.workspace.getWorkspaceFolder(active)?.uri.fsPath : undefined) ??
        (folders.length === 1 ? folders[0].uri.fsPath : undefined);
    };
    const controller = new YantuController(this.client, {
      post: message => { void view.webview.postMessage(message); },
      log: getLogger(),
      getSession: () => this.storage.get<string>("sessionKey"),
      setSession: key => this.storage.update("sessionKey", key),
      webBaseUrl: () => machineSetting("webBaseUrl", this.defaultWebBaseUrl),
      openExternal: url => vscode.env.openExternal(vscode.Uri.parse(url)),
      confirm: async (title, detail, action) => await vscode.window.showInformationMessage(title, { modal: true, detail }, action) === action,
      choose: (items, title) => vscode.window.showQuickPick(items, { placeHolder: title }),
      projectRoot: () => projectRoot() ?? roots()[0]?.uri.fsPath,
      chooseProjectRoot: async resource => {
        const folders = roots();
        if (folders.length < 2) return folders[0]?.uri.fsPath;
        const choice = await vscode.window.showQuickPick(
          folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath })),
          { placeHolder: `选择要安装 ${resource} 的工作区` },
        );
        selectedRoot = choice?.description;
        return selectedRoot;
      },
      saveFile: async (filename, extension) => (await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(os.homedir(), filename)),
        filters: { [extension === "md" ? "Markdown 文件" : "ZIP 文件"]: [extension] },
      }))?.fsPath,
      writeFile: (file, bytes) => vscode.workspace.fs.writeFile(vscode.Uri.file(file), bytes),
      withWriteLock: (_directory, operation) => operation(),
    });
    this.controller = controller;
    const listeners = [
      view.webview.onDidReceiveMessage(message => void controller.dispatch(message)),
      vscode.window.onDidChangeActiveTextEditor(() => { selectedRoot = undefined; void controller.refreshAsdm(); }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void controller.refreshAsdm()),
    ];
    view.onDidDispose(() => {
      for (const listener of listeners) listener.dispose();
      controller.dispose();
      if (this.controller === controller) this.controller = undefined;
    });
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "out")] };
    view.webview.html = this.html(view.webview);
  }

  dispose(): void { this.controller?.dispose(); }
  private html(webview: vscode.Webview): string { const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "main.js")); const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "main.css")); const nonce = randomBytes(16).toString("base64"); return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';"><link href="${style}" rel="stylesheet"><title>研枢·研发助手</title></head><body><div id="root"></div><script type="module" nonce="${nonce}" src="${script}"></script></body></html>`; }
}
