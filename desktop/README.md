# 研途助手 · OpenCode Desktop 原生插件

## 安装与试用

当前测试目标为本机 macOS Apple Silicon，OpenCode Desktop **2.4.3**，对应背景 CLI 和 GUI SDK **2.4.3**。Linux、Windows 与其他 Desktop 版本待验证。

1. 解压发布的 `yantu-assistant-opencode-desktop-0.6.1.tgz`，将其中包含 `package.json` 的目录放在稳定位置，例如 `~/.config/opencode/gui-plugins/yantu-0.6.1`。也可直接使用交付的预构建目录。
2. 在 OpenCode 的全局 `opencode.json` 或 `opencode.jsonc` 中，把该目录的**绝对路径**追加到现有 `plugins` 数组。

   ```json
   {
     "plugins": ["/Users/<你的账号>/.config/opencode/gui-plugins/yantu-0.6.1"]
   }
   ```

3. 完全退出并重新打开 OpenCode Desktop。在 **Settings → Extensions → Plugins** 检查插件，再打开一个 OpenCode 会话。从右侧面板的 **+** 菜单选择 **研途助手**，也可用命令面板中的 **打开研途助手**。
4. 在设置页的 **研途助手** 检查平台地址，回到侧栏点 **登录研途助手**。本地测试默认 API 为 `http://127.0.0.1:8090/api/v1`，网页为 `http://127.0.0.1:5173`。安装项目资源前会再次验证项目归属。远程或未验证的会话可使用平台问答、历史、Wiki 与本机全局 Skill。
5. 可以用 `shasum -a 256 -c yantu-assistant-opencode-desktop-0.6.1.tgz.sha256` 验证下载。

插件使用 Desktop 自带的 GUI 运行时。发行目录包含一个预构建 CJS 文件，员工设备可直接加载解压后的目录。飞书授权在系统浏览器完成，刷新凭据通过 Electron 安全存储加密。安装 Skill 和 ASDM 后可重新打开 OpenCode 会话核对资源。

## 升级或移除

完成正在执行的安装后，退出 Desktop，将配置中的路径切换到新版目录或移除该条目，再启动 Desktop。回退时把路径切回旧版目录。已安装的 Skill、ASDM 和 Wiki 文件保留在原有位置。移除前可在研途助手历史菜单退出登录。

## 开发构建

在仓库根目录运行 `pnpm install --frozen-lockfile`、`pnpm --dir desktop install --frozen-lockfile`、`pnpm test:desktop:types` 和 `pnpm package:desktop`。预构建目录、制品及校验文件输出到 `release/desktop/`。
