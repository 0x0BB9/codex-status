# Codex Status Floater

[English](README.md) | 简体中文

## 在 Codex 对话中切换账号

正式版首次启动时默认注册 MCP，请重启 Codex 并保持浮窗运行。可在「更多 → Codex MCP」关闭，之后启动会保留关闭状态。使用内置程序的 `--floater-mcp` 标准输入输出模式，不监听网络端口。开关会同步修改 Codex 主配置及已有的 ChatGPT 配置快照中的 `mcp_servers.codex_status_floater`，卸载或移动应用前请先关闭。

- 「查看当前账号和所有账号额度」：`get_current_account`、`list_accounts`、`get_quotas`。返回浮窗最近读取的额度，不是即时强制刷新。未知不等于用完。
- 「推荐一个备用账号」：`recommend_account`。按五小时剩余额度优先，周额度用于同分比较。
- 「帮我切换到某个账号」：先查询列表，再用返回的 id 调用 `switch_account`。上一次成功切换后可用 `switch_previous` 回切。

对话可读取显示名称、匿名 ID、连接类型及额度；使用隐私模式可改为编号。状态快照临时存放在 Codex 目录下的 `status-floater/mcp-view.json`，不含密钥或登录令牌。明确指定目标后无需操作浮窗。目标不明确时应先在聊天里确认。切换工具要求调用方传入 `confirmed: true`，这不是身份验证，只应接入可信客户端。验证成功后若开启自动重启，会等待 3 秒再重启 Codex。请先保存工作。

Codex Status Floater 是一个基于 Tauri 的轻量悬浮状态看板，主要解决两个问题：

- 随时查看当前 ChatGPT / Codex 使用额度
- 集中关注多个项目中最近任务的状态变化

应用通过官方 `codex app-server` 接口读取数据，可以固定在主工作区旁边使用。发布版安装包内置官方 Codex 原生二进制作为本地 sidecar，接收方不需要额外安装 Node.js、npm、pnpm 或 Codex CLI。

## 主要功能

- 展示当前账号、登录方式和套餐信息
- 保存多个本地 Codex 账号并一键切换
- 导入或手动添加 OpenAI Responses 兼容 API 连接，并在 Plus 与 API 连接之间切换
- 标记失效账号，并支持重新登录或安全删除非当前账号
- 展示五小时和一周额度的使用比例、重置时间，以及可用重置次数和最近到期时间
- 根据最近活动时间排列任务
- 提供本地任务看板：关注置顶、备注、项目、优先级和阶段
- 接收 `thread/status/changed` 等实时任务状态通知
- 支持系统托盘、全局快捷键、透明悬浮和拖拽吸边
- 停靠到屏幕右侧后自动收起为额度胶囊；鼠标经过不会打扰，点击胶囊才恢复完整看板
- 提供多套浅色主题，并记住用户选择
- Windows 与 macOS 均支持应用内检查、下载、安装新版并自动重启
- 更新重启后显示一次升级结果和本次更新内容
- 启动本地 `codex app-server` 时显示精简运行日志

## 账号切换

应用内置本地账号管理逻辑，不依赖 `codex-auth`。

- 已保存账号位于 `~/.codex/accounts/`。
- 当前生效账号仍然使用 Codex 标准文件 `~/.codex/auth.json`。
- 添加、保存或切换账号前，应用会自动启用文件形式的 Codex 凭据存储，并在修改配置前创建备份。
- 点击“登录添加账号”后，应用会启动官方 Codex app-server 登录流程，并在登录完成后保存账号快照。
- 点击“保存当前账号”后，应用会把当前 Codex 登录凭据保存为本地账号快照。
- 点击 Plus 账号的“切换”后，应用会先保存当前账号的最新 token，再替换 `auth.json`，然后刷新 Codex 并验证目标账号。
- 如果验证失败，应用会自动恢复原账号，避免 Codex 停留在退出登录状态。
- 验证失败的目标账号会标记为“需要重新登录”；重新登录成功后自动清除标记。
- 非当前账号可以二次确认删除；当前正在使用的账号不会提供删除入口。
- API Key 长期保存在 macOS 钥匙串或 Windows 凭据管理器；账号列表只记录末四位提示，不保存明文 Key。
- 激活 API 连接时保留 Plus 登录，切换模型 provider 和本地模型目录；切回 Plus 时恢复 GPT 配置，并保留旧聊天所需的无 Key 服务商定义。
- 切换连接后请从浮窗重启官方客户端。兼容桥默认列出所有服务商的聊天，只读检查聊天文件。继续或派生其他服务商的聊天时，请切回原连接或新建聊天。
- 兼容桥启用期间，悬浮工具顶部显示官方客户端任务的处理中、重试、失败和完成状态，服务端繁忙时会显示重试进度。
- API Key 激活期间只会临时写入权限为当前用户可读的 provider 配置，连接备份会剔除该 bearer token。
- 平时不显示独立历史模块；切换保护发现异常时显示“找回记录”，可跨服务商查询、查看正文、导出 JSON 和确认取消归档。
- 切换前备份可读取的本地聊天文件，切换后及官方客户端重启后按任务 ID 检查历史变化。异常会提示检查历史，不会自动取消归档或改绑服务商。
- 切换验证成功后，可以在账号面板中重启 macOS 或 Windows 上的官方 Codex 客户端。新版 ChatGPT 桌面端可能保留独立宿主会话，仍需在官方客户端中进行一次确认。

