# 研枢·研发助手 · OpenCode Desktop 原生插件

## Windows 安装

1. 解压 `yantu-assistant-opencode-desktop-0.7.12-windows.zip`，将含有 `package.json` 的目录放到一个固定位置。
2. 用 `opencode debug paths` 找到 `config` 目录，打开全局 `opencode.json` 或 `opencode.jsonc`，把插件目录的绝对路径追加到 `plugins` 数组。路径可用正斜杠，例如 `C:/Users/你的账号/OpenCodePlugins/yantu-0.7.12`。
3. 完全退出再启动 OpenCode Desktop 2.4.3。打开项目会话，从右侧面板的 **+** 菜单选择 **研枢·研发助手**。

Windows 使用原 TkCoding Windows 安装包同款研枢地址。API 为 `http://10.154.76.195/api/v1`，网页为 `http://10.154.76.195`。同一插件 ID 已保存的地址会继续优先使用，可在研枢·研发助手设置页点击 **恢复默认值** 后保存。此包从 macOS 构建，Windows 真机待验。

## 安装与试用

当前测试目标为本机 macOS Apple Silicon，OpenCode Desktop **2.4.3**，对应背景 CLI 和 GUI SDK **2.4.3**。Linux、Windows 与其他 Desktop 版本待验证。

1. 解压发布的 `yantu-assistant-opencode-desktop-0.7.12.tgz`，将其中包含 `package.json` 的目录放在稳定位置，例如 `~/.config/opencode/gui-plugins/yantu-0.7.12`。也可直接使用交付的预构建目录。
2. 在 OpenCode 的全局 `opencode.json` 或 `opencode.jsonc` 中，把该目录的**绝对路径**追加到现有 `plugins` 数组。

   ```json
   {
     "plugins": ["/Users/<你的账号>/.config/opencode/gui-plugins/yantu-0.7.12"]
   }
   ```

3. 完全退出并重新打开 OpenCode Desktop。在 **Settings → Extensions → Plugins** 检查插件，再打开一个 OpenCode 会话。从右侧面板的 **+** 菜单选择 **研枢·研发助手**，也可用命令面板中的 **打开研枢·研发助手**。
4. 在设置页的 **研枢·研发助手** 检查平台地址，回到侧栏点 **登录研枢·研发助手**。本地测试默认 API 为 `http://127.0.0.1:8090/api/v1`，网页为 `http://127.0.0.1:5173`。安装项目资源前会再次验证项目归属。远程或未验证的会话可使用平台问答、历史、Wiki 与本机全局 Skill。
5. 可以用 `shasum -a 256 -c yantu-assistant-opencode-desktop-0.7.12.tgz.sha256` 验证下载。

插件使用 Desktop 自带的 GUI 运行时。发行目录包含预构建的 GUI 和 Server 入口，员工设备可直接加载解压后的目录。飞书授权在系统浏览器完成，刷新凭据通过 Electron 安全存储加密。安装 Skill 和 ASDM 后可重新打开 OpenCode 会话核对资源。

## ASDM 原生命令

打开本机项目会话，点击 **升级 ASDM 命令** 将项目旧的命令副本迁移为动态注册。确认框会列出旧名、新全名及保留文件。只有哈希与旧清单一致的托管命令副本会被移除。原始 action、自定义命令和用户改过的旧命令会保留。

项目已有 ASDM 命令时，安装会先询问是否覆盖。确认后，当前工作区只注册新工具包的命令。取消会保留现有安装。

新装 ASDM 工具包后，可在 OpenCode 输入框键入 `/` 查看已注册的命令。优先在 OpenCode 自己的输入框调用短名（如 `/prd-code`）；遇到冲突时使用显示的全名（如 `/asdm-code-dev-prd-code`）。执行时会读取当前 action 原文件并作为附件提交，编辑源 action 不需要重新生成命令。文件已安装但命令未生效时，从侧栏选择 **刷新命令**。

迁移到 V2 后，旧 0.6.1 无法管理这份项目清单。回退版本不会重新生成已清理的旧命令，降级前需要另行备份和恢复旧项目状态。

## 升级或移除

完成正在执行的安装后，退出 Desktop，将配置中的路径切换到新版目录或移除该条目，再启动 Desktop。回退时把路径切回旧版目录。已安装的 Skill、ASDM 和 Wiki 文件保留在原有位置。移除前可在研枢·研发助手历史菜单退出登录。

## 开发构建

在仓库根目录运行 `pnpm install --frozen-lockfile`、`pnpm --dir desktop install --frozen-lockfile`、`pnpm test:desktop:types` 和 `pnpm package:desktop`。预构建目录、制品及校验文件输出到 `release/desktop/`。

### 遥测

连接研枢账号后，插件从本机 OpenCode SQLite 读取 AI 轮次、Token、工具调用及已确认的平台 Skill 使用。可验证的工作区快照用于计算文件和行数指标。上报载荷限于指标和关联标识，会话正文、工具内容、附件和代码差异留在本机。

ASDM 动态命令会把实际别名和工具集归属记录在会话元数据。OpenCode 的 ASDM 调用在研枢统一计入菜单选择（`MENU`）。旧版本暂存的 ASDM 事件会在原账号登录后补传。

成功读取已安装的平台 Skill 文件也会计入 Skill 使用。插件识别 OpenCode 的文件读取工具及直接读取文件的 `cat`，同一轮的重复读取合并，优先使用原生 Skill 调用记录。升级后会在原有采集时间范围内补查。

### 项目规约

从「规约」卡片选择「一键安装」，确认后将规约保存到项目的 `.opencode/yantu-rules/`，并加入项目 OpenCode 配置的 `instructions`。这些规约按项目常驻加载。安装后重新打开项目会话。
