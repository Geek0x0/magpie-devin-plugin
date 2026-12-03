# @magpie-community/opencode-devin-acp

通过 ACP（Agent Client Protocol）接入本机 Devin CLI。插件运行真实的 `devin acp` 进程，Agent 循环、工具调用与模型路由都在 Devin 自己的 CLI 内完成。Provider id：`devin-acp`。

仅支持 [magpie](https://usemagpie.ai)，没有 OpenCode 2.x 入口。

## 前置条件

- 已安装 `devin` CLI 并在 `PATH` 中（或设置 `DEVIN_ACP_CLI_PATH`）。
- 先执行 `devin auth login`。插件只检测登录状态；未登录或过期时返回 401 并带 `X-Magpie-Sign-In: expired`。
- 沙箱前置条件由 `devin` CLI 自身决定（Linux 上通常是 `bwrap`，macOS 用 seatbelt），插件只负责传 `--sandbox`。

## 运行方式

- 只支持 in-process（`--process-model in-process`），不使用 daemon，也不使用 `session/load`。
- 默认开启 `--sandbox`。沙箱启动失败时插件返回 503 `api_error`，并提示安装 bubblewrap 或关闭 `sandbox`（依据 devin 返回的错误信息识别），不会自动改为无沙箱重试。
- 状态目录：`$XDG_CACHE_HOME/magpie/devin-acp`（缺省 `~/.cache/magpie/devin-acp`），绝不写入项目目录。`ws/` 下超过 24 小时的残留会话工作目录会在首个会话启动时清理。

## 选项

键名均为小写。

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `bypass` | `true` | 选择 Devin 的会话模式：开启为 `bypass`，关闭为 `accept-edits`。它不控制审批：插件始终自动批准权限请求（选第一个 allow 选项），关闭此项也不会停止自动批准 |
| `thinking` | `true` | 输出 thinking 内容 |
| `internal-tools` | `true` | 在 thinking 中显示 Devin 内部工具（exec/read/write） |
| `sandbox` | `true` | 使用 `--sandbox` 启动 Devin |

Devin 内部工具（exec/read/write）永远不会以 `tool_use` 下发；只有在 `thinking` 与 `internal-tools` 同时开启时，才作为 thinking 行出现。不开 thinking 时看不到内部工具。

## 环境变量

- `DEVIN_ACP_CLI_PATH`：`devin` 可执行文件路径。
- `DEVIN_ACP_MAX_SESSIONS`：同时保留的最大会话数。
- `DEVIN_ACP_STATE_DIR`：覆盖状态目录。

## 行为说明

- 工具调用会挂起当前 turn，最长 30 分钟；参数相同的并行调用是安全的。
- usage 卡片显示套餐/用户信息和最近一次会话的上下文窗口。Devin 不提供账号级额度，因此没有额度数据。
- 团队级 MCP 服务器会在 `devin acp` 内自动加载，插件无法禁用。

## 已知限制

- 模型目录是当前会话可选的模型集合，不是 791 行的完整目录。
- 没有账号级额度。
- 图片支持内联 base64，或由插件下载的 http(s) URL（png/jpeg/gif/webp，最大 10 MiB，超时 15 秒）；URL 下载失败返回 400。

## 许可

MIT。ACP 传输与模型目录模块移植自 `opencode-devin-plugin`，见 `NOTICE`。