完整的文件结构、切换流程、备份、兼容性和限制说明见 [账号切换文档](docs/account-switching.md)。

## 本地任务看板

任务看板中的标记只保存在本机，不会修改 Codex 的真实任务状态。

- 将重要任务标记为关注，使其置顶并高亮显示。
- 添加“等接口”“等设计”或“今日处理”等本地备注。
- 按项目、优先级和阶段分类，并按照这些字段对看板分组。

存储位置和字段说明见 [任务看板文档](docs/thread-board.md)。

## 打包与分发

macOS App/DMG 和 Windows NSIS/MSI 的构建、签名及分发说明见 [打包分发文档](docs/distribution.md)。Windows 平台的行为差异和构建步骤见 [Windows 文档](docs/windows.md)。

版本变化见 [更新日志](CHANGELOG.md)。

## 应用更新

点击页面顶部的版本号可以手动检查更新，应用启动后也会静默检查一次。

- Windows 与 macOS 检查到新版后，均可在应用内下载安装，安装完成后自动重启。
- 更新重启后会显示一次来源版本、目标版本和 Release Notes，并提供完整日志入口。
- macOS 使用应用内更新前，请先把 App 复制到 `/Applications`，不要直接从 DMG 中运行。
- 更新包使用独立的 Tauri 签名进行完整性验证；该签名与 Windows 发布者证书、macOS Developer ID 是不同的安全机制。
- macOS 首次升级到支持自动安装的版本时仍需手动替换一次；之后才能使用应用内更新。

## 本地网页预览

运行：

```bash
pnpm dev
```

网页模式仅用于预览界面。实时 Codex 数据需要通过 Tauri 的 stdio 桥接读取，因为本地 app-server 不接受浏览器发起的 WebSocket 握手。

## 运行 Tauri 桌面版

在项目目录中运行：

```bash
pnpm install
pnpm tauri dev
```

Tauri 桌面外壳提供以下能力：

- 窗口始终置顶
- 以透明悬浮工具窗口显示
- 通过系统托盘显示、隐藏或退出应用
- macOS 使用 `Option + Space`，Windows 使用 `Ctrl + Alt + Space` 全局显示或隐藏窗口
- 窗口拖到屏幕边缘附近时自动吸附
- 闲置后降低透明度，停靠右侧时自动收起为额度胶囊
- 以窄侧边工具窗口形式展示
- 优先通过 stdio 启动安装包内置的官方 `codex app-server` sidecar，并将已安装桌面客户端和系统 PATH 作为兼容回退方案
- 通过 Tauri 命令管理本地 Codex 账号快照

## 重置次数数据

五小时和一周额度、账号及任务数据仍来自官方 `codex app-server`。由于当前 app-server 协议不提供可用重置次数，应用仅为这一项读取当前 `auth.json` 的登录态，并只读请求 ChatGPT 的额度重置端点。Token、账号 ID 和原始响应不会写入应用状态文件或日志；接口不可用或返回结构变化时，只隐藏重置次数，不影响其他看板功能。

## 构建说明

- `.cargo/config.toml` 将 Cargo 指向 `rsproxy` sparse 索引，提高中国大陆网络环境下下载 Rust crate 的稳定性。
- `src-tauri/patches/` 包含 `cookie`、`tauri-utils` 和 `tauri` 的本地补丁。
- 这些补丁只收窄少数范围过宽的泛型 `From<T>` 实现，使项目可以在当前 Rust 工具链上正常编译，不改变应用所需的运行行为。

## 重新生成协议类型

Codex 更新 app-server 协议后，可以运行以下命令重新生成 TypeScript 类型：

```bash
pnpm protocol:generate
```
