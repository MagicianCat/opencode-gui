# 研途助手 · OpenCode Desktop

当前交付是 OpenCode Desktop 2.4.3 原生插件。安装、连接研枢、编译打包和回退方式见 [Desktop 原生插件说明](desktop/README.md)。

## 旧 VS Code 适配器

研途助手在 VS Code 的侧边栏连接研枢平台。登录后可以流式问答、查看历史会话、安装推荐 Skill、下载引用的 Wiki 文档和安装 ASDM 工具包。OpenCode 在项目或用户配置目录读取安装后的资源。

### macOS 安装

在 VS Code 1.85 或更新版本打开命令面板，选择 **Extensions: Install from VSIX…**，然后选择对应架构的 VSIX。也可以运行：

```sh
code --install-extension ./release/macos/yantu-assistant-opencode-0.5.13-darwin-arm64.vsix
```

打开本地项目，点击活动栏的 **研途助手**，使用浏览器完成飞书设备码授权。本地构建默认连接 `http://127.0.0.1:8090/api/v1` 和 `http://127.0.0.1:5173`，可以在 VS Code 用户设置中用 `yantuOpenCode.apiBaseUrl` 和 `yantuOpenCode.webBaseUrl` 覆盖。服务端构建使用 `config/environments/server.json`。

### 验证资源

- 项目 Skill 位于 `.opencode/skills/<id>/SKILL.md`。全局 Skill 位于 `~/.config/opencode/skills/<id>/SKILL.md`，配置了 `XDG_CONFIG_HOME` 时使用其下的 `opencode/skills`。在项目目录运行 `opencode debug skill` 可检查发现结果。
- ASDM 安装保留包内 `.asdm/` 文件，并在 `.opencode/commands/` 生成包含 action 正文的命令。重新打开 OpenCode，在输入区键入 `/` 查看命令，也可以运行 `opencode debug config` 查看模板。
- Wiki 单篇保存为 Markdown，批量最多 20 篇并保存为 ZIP。
- VSIX 的宿主是 VS Code。OpenCode CLI 或 Desktop 可读取安装的资源，侧边栏由编辑器加载。资源发现验证使用 OpenCode 1.18.25。

### 本地构建

```sh
pnpm install --frozen-lockfile
pnpm test
mkdir -p release/macos
YANTU_BUILD_PROFILE=local pnpm package --no-dependencies --target darwin-arm64 -o release/macos/yantu-assistant-opencode-0.5.13-darwin-arm64.vsix
```

Apple Silicon 使用 `darwin-arm64`，Intel Mac 使用 `darwin-x64`。
