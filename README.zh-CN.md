# OpenHarn

[English](README.md) | [Русский](README.ru.md) | 简体中文

一个原生桌面应用，把 [OpenCode](https://opencode.ai) 变成完整的智能体工作台。
界面基于 [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh)
（DSH）：它负责工作区、会话、对话轨迹和流式输出，而 OpenCode 引擎负责
智能体循环、模型提供商、工具和工具调用。

- **无需配置 API** — 内置的 **OpenCode Free** 模型池开箱即用（55+ 个免费模型）。
- **接入自己的 API** — 通过应用内对话框（`OpenHarn → Add API Provider…`，
  `Ctrl+U`）添加任何 OpenAI 兼容的提供商（Base URL + API Key + 模型列表）。
- **原生应用** — 用 Electron 窗口包裹 Web UI：没有地址栏，服务器生命周期
  自动管理（启动时开启，关闭时停止）。

## 工作原理

```
Electron 窗口 (app/main.cjs)
  └─ 启动 Web UI 服务器 (dsh web --patch profiles/opencode.local.yml)
       └─ Cordis 补丁将内置的智能体循环替换为
          packages/opencode-bridge — 基于 OpenCode 的 AgentFactory
               └─ 启动 / 连接 `opencode serve`（引擎）
```

桥接层（[packages/opencode-bridge](packages/opencode-bridge)）把 OpenCode
引擎的每个事件（流式增量、工具调用、工具结果、权限请求、用量）投影到会话
日志中，因此 UI 呈现的是带实时轨迹的普通对话。会话映射会被持久化，所以对话
在页面刷新和应用重启后都能恢复。

## 环境要求

- [Node.js](https://nodejs.org) ≥ 20 和 npm
- [OpenCode](https://opencode.ai) **2.x** — `npm install -g @opencode/cli`
  （自动检测；旧的 1.x 版本也能运行，但不支持免费模型池中的大多数模型）

## 快速开始

```powershell
npm install
npm start          # 或者: powershell -ExecutionPolicy Bypass -File ./scripts/dev.ps1
```

应用会在自己的窗口中打开 `http://127.0.0.1:3080`。首次启动可能需要约 30 秒
（引擎启动并发现模型）。

## 安装（Windows）

在 [GitHub Releases](https://github.com/StageCodes/openharn/releases) 下载
`OpenHarn-Setup-<版本>.exe` 并运行即可。安装程序面向当前用户（无需管理员
权限），内置 OpenCode 引擎，创建开始菜单/桌面快捷方式，并带标准卸载程序。

<details>
<summary>自行构建安装程序</summary>

```powershell
npm install
npm run dist       # 发行目录 -> dist\OpenHarn-win32-x64
# 需要 Inno Setup 7 (https://jrsoftware.org/isinfo.php)：
ISCC.exe scripts\installer.iss   # -> dist\installer\OpenHarn-Setup-<版本>.exe
```
</details>

## 便携版 exe（Windows）

构建自包含的发行版 — 一个包含 `OpenHarn.exe` 的文件夹，可在任何 Windows
x64 机器上运行，无需 Node.js、npm 或全局安装的 OpenCode（引擎会从 PATH 中
查找，或在目标机器上执行 `npm install -g @opencode/cli` 安装）：

```powershell
npm install
npm run dist       # scripts/dist.ps1
```

结果位于 `dist\OpenHarn-win32-x64\` — 复制整个文件夹，双击运行
`OpenHarn.exe` 即可。首次启动可能需要约 30 秒。

> 注意：Electron 固定为 `44.11.5` 版本，因为 DSH 运行时加载器只接受特定的
> Electron 版本。

### 接入自己的 API

打开 `OpenHarn → Add API Provider…`（`Ctrl+U`），然后填写：

- **Provider ID** — 拉丁字母标识符，例如 `myprovider`
- **Base URL** — OpenAI 兼容端点，例如 `https://api.example.com/v1`
- **API Key** 和 **模型列表**（每行一个：`id | 显示名称`）

重启 OpenHarn 后，该提供商会出现在模型选择器中 **OpenCode Free** 的旁边。

## 项目结构

```
app/main.cjs              Electron 外壳：窗口、服务器生命周期、品牌、
                          字体注入、Add-API 对话框
app/preload.cjs           对话框 ↔ 主进程桥接
packages/opencode-bridge/
  lib/index.js            桥接服务：AgentFactory 注册、模型目录、
                          会话持久化
  src/agent.js            Agent 接口 + 事件投影（流式输出、工具调用、
                          权限、中断）
  src/client.js           零依赖的 OpenCode HTTP/SSE 客户端
  src/catalog.js          模型目录适配器（多提供商）
  src/inbox.js            持久化收件箱投影
  src/sessions.js         会话映射持久化（恢复）
profiles/
  opencode.template.yml   补丁覆盖模板（已提交，不含本地路径）
scripts/render-profile.mjs  生成 profiles/opencode.local.yml（已 git-ignore）
scripts/dev.ps1           开发模式启动（不带 Electron 外壳的服务器）
scripts/dist.ps1          便携版 exe 构建（见上方「便携版 exe」）
```

## 与 OpenCode 桌面应用有什么不同？

OpenCode 自带界面（TUI 和桌面应用），而且很好用。OpenHarn 采用另一种思路：
OpenCode 只作为引擎，通过其 HTTP/SSE API 使用，而周围的整个外壳来自
DeepSeek Harness — 工作区、UI 插件、会话投影和轨迹。OpenCode 不会被 fork
或修改 — 桥接层通过补丁覆盖接入。如果你喜欢 OpenCode 原生界面，直接用它
就好；OpenHarn 适合想在同一引擎外使用 DSH 外壳的人。

## 说明

- UI 外壳是上游前端的补丁构建；品牌补丁在每次启动时重新应用，因此重新安装
  依赖后依然有效。
- 引擎的会话数据库保存在 `~/.openharn/opencode-data`，与任何其他 OpenCode
  安装相互隔离。通过对话框添加的提供商记录在 `~/.openharn/providers.json`。

## 更新日志

各版本的显著变更见 [CHANGELOG.md](CHANGELOG.md)。

## 联系方式

问题与反馈：[Habr](https://habr.com/ru/users/StageCode/)（俄语）或
[issue 区](https://github.com/StageCodes/openharn/issues)。

## 许可证

[MIT](LICENSE)。字体 [Onest](https://github.com/antonkochev/onest) —
[SIL OFL 1.1](assets/OFL.txt)。
