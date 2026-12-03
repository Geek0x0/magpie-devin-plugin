# devin-acp 插件设计

日期：2026-12-02
状态：待评审（第 4 稿，已合并三份评审意见两轮）

## 1. 意图

做一个 magpie 插件，provider id `devin-acp`。插件本身**不实现 agent**，而是把本机
`devin acp` 这个真实的 ACP server 挂起来，翻译成 magpie 期望的 provider 形态：

- 模型目录（`config` + `provider.models`）
- 认证（`auth`，只做状态检测，登录交给 `devin auth login`）
- 一个 Anthropic Messages 兼容的 `fetch`，支持真流式 SSE
- 把调用方的工具反向暴露给 Devin（MCP），并让工具结果跨 HTTP 回合回到**同一个** ACP turn

为什么值得做：Devin CLI 有自己的模型、上下文管理、压缩、skills、团队 MCP。插件只要做
"协议翻译"，就能让 magpie 用上这些能力，而不需要复刻 agent 循环。

## 2. 目标 / 非目标

### 目标

1. 契约检查通过：本地跑 `bun scripts/check.mjs devin-acp`（见 §13.2）。
2. `magpie plugin add ./packages/devin-acp` 后能对话、能流式、能调用调用方工具。
3. 达到 `packages/agy-cli` 级别的运行时健壮性：进程池、空闲回收、重启恢复、并行工具调用、
   工具超时、abort、错误分类。
4. 单会话可以连续多轮，历史由 Devin 侧保存，插件只发增量。

### 非目标

- `devin acp --cloud` 中继（不同产品，另开）。
- OpenCode 2.x 入口（`opencode2.mjs`）。本期只做 magpie。
- 账号导入、多账号轮换、web search hook、`search.*`。
- 实现 `fs/read_text_file`、`fs/write_text_file`、terminal 客户端能力。声明为 `false`。
- 插件自己实现登录流程（浏览器 OAuth）。见 §6.3。

### 反目标

- 让插件持有或转发 Devin 的 token。凭据只在 `devin` 自己的 `credentials.toml` 里。
- 让 Devin 的内部工具（exec/read/write）在用户真实仓库里执行。工作目录必须是隔离临时目录。
- 把 Devin 的内部工具当成调用方工具暴露给客户端。客户端只能看到并执行**桥接工具**。
- 在 assistant message 里写 `tool_result`。Anthropic 的 schema 不允许（见 §11.2）。

## 3. 已验证的约束

本机 `devin 3000.16.11`。两组实测来源：本仓库的 ACP 探针（`/tmp/opencode/probe*.mjs`），
以及同集成的 TypeScript 实现在
`/home/kshi/workspace/code/opencode-devin-plugin/docs/superpowers/notes/stage0-findings.md`
（下称 stage0，433 行，含原始报文）。

| 项 | 事实 | 来源 |
|---|---|---|
| ACP 分帧 | 换行分隔 JSON，一行一个对象，UTF-8。**无 `Content-Length`** | stage0 |
| `agentCapabilities` | `loadSession: true`；`promptCapabilities: {image:true, embeddedContext:true, audio:false}`；`mcpCapabilities: {http:true, sse:true}`；`sessionCapabilities: {list, delete, close, additionalDirectories}` | 探针 |
| `session/new` | 返回 `{sessionId, modes, configOptions, _meta}`；sessionId 是人类可读的 `beaded-hide` 形式；冷启动到 `session/new` 完成 **735ms**，热 `session/new` **466ms** | 探针 + stage0 |
| `configOptions` | `mode`（accept-edits/smart/ask/plan/bypass）、`model`（**121 项**，每项带 `cognition.ai/supportsImages`）、`thought_level`（5 档） | 探针 |
| 模型目录 vs 可选模型 | `devin models list --format json` 是 **56 family / 791 variant**；一个 session 实际只接受 **121 个**。`session/set_config_option` 对其它值返回 `-32602 Invalid value` | stage0 + 评审实测 |
| `supportsImages` | 只存在于 configOptions，**不在** `models list` 里 | 评审实测 |
| `cost_summary` 形状 | `·` 分隔，只有**前三段**是价格（input / cached input / output），尾部的 `Sidekick …` 段一律忽略；779 个变体有价格，12 个（`swe-2*`）只有 `cost_tier:"Free"` | stage0 |
| 缺失字段 | 790/791 有 `max_context_tokens`，只有 313/791 有 `max_output_tokens` → 缺失时用默认值 262144 / 32768，**不能丢变体** | stage0 |
| 中途切模型 | `session/set_config_option {configId:"model", value}` 成功，返回新 configOptions，历史保留 | 探针 |
| `session/load` | 成功，返回 modes + configOptions。**只在不带 `mcpServers` 的情况下验过**，见 §7.5 | 探针 |
| `session/prompt` | 返回 `{stopReason, usage:{totalTokens,inputTokens,outputTokens,cachedReadTokens,cachedWriteTokens}, _meta:{cognition.ai/userMessageId}}`；`inputTokens` 含缓存读 | 探针 + stage0 |
| 流式通知 | `agent_message_chunk`（词级增量）、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`usage_update`、`config_option_update`、`current_mode_update`、`session_info_update`、`available_commands_update`、`user_message_chunk` | 探针 |
| 扩展通知 | `_cognition.ai/turn_stats`、`_cognition.ai/agent_stopped{cause}`、`_cognition.ai/thinking_complete`、`_cognition.ai/mcp/serversChanged` | 探针 + stage0 |
| `plan` 更新 | **不发出**（4 次手工 + 1 次脚本，0 次）。plan 内容走普通 message chunk | stage0 |
| `tool_call_update` | `status` 走 `in_progress → completed/failed`；**completed 常常不带 `content`**；failed 带 `content[0].content.text` 与 `_meta["cognition.ai/rejected"]` | stage0 |
| 权限请求 | 形状 `{sessionId, toolCall:{toolCallId, _meta:{permissionRule}}, options[]}`，**没有** title/kind/rawInput | stage0 |
| 权限应答 | 必须嵌套：`{outcome:{outcome:"selected", optionId}}`。扁平的 `{outcome:"selected",…}` 会被拒，工具报连接错误 | stage0 |
| 拒绝后 | `reject_once` 不打断 turn：tool 失败、Devin 继续、同会话可继续 prompt | stage0 |
| session 模式 | 新建 session 一律 `accept-edits`；`--permission-mode` 不影响它，只能 `set_config_option` | stage0 |
| `devin acp` 参数 | 只有 `--agent-type/--model/--refusal-fallback/--cloud/--process-model`；`--permission-mode`、`--sandbox` 是**全局**参数，必须写在 `acp` 前面 | stage0 |
| `--sandbox` | `[Research Preview]` 沙箱化 exec 工具进程（macOS seatbelt / Linux bwrap+seccomp）。开启后命令**只能写 workspace 与授权 `Write(...)` 范围**，读全部但受 `Deny(Read(...))` 限制。`--permission-mode autonomous` 依赖它 | `devin --help` |
| MCP 工具调用 | Devin 发 `tool_call`，`_meta.cognition.ai/toolName = "mcp__<server>__<tool>"`，`toolCallId` 形如 `toolu_01M7...`；完成后发 `tool_call_update{status:"completed"}` | 探针 |
| 自定义 stdio MCP | `session/new.mcpServers` 接受 `{name, command, args, env}`，Devin 会 spawn 该进程、走 initialize/tools/list/tools/call、把 `content[].text` 回灌 | 探针 |
| **mid-turn prompt** | **不可用**。turn 进行中再发 `session/prompt`，第二次请求被合并，返回第一次的结果，注入文本被忽略 | 探针 |
| 账号 | `devin auth status` 有 Plan/Tier/Team/User/Email，**没有剩余额度数字**，也没有 `/usage` 命令 | 探针 |
| 团队 MCP | 会自动加载团队配置的 MCP（grafana/pagerduty/…），本地无配置文件，关不掉 | 探针 |

三条结论直接决定架构：

1. 工具结果**不能**用"turn 内再 prompt"注入 → 必须让 ACP turn 保持挂起，在 MCP 层等待，
   HTTP 层提前结束。
2. 可选的模型是 **session 给的 121 个**，不是目录里的 791 个 → 目录以 session 探测为准。
3. 新建 session 默认 `accept-edits` 且会**自动批准 cwd 内的写**，`session/request_permission`
   只对 cwd 外写和 `Exec(...)` 触发 → 隔离必须靠 cwd，不能靠权限桥。

## 4. 架构

### 4.1 复用已有实现

`/home/kshi/workspace/code/opencode-devin-plugin` 是同一个集成的 OpenCode 2.x 版本，
**48 个测试已通过**（`npx vitest run`：rpc 12、client 23、models 13）。其中三个模块只依赖
node 内置模块，可以原样移植：

| 模块 | 行数 | 测试 | 移植方式 |
|---|---|---|---|
| `src/acp/rpc.ts` | 394 | 20 通过 | 原样复制，只改 `types` 引用 |
| `src/acp/client.ts` | 306 | 23 通过 | **移植并改三处**（见下） |
| `src/models.ts` | 189 | 17 通过 | 原样复制，含 `cost_summary` 三段解析、缺失默认值、缓存读写 |

`client.ts` 不能原样搬，它有两处与本设计直接冲突：

1. `initialize` 里声明 `clientCapabilities.fs.readTextFile: true`，并实现了
   `fs/read_text_file`（真的 `readFile(path)`）。本设计 §2 声明 `false`、§12 不读真实路径 →
   改成 `readTextFile: false`，删掉 read handler（或让它一律 reject）。
2. `newSession()` 把 `mcpServers: []` 写死，桥接永远接不上 →
   改成 `newSession(opts: {mcpServers, mode})` 参数化。

这两处是移植时必须做的修改，不是"顺手优化"。

**不移植**：`register.ts`（OpenCode provider 注册）、`model.ts`（`LanguageModelV3`）、
`index.ts`（OpenCode 2.x `setup`）。magpie 走的是 HTTP `fetch` 钩子，不是 AI SDK model 对象。

语言：**TypeScript 源码，不编译**。magpie 的宿主是 Bun，插件入口解析顺序是
`main` → `index.ts` → `index.tsx` → `index.js` → `index.mjs`，所以 `.ts` 入口是被支持的；
`check.mjs` 也必须用 `bun` 跑（`bun scripts/check.mjs`），Bun 能直接 `import()` `.ts`，
用 `node` 跑会挂在 import 上。

这是整个打包方案里**唯一没有实测过**的假设，所以它前置成一个 5 分钟 spike（任务 0）：
在本仓库放一个只有 `export default {id, setup, server}` 的空 `index.ts`，跑
`bun scripts/check.mjs devin-acp`，确认能 import、能过契约检查。过了再往下写。

兜底：若 spike 失败（宿主或 check 不接受 `.ts`），加一步
`bun build index.ts --target=bun --outfile=index.mjs`，`main` 指向 `index.mjs`，
`files` 同时包含两者。模块图、移植计划、测试全部不变，只是多一条构建命令 ——
所以这个假设失败的成本很低，不构成阻塞。

### 4.2 模块图

```
magpie host (bun)
├── index.ts              export default { id, setup, server }
├── src/contract.ts       config / auth / provider.models / chat.headers 装配
├── src/pool.ts           ACP 进程池 + 会话表 + 状态文件 + 空闲回收
├── src/acp/rpc.ts        ← 移植（JSON-RPC over stdio，换行分帧）
├── src/acp/client.ts     ← 移植（initialize/newSession/prompt/cancel/permission）
├── src/bridge.ts         loopback TCP MCP server + 工具注册表 + 调用登记
├── src/turn.ts           回合状态机（HTTP 结束点、工具绑定、续传、串行化）
├── src/anthropic.ts      Anthropic body 解析 / SSE 编码 / 错误体
├── src/models.ts         ← 移植（catalog 解析、定价、缓存）
├── src/errors.ts         错误分类、sign-in 头
├── src/cli.ts            devin 子进程调用（auth status / models list）
└── mcp-stdio-proxy.cjs   Devin 侧 MCP 客户端进程，转发到 loopback TCP

devin --sandbox acp --process-model in-process   ← 每个活跃会话一个
  └── MCP: <process.execPath> mcp-stdio-proxy.cjs <port> <token>
        └── TCP 127.0.0.1:<port>  →  src/bridge.ts
```

### 4.3 为什么是 stdio proxy，不是 HTTP MCP

Devin 支持 HTTP MCP（`mcpCapabilities.http`），但 `tools/call` 需要**挂起最长 30 分钟**等
客户端回传工具结果。HTTP 客户端普遍有请求超时，rmcp 的具体超时未验证，一旦命中就会把长工具
截断。stdio JSON-RPC 没有这个语义限制，响应可以无限延迟。

因此：**默认 stdio proxy**。HTTP MCP 作为后续优化项，只有在实测确认无超时后才切换。
proxy 用 argv 传 per-session token，第一条消息必须是 `{"magpie_bridge_token": "..."}` 握手，
否则断开。

### 4.4 进程模型：只用 in-process

stage0 实测 in-process 冷启动到 `session/new` 只要 735ms，daemon 没有收益，却带来两个代价：
daemon 里会累积 session（`session/close` 语义未验证），以及插件退出后 session 仍在。
所以固定 `--process-model in-process`，一个活跃会话一个子进程：

- **park** = 进程留着、会话留着，只是标记 idle。
- **evict** = 杀**进程组** + 删 cwd，session 随之消失，下一轮走 replay。
- `session/load` 本期**不使用**，也不暴露切换进程模型的选项：daemon 路径（load 能否重绑
  `mcpServers`、`session/close` 的语义）都未验证，发布一条没测过的路径比少一个选项更糟。

杀进程必须用进程组（`spawn(..., {detached:true})` + `process.kill(-pid)`），不能只杀直接子进程：
Devin 会自己 spawn 团队 MCP 子进程（§3），只杀父进程会留下孤儿。这条列为任务 0 的验证项 ——
实测 `kill -TERM` 后 `pgrep -f "devin acp"` 为空，才算成立；若留下孤儿，实现里报错而不是静默降级。

## 5. 插件契约层

### 5.1 契约事实（usemagpie.ai/docs/plugins + `scripts/check.mjs` 源码）

这些是硬约束，不是设计选择：

- 模块导出 `export default { id, server }`（OpenCode v1 形状）。`check.mjs` 会把
  `mod.default.server` 当成插件调用；**入口文件不要导出辅助函数**，测试用的东西放
  `export const _internal`。
- `server(input, options)` 返回的钩子只有四个：`config`、`auth`、`provider`、`"chat.headers"`。
  magpie **不会**调用返回对象上的 `loader` / `models` / `fetch`。
- `check.mjs` 用 `fn({client, directory, worktree, $: undefined, project: {}})` 调用，
  **没有 `magpie` 字段** → 所有 `input.magpie?.option?.(...)` 都要容错。
- `config(cfg)` 里 `cfg.provider[id] ??= {name, npm, api, models}`。`npm` 决定上游线形状：
  `@ai-sdk/anthropic` → `/messages`。`check.mjs` 要求该 provider 有 `npm`，且
  `models` 非空**或** `provider.models` 是同 id 的函数。
- `auth` 必须有 `provider: string` 和非空 `methods`；每项 `type` 为 `"api"` 或 `"oauth"`，
  `oauth` 必须有 `authorize`。带 `config` 声明 provider 时必须有 `auth.loader`。
- `provider.models(provider, {auth})` 必须返回**完整 OpenCode Model 对象**（不是 config 里的
  扁平形状），且要快（magpie 侧约 2s）。失败时返回原 `provider.models`、抛错，或设置
  `[Symbol.for("magpie.fellBack")] = true`。
- `"chat.headers"(input, output)`：`input.sessionID` 是 magpie 的会话 id，跨轮稳定。
- 因为 serve 模型，`check.mjs` 还会跑 OpenCode 2.x 检查：入口必须有
  `export default {id, setup}`（或 `effect`）；若存在 `opencode2.mjs` 必须与上游字节一致
  （**我们不发**）；入口文件必须被 `package.json.files` 覆盖。
- 入口用 `import()` 加载，所以入口文件必须是运行时可直接 import 的模块。我们用 `.ts`，
  依赖 Bun 原生支持（见 §4.1 的任务 0 spike 与兜底）。
- `registry.json` 必须存在于仓库根，否则 `check.mjs` 直接失败。

### 5.2 导出形状

```ts
export default {
  id: "devin-acp",
  // magpie 的 loadPlugins 只取 default.server，从不调用 setup（宿主源码 servers() 已确认）。
  // setup 仅用于满足 check.mjs 的 OpenCode 2.x 形状要求，保持空实现/幂等。
  async setup() {},
  async server(input, options) { return DevinAcpPlugin(input, options) },
}
export const _internal = { parseCatalog, buildAnthropicBody, ... }   // 测试用
```

**所有真实初始化都在 `server()` 里做**：解析 state 目录（`resolveStateDir()`：`DEVIN_ACP_STATE_DIR` → `$XDG_CACHE_HOME/magpie/devin-acp` → `~/.cache/magpie/devin-acp`）、注册
`process.on("exit"/"SIGINT"/"SIGTERM")` 清理、建立模型缓存路径。放进 `setup` 在 magpie 下
是死代码，§12 的清理和 §8.2 的状态目录都会失效。

`server()` 返回：

```ts
{
  auth: {
    provider: "devin-acp",
    methods: [ /* §6.3 */ ],
    options: [ /* §6.4 */ ],
    loader(getAuth, provider) { return { baseURL: BASE, apiKey: "devin-cli", headers: {}, fetch } },
    usage(getAuth, provider) { /* §9 */ },
  },
  async config(cfg) {
    cfg.provider["devin-acp"] ??= {
      name: "Devin (ACP)",
      npm: "@ai-sdk/anthropic",
      api: BASE,
      models: { /* §8.4 静态兜底，4 项 */ },
    }
  },
  provider: {
    id: "devin-acp",
    async models(provider, { auth }) { /* §8 */ },
  },
  "chat.headers": async (input, output) => {
    if (input.sessionID) output.headers["x-devin-acp-session"] = input.sessionID
  },
}
```

`BASE = "http://127.0.0.1:0/devin-acp"` 只用来拼 URL，`fetch` 自己解析 path。

### 5.3 fetch

`loader.fetch(url, init)` 只处理 `POST .../messages`：

1. 解析 body：`{model, system, messages, tools, stream, max_tokens, thinking, metadata}`。
2. 会话 key 优先级：`x-devin-acp-session`（我们自己注入）→ `x-magpie-session`
   （magpie 原生投递）→ `metadata.session_id` → 由 `system + 第一条 user 文本` 派生。

   最后一级是**尽力而为**，不是等价手段：两个开头完全相同的对话（同一个客户端、同一段
   system、"hi"）会派生出同一个 key。因此对内容派生的 key 加一条硬规则 —— **`historyHash`
   不匹配时不 replay，直接开一个干净会话**。可识别的会话（前三级的 key）在 hash 不匹配时
   走 §7.3 的 replay；不可识别的会话宁可丢历史，也不要把另一段对话的上下文灌进来。
   前三级的 key 由 magpie 保证跨轮稳定，所以实际流量基本走不到这一级。
3. 取 `sessionFor(key)`，比对工具集合 hash 与 `historyHash`（§7.4）。
4. 判断新一轮 / 工具结果续传 / 需要重建（§7.3）。
5. 返回 `Response`：`stream:true` 时 `text/event-stream`，否则一次性 JSON。

非 2xx 的语义：只有"厂商拒绝"才用非 2xx（401/429/503）。我们自己翻译出来的内容错误一律
用 200 + Anthropic 错误块，避免 magpie 误判为账号故障。

## 6. 认证

### 6.1 原则

插件不持有 token。所有凭据由 `devin` 自己的 `~/.local/share/devin/credentials.toml` 管理。
插件只做两件事：**状态检测**、**401 提示**。

### 6.2 状态检测

```ts
runCLI("auth", "status")  // 5s 超时
```

- 输出含 `Logged in` → 已登录。
- 否则 → 未登录。
- 结果缓存 60s，避免每个请求都起进程。
- 额外解析 `Plan` / `Tier` / `Name` / `Email` / `User ID`，供 §9 使用。

### 6.3 auth.methods：委托型 api method

magpie 的 oauth method 必须返回 `{url, callback}`，callback 再返回 token —— 我们没有 token
可存，硬套会得到 "gave nothing to finish it with"。`api` method 配 `authorize` 才允许
"插件自己校验后返回成功"。因此：

```ts
methods: [{
  type: "api",
  label: "Devin CLI",
  placeholder: "无需填写；先在终端跑 devin auth login",
  keyless: true,          // 宿主只对 api+authorize+keyless 暴露无 key 的登录方式
  authorize: async () => {
    const st = await readAuthStatus(true)          // 强制刷新，不吃缓存
    if (!st.signedIn) return {
      type: "failed",
      error: "未登录。先在终端运行 `devin auth login`，然后重试。",
    }
    return {
      type: "success",
      key: "devin-cli",                            // 哨兵值，不参与鉴权
      metadata: { email: st.email, plan: st.plan, userId: st.userId },
    }
  },
}]
```

`getAuth()` 之后返回 `{type:"api", key:"devin-cli", metadata:{...}}`；`loader` 忽略 key。
哨兵 key 的作用只是让 magpie 认为这个账号"已登录"，从而调用 `provider.models` / `usage` /
`fetch`。

**不做**：`authorize` 里 spawn `devin auth login`。magpie 插件宿主没有 TTY，stdio 是
JSON-RPC 管道，继承 stdio 要么污染协议要么静默失败。

### 6.4 auth.options

magpie 的 `auth.options` 只支持布尔开关，`input.magpie.option(provider, key)` 读取。
宿主对选项有两条硬校验（`optionsOf` 源码）：`key` 必须匹配 `/^[a-z0-9_-]{1,40}$/`（**不能有大写**），
且 `label` 非空，否则整项被静默丢弃、用户永远看不到这个开关。

| key | label | 默认 | 含义 |
|---|---|---|---|
| `bypass` | Bypass permissions | `true` | 会话模式 `bypass`；关掉则 `accept-edits` |
| `thinking` | Show thinking | `true` | 翻译 `agent_thought_chunk` |
| `internal-tools` | Show internal tools | `true` | 内部工具以 thinking 块展示（§11.2） |
| `sandbox` | Sandbox exec | `true` | 传全局 `--sandbox`（§12） |

枚举值（bypass/accept-edits）用布尔表达，不硬塞字符串。进程模型不设开关：只用 in-process（§4.4）。

### 6.5 未登录时的响应

```
HTTP 401
X-Magpie-Sign-In: expired
{"type":"error","error":{"type":"authentication_error","message":"Devin isn't signed in. Run `devin auth login`."}}
```

`usage()` 与 `provider.models()` 在未登录时也返回可用的降级结果，不抛异常。

## 7. 会话与回合

### 7.1 会话对象

```ts
{
  key,                 // magpie 会话 key
  client,              // AcpClient（含 rpc）
  sessionId,           // devin 的 sessionId
  cwd,                 // 隔离临时目录
  model, mode,
  toolHash,            // 桥接工具名+描述集合的 hash
  historyHash,         // 已发送历史（用户可编辑部分）的 hash
  bridge,              // McpBridge 实例
  turn,                // 当前 turn 状态或 null
  lastUsedAt,
}
```

### 7.2 回合状态机

一个 HTTP 请求 = 一个 Anthropic assistant message。关键点：**ACP turn 在 HTTP 返回后继续跑**。

```
新请求
  ├─ 该 key 有 turn 且 turn 在等工具结果（parked）？
  │    ├─ 请求里带 tool_result → 校验 tool_use_id ∈ pending → bridge.resolve()
  │    │                          → 不排队，直接等同一个 turn 继续
  │    └─ 请求里是新 user 消息 → session/cancel → 用 isError 结掉 pending
  │                              → 起新 turn（Devin 侧历史仍在）
  ├─ 无 turn → set_config_option(model) → session/prompt(增量)
  └─ 消费 session/update，边收边写 SSE
       ├─ 内部工具（非 mcp__<我们的 server>__*）
       │    → 见 §11.2：thinking 块或静默，**绝不写 tool_use / tool_result**
       ├─ 桥接工具 tools/call 到达
       │    → 生成 tool_use 块（id = bridgeCallId，§7.5）
       │    → 等 60ms 聚合窗口，收集同一批并行调用
       │    → 结束 SSE，stop_reason="tool_use"，**不取消 ACP turn**
       └─ turn 正常结束
            → 写 message_delta + message_stop，stop_reason 映射
```

同会话并发：用 promise 链串行化（`s.queue = s.queue.then(...)`）。**排队，不返回 409** ——
409 会变成用户可见错误，且 magpie 可能重试。工具结果续传不排队（它正是那个 parked turn
在等的东西）。

### 7.3 历史与恢复

Devin 侧保存完整历史，插件只发增量：最后一条 user message 的文本/图片。工具结果不进 prompt，
走 MCP。

- `historyHash` = **用户可编辑部分**的稳定 hash：`system` + 所有 `role==="user"` 且内容不是
  `tool_result` 的文本块。assistant 回显、tool_result、thinking 都不参与。
- 每次成功发完 prompt 后更新。
- **turn 处于 parked 时跳过 hash 比较**，否则每个工具结果都会被判成"用户改了历史"。
- 下次请求 hash 不匹配（用户编辑/重发/回退）→ 会话过期 → 新建会话 + 全量 replay。
- replay：把历史折叠成一条 preamble，超过 64KiB 时按"最近一半对话"截断；单条内容超过
  128KiB 时拆成**同一个 `session/prompt` 里的多个 content block**（不是多次 prompt，
  多次 prompt 会各跑一个 turn）。
- replay 必须保留工具痕迹。assistant 的 `tool_use` 与 user 的 `tool_result` 序列化成紧凑文本行：

  ```
  [assistant] 我先看一下配置。
  [tool_use read_file] {"path":"config.json"}
  [tool_result] {"version":1,...}          # 单条截断到 2KiB
  ```

  截断顺序：先砍最老的工具结果，再砍最老的对话轮次；user 的原始提问不截断。丢失工具痕迹会让
  Devin 重复已经做过的动作，这是 replay 路径上最容易出的错。

### 7.4 会话重建条件

满足任一条件即丢弃当前会话、新建：

- `historyHash` 不匹配（且 turn 不在 parked）
- 桥接工具集合的 `toolHash` 变化（Devin 在 `session/new` 时固定 MCP 工具列表）
- 进程已退出（in-process 下 session 随进程消失，没有 `session/load` 可用）
- 上一轮被 `TOOL_TIMEOUT` 取消（会话内可能留下半截工具调用）

### 7.5 工具调用 id：直接用 bridgeCallId，不做映射

Devin 会为 MCP 调用额外发一条 `tool_call`（`toolName = "mcp__<server>__<tool>"`），但它的
`toolCallId` 与我们的 `bridgeCallId` 没有任何共享字段。按"工具名 + 参数"配对在同参数并行调用时
会串线，所以**不配对**：

- 每个会话的 MCP server 名唯一：`magpie-<short>`。
- 所有 `mcp__magpie-*__*` 的 `tool_call` / `tool_call_update` 通知**一律丢弃**，不翻译成
  content block。
- `tool_use` 块由 bridge 收到 `tools/call` 时直接生成：`id = bridgeCallId`，
  每次 `tools/call` 用 `crypto.randomUUID()` 新生成，不复用、不派生自计数器或 session 名，
  `name` = **调用方原来的工具名**（不是 `mcp__<server>__<tool>`），`input` = 参数。
- 客户端回来的 `tool_result.tool_use_id` 就是 `bridgeCallId`，直接 `bridge.resolve()`。

这样没有映射表、没有 `toolResults[0]` 兜底，同参数并行调用天然不串线。代价：失去 ACP 通知里
的 `title`，title 由插件用 `<tool name> + 一句参数摘要` 自行渲染。

### 7.6 超时、取消与回收

| 常量 | 值 | 行为 |
|---|---|---|
| `TURN_TIMEOUT` | 5min | 无任何 update 视为卡死，取消 turn，503。**parked 时暂停计时** |
| `TOOL_TIMEOUT` | 30min | 等客户端工具结果超时，向 MCP 返回 isError，turn 继续 |
| `TOOL_BATCH_MS` | 60ms | 并行工具聚合窗口 |
| `IDLE_MS` | 10min | 非 parked 会话空闲 → evict（杀进程组、删 cwd） |
| `MAX_LIVE` | 8（env `DEVIN_ACP_MAX_SESSIONS`） | **全部存活进程上限，含 parked**，超出按 LRU evict |

`MAX_LIVE` 是"总进程数"，不是"活跃 turn 数"：parked 会话仍然占着一个 `devin acp` 进程，
所以 8 就是硬上限。**没有 `PARK_MAX`** —— 那是个按会话记录计数的概念，等于重复定义；
会话被 evict 时进程和 cwd 一起没了，不存在"只丢进程留记录"的中间态。
若 8 个全是 parked，淘汰最早 park 的那个，并把它挂起的工具调用以 isError 结掉。

`TURN_TIMEOUT` 必须在 parked 时暂停：parked 的 turn 按设计不产生任何 `session/update`，
不暂停的话每个超过 5 分钟的工具都会被杀掉，30 分钟的 `TOOL_TIMEOUT` 永远走不到。

**`IDLE_MS` 同理，且这是同一个坑的第二次出现。** parked 会话按定义零活动，如果照常按
`lastActivity` 算空闲，10 分钟就把进程杀了 —— 一个跑 20 分钟的 `npm test` 桥接调用会在
结果回来之前丢掉会话。规则：

- parked 会话的 `lastActivity` 钉在 `parkedAt`，且**在 `parkedAt + TOOL_TIMEOUT` 之前禁止
  空闲淘汰**。即 parked 会话最长活 30 分钟，和 `TOOL_TIMEOUT` 对齐，多一秒都不留。
- `MAX_LIVE` 溢出时先淘汰**非 parked** 的 LRU；若全是 parked，淘汰最早 park 的那个，
  并把它的 pending 工具调用按 isError 结掉（客户端会收到工具失败，而不是永远挂着）。
- 这样"被遗弃的 parked 会话钉住进程"最多 30 分钟且受 `MAX_LIVE` 上限约束，不会无限累积。

**`TOOL_TIMEOUT` 到点不是"回个错就完事"。** 只给 MCP 返回 isError，ACP 的 turn 会继续跑，
但此时已经没有 HTTP 请求在听它的输出：Devin 侧多出一段客户端从未见过的 assistant 历史，
下一轮 replay 时还会被当成真的发生过。所以到点要**两步**：先给 MCP 返回 isError，
再发 `session/cancel`，并把该会话标记为"下次请求必须 replay"。

**续传找不到 parked turn 时怎么办（必须定义，不能落进未覆盖分支）。** 客户端发来的请求只有
`tool_result`、没有新的 user 文本，而对应会话已被淘汰：**不丢弃、不 409**，而是按 §7.3 的
replay 格式起一个新 turn —— 把历史（含这次的工具结果）作为 preamble 发出去，让 Devin 从
"工具已经返回"这个事实继续。宁可多一次 replay，也不能让用户的工具结果静默消失。

客户端 abort（`init.signal`）→ 发 `session/cancel`，清理 turn，不留 pending。

## 8. 模型目录

### 8.1 数据源：session 的 121 个，不是目录的 791 个

`session/set_config_option` 会拒绝目录里有、但当前 session 不提供的模型（`-32602`）。
把 791 个都列出来等于 85% 的选项是坏的。因此：

- **主源**：`session/new` 的 `configOptions[category=model].options` → 121 个可选 id，
  以及 `_meta["cognition.ai/supportsImages"]`。
- **补充源**：`devin models list --format json` → 791 个变体的 `max_context_tokens`、
  `max_output_tokens`、`cost_summary`、`cost_tier`、`label`、`description`、family。
- 两边按 `model_uid` join；目录里没有的（新模型）用默认 limit、零成本。

### 8.2 时序（`provider.models` 必须 ~2s 内返回）

```
读 <state>/models.json（含 sessionOptions + catalog + fetchedAt）
  ├─ 命中且未过期 → 立即返回，后台每 6h 刷新
  └─ 未命中 → 起一个一次性 ACP（initialize + session/new，约 735ms）
       + devin models list --format json（1.5s 超时）
       ├─ 成功 → join、写缓存、返回
       └─ 失败/超时 → 返回 config 里的静态快照，并打 Symbol.for("magpie.fellBack")
```

`models.json` 不能放在 `input.directory`：已验证宿主设置 `directory = process.cwd()`，即用户的项目目录，
往里写会污染项目。插件状态统一放在 `$XDG_CACHE_HOME/magpie/devin-acp`（缺省 `~/.cache/magpie/devin-acp`），
可用 `DEVIN_ACP_STATE_DIR` 覆盖。

### 8.3 映射成 OpenCode Model（`provider.models` 的形状）

```ts
// 返回 Record<modelId, Model> —— 宿主做 Object.entries(next ?? {})，数组或单个对象都不行
{
  id, name, family,                            // family 来自 catalog join，宿主用于分组
  api: { id, url: BASE, npm: "@ai-sdk/anthropic" },
  limit: { context, output },                  // 缺失时 262144 / 32768
  capabilities: {
    reasoning: true,
    toolcall: true,
    attachment: supportsImages !== false,
    temperature: false,                        // Devin 不接受 temperature
    input: { text: true, image: supportsImages !== false },
    output: { text: true },
  },
  cost: { input, output, cache: { read, write } },   // US$/1M token
  variants: {},                                 // 思考档位走 thought_level，不在这里
  release_date: undefined,
  status: "active",
}
```

`cost_tier: "Free"` → 全 0，并设 `free: true`（magpie 只认这个标志）。
`adaptive` 与 `fusion*` 保留但排在列表末尾。

请求里的 `model` 直接作为 `session/set_config_option` 的 value。**不在 121 个里时报 400**
（`invalid_request_error`，"model X is not offered by this Devin session; refresh the model list"），
**不静默回退** —— 回退会让用户以为自己在用 A 模型、实际答话的是 B。
也不用 403：403 在这套契约里表示账号权限，会被 magpie 记成账号问题，而这里只是目录过期。

### 8.4 config 里的静态兜底

`check.mjs` 不要求非空（有 `provider.models` 就算 dynamic），但首次启动、缓存未建立时要能选到
模型。放 4 项：`adaptive`、`swe-2-1-medium`、`fusion-claude-fable-5-2-medium-sidekick-swe-2-1-medium`、
`swe-2-1-high`，limit 用默认值。`provider.models` 成功后整体替换。

## 9. usage 卡片

`auth.usage()` 只能给到"诚实但有限"的信息。注意契约：`windows[].used` 是**百分比**，
绝对值放 `amount` / `limit`；不知道就不填 `used`（不能填 0）。

```ts
{
  plan: "Devin Max",                    // auth status
  user: "KAIDI SHI <email>",            // auth status
  signIn: signedIn ? undefined : "expired",
  windows: [{
    name: "Context",
    amount: lastUsage.used,             // usage_update.used，session 累计
    limit: lastUsage.size,              // usage_update.size
    unit: "tokens",
    display: `${fmt(lastUsage.used)} / ${fmt(lastUsage.size)}`,
    span: undefined,                    // 不是时间窗
  }],
}
```

- 卡片描述**最近一次使用过的会话**。记录表按 magpie 的 `key`（跨重建稳定）索引，不是按
  Devin 的 `sessionId` —— 后者在 §7.4 的重建里会变，按它索引会让卡片在用户正在对话时突然变空。
  每轮 `usage_update` 覆盖该 key 的数值；条目随会话一起按 `IDLE_MS` / `MAX_LIVE` 淘汰，
  淘汰后卡片退化为只有 plan/user。
- `auth.usage` 拿不到会话 id，所以只能报"最近活跃的那个 key"；多会话并发时这是近似值，
  在 README 写明。
- `usage_update` 是 session 累计，不是单轮；`amount/limit` 语义正好匹配，不要当配额用。
- 没有账号级剩余额度可用（Devin CLI 不暴露），文档与 README 都要写明，避免用户以为卡片坏了。

## 10. 错误分类

| 情况 | 状态码 | 头/体 |
|---|---|---|
| 未登录 | 401 | `X-Magpie-Sign-In: expired`，`authentication_error` |
| 模型不在本 session 的 121 个可选集 | 400 | `invalid_request_error`，提示刷新模型列表（**不能 401/403**，否则会误标账号） |
| `devin` 不存在（ENOENT） | 503 | `api_error`，"install Devin CLI" |
| `--sandbox` 启动失败（缺 bwrap 等） | 503 | `api_error`，提示装 bubblewrap 或关闭 sandbox 选项 |
| ACP 进程崩溃 / 启动失败 | 503 | `overloaded_error`，可重试 |
| turn 超时 | 503 | `overloaded_error` |
| Devin `stopReason: "refusal"` | 200 | 作为普通文本结束 |
| Devin `stopReason: "max_tokens"` | 200 | `stop_reason: "max_tokens"` |
| 客户端 abort | — | 不发响应，`session/cancel` |

不再有 409：同会话并发走排队。

响应体统一 Anthropic 错误形状：

```json
{"type":"error","error":{"type":"authentication_error","message":"..."}}
```

## 11. 流式翻译

### 11.1 输出（ACP → Anthropic）

| ACP | Anthropic |
|---|---|
| `agent_message_chunk` | `text` 块 + `text_delta` |
| `agent_thought_chunk` | `thinking` 块 + `thinking_delta`（`thinking` 开关关闭时丢弃） |
| `tool_call`（自家 MCP） | **丢弃**（§7.5） |
| `tool_call`（内部工具） | 见 §11.2 |
| `usage_update` | 只更新 usage 数字，不产生块 |
| `user_message_chunk` | **必须忽略**（Devin 对输入的复述，否则内容重复） |
| 其它未知类型 | 忽略 |

SSE 事件序列（严格 Anthropic 形状）：

```
message_start        {message:{id, role:"assistant", model, content:[], usage:{input_tokens}}}
content_block_start  {index, content_block:{type:"text"|"thinking"|"tool_use", ...}}
content_block_delta  {index, delta:{type:"text_delta"|"thinking_delta"|"input_json_delta"}}
content_block_stop   {index}
message_delta        {delta:{stop_reason, stop_sequence:null}, usage:{output_tokens}}
message_stop
```

细节：

- tool_use 的 `content_block_start` 带 `input: {}`，随后一条 `input_json_delta` 发完整 JSON
  字符串，再 `content_block_stop`。
- `agent_thought_chunk` 在 `_cognition.ai/thinking_complete` 到达时关块。
- `usage_update` 可能重复发多次，只取最后一次，且它是**会话累计**而不是单轮。因此在 turn
  开始时记一个 baseline，报给 Anthropic 的必须是 `累计 - baseline`（`session/prompt` 的结果里
  也有同样的 per-turn 数字，优先用它）。提前在工具处结束时，报"到此刻为止的增量"或 0，
  **绝不能把累计值当成这一条消息的 usage**，否则多轮下来 magpie 会成倍计费。
- `input_tokens = inputTokens - cachedReadTokens`，
  `cache_read_input_tokens = cachedReadTokens`，`cache_creation_input_tokens = cachedWriteTokens`。
- `stopReason` 映射：`end_turn→end_turn`、`max_tokens→max_tokens`、`cancelled→end_turn`、
  `refusal→end_turn`；桥接工具挂起时是我们自己合成 `tool_use`。
- **真流式**：边收边写，不等 turn 结束。`stream:false` 时把同样的事件折叠成一个 JSON body。

### 11.2 内部工具怎么展示（关键修正）

Anthropic 的 Messages schema 里，`tool_result` **只能出现在 user 消息**。把
`tool_use + tool_result` 写进 assistant message 是非法的：`@ai-sdk/anthropic` 与 magpie 的
网关都可能拒收或丢块，而 Devin 几乎每轮都会跑内部工具（exec/read/write），等于每轮都坏。

也不能只写 `tool_use`：客户端会尝试执行一个它没有的工具，报 "tool not found"，而且
"每个 tool_use 必须在下一个 user 消息里有 tool_result" 会被违反。

因此：

- 请求里带了 `thinking`（`body.thinking` 存在）且 `internal-tools` 开关为真 →
  内部工具渲染成 **thinking 块**：`▸ exec \`ls -la\` → 12 lines`。流式、可折叠、
  不会被当成工具调用。
- 否则 → **静默丢弃**（只保留最终的 text 与桥接 tool_use）。

**块的开闭协议（必须显式实现，不能靠"当前块"隐式状态）。** Devin 的正常节奏是
think → 内部工具 → 再 think，两类块会交替到达同一条流里。规则：

- 任意时刻最多一个 thinking 块处于打开状态。
- 收到 `agent_thought_chunk` 且当前打开的不是"thought 块" → 先 `content_block_stop`
  关掉当前块，再 `content_block_start` 开一个新的 thought 块。
- 收到内部 `tool_call` → 同样先关当前块，再单独开一个块写这一行工具摘要，立即关块
  （工具行不跨通知累积）。
- 这样 thought 与工具行**永远是独立的块、index 单调递增、互不重叠**，客户端看到的是
  "一段思考 / 一条工具 / 一段思考"，而不是被拼接成一段误导性的文字。
- 不合并的理由：合并会让"模型想了什么"和"模型跑了什么命令"在渲染上不可区分，而且
  一旦某条 `agent_thought_chunk` 迟到，合并版的边界会错位。
- 对应测试见 §14.2 第 3b 条。

代价：不开 thinking 的客户端看不到 Devin 的内部动作。这是刻意的取舍，写进 README。

### 11.3 输入方向

- `system` → 拼进第一条 user message 的前缀（Devin 无独立 system 通道）。只在新建会话时发。
- `thinking` / `redacted_thinking` 块 → **丢弃**，不回灌。
- 图片 → base64 原样转 ACP `{type:"image", data, mimeType}`；URL 图片先下载再转 base64。
- `max_tokens` 忽略（Devin 自己控制）。
- assistant prefill → ACP 不支持，本期忽略。
- 工具结果（`tool_result`）→ 不进 prompt，走 MCP（§7.2）。

## 12. 隔离与安全

- cwd = `<state>/ws/<hash>`（`<state>` 同上，即 `$XDG_CACHE_HOME/magpie/devin-acp`，不在项目目录内），每次新建；会话 evict 时删除。
- 不传 `--add-dir`，不读项目真实路径。真实工作通过桥接工具完成。
- **`--sandbox` 默认开启**（全局参数，写作 `devin --sandbox acp ...`）。这一条不是可选项：
  在 `bypass` 模式下 `Exec(...)` 会被自动批准，而 exec 默认以用户完整权限在系统任意位置执行 ——
  cwd 隔离只保护文件写，保护不了 `rm -rf ~`。`--sandbox` 把 exec 限制在 workspace 内写、
  其余只读，正好补上这个洞。
- 若 `--sandbox` 启动失败（Linux 缺 `bwrap`），**不要静默降级**：返回 503 并提示
  "安装 bubblewrap，或在插件选项里关闭 sandbox"。静默降级等于把上面的洞悄悄打开。
- session 模式默认 `bypass`（因为 cwd 是隔离空目录且 exec 已被沙箱约束），可切 `accept-edits`。
  注意：`accept-edits` 会自动批准 cwd 内的写，**权限桥对 cwd 内写不生效**（§3）。
- `session/request_permission`：选第一个 `kind` 为 allow 的选项，应答必须是嵌套形状
  `{outcome:{outcome:"selected",optionId}}`；没有 allow 选项则回 `{outcome:{outcome:"cancelled"}}`。
- MCP TCP 只绑 `127.0.0.1`，per-session token 握手，错误 token 立即断开。
- 工具注册表按会话隔离：A 会话的 token 不能调用 B 会话的工具。
- 进程退出（`process.on("exit"/"SIGINT"/"SIGTERM")`）用进程组 kill 清理所有子进程与临时目录，
  见 §4.4。
- 已知不可控：Devin 会加载团队级 MCP。接受，但在 README 说明。

## 13. 文件布局与打包

### 13.1 布局

```
packages/devin-acp/
  package.json          main: "./index.ts"
  index.ts
  src/contract.ts  src/pool.ts  src/bridge.ts  src/turn.ts
  src/anthropic.ts src/errors.ts src/cli.ts
  src/acp/{rpc.ts,client.ts}       ← 移植
  src/models.ts                    ← 移植
  mcp-stdio-proxy.cjs
  test/{turn,bridge,anthropic,models,acp/*}.test.ts
  test/fixtures/{fake-acp.ts,devin-models-real.json}
  README.md  README.en.md  LICENSE  NOTICE
```

`package.json`：

```json
{
  "type": "module",
  "main": "./index.ts",
  "files": ["index.ts", "src", "mcp-stdio-proxy.cjs", "README.md", "README.en.md", "LICENSE", "NOTICE"],
  "devDependencies": { "vitest": "^3", "typescript": "^5", "@types/node": "^22" },
  "scripts": { "test": "vitest run", "check": "bun scripts/check.mjs devin-acp" },
  "magpie": { "icon": "...", "name": "Devin (ACP)", "summary": {"en": "...", "zh": "..."}, "maxConcurrency": 2 }
}
```

`"type": "module"` 必须有（`.ts`/`.mjs` 混用、`import` 语法）；移植过来的 vitest 测试
依赖 `vitest` 与 `typescript` 作为 devDependency，运行时零依赖。
MCP proxy 用 `process.execPath` 启动，不能用 `node`：宿主是 Bun，装了 Bun 没装 Node 的机器上
`node` 不存在，桥接会整条失效。

删掉非法的 `magpie.options`（当前是 `{processModel, sessionMode}` 默认值，不是开关定义）。
`maxConcurrency` 2：每个请求占一个 ACP 会话。

### 13.2 让 check 可跑

`check.mjs` 依赖仓库根的 `registry.json` 与 `scripts/registry.mjs`，本仓库都没有。
上游副本已在本机：`/tmp/opencode/ref-plugins`（含 `scripts/{check,registry}.mjs`、
`registry.json`、`packages/{devin,agy-cli}`）。做法：从该目录**原样复制** `scripts/`，
并在 `registry.json` 加一条本包条目（格式照抄相邻条目）。
这两个文件只用于本地校验，不发布。

## 14. 测试

### 14.0 任务 0：前置 spike

写任何业务代码之前先做这三件，因为它们是全文仅有的三个"假设"：

1. `.ts` 入口能被 `bun scripts/check.mjs` 加载（§4.1）。
2. 进程组 kill 之后没有残留 `devin acp` 或其 MCP 子进程（§4.4）。
3. `devin acp` 在被 kill 后重启，replay 路径能接上（不需要 `session/load`）。
4. `devin --sandbox acp` 能起来，且 exec 确实被限制在 workspace 内（§12）。缺 `bwrap` 时
   的失败形态要记录下来，好写那条 503 文案。

任一条不通过，就按文档里写好的兜底调整（`bun build`），其余设计不变。

### 14.1 移植过来的（已绿）

`test/acp/rpc.test.ts`（12）、`test/acp/client.test.ts`（23 → 改造后 22）、`test/models.test.ts`（13）
原样带过来，共 47 个（client 删 3 条 fs 用例、加 2 条）。

### 14.2 新增

用 `test/fixtures/fake-acp.ts`（317 行，已存在）作为脚本化 ACP server，通过
`DEVIN_ACP_CLI_PATH` 替换真 `devin`。

1. 纯文本真流式（首个 chunk 到达即写出，不等 turn 结束）
2. thinking 块开关
3. **内部工具 → thinking 块，绝不出现 tool_result 块**（回归 Anthropic schema）
3b. thought / 内部工具 / thought 交替到达 → 三个独立的块，index 单调递增，无重叠、无合并
4. 桥接工具 → tool_use（id = bridgeCallId）、stop_reason、下一请求 resolve、turn 继续
5. 并行两个桥接工具 → 同一响应里两个 tool_use
6. **同工具同参数并行两次** → 两个不同 tool_use id，结果各自回到各自的调用（不串线）
7. 同会话并发请求 → 排队，不 409
8. parked 时收到新 user 消息 → cancel + 新 turn
9. abort → `session/cancel`
10. parked turn 不被 `TURN_TIMEOUT` 杀掉
11. 不认得的 `tool_use_id` → 当新一轮 + replay，且 preamble 保留 tool_use/tool_result 痕迹
12. historyHash 只算用户可编辑部分（assistant 回显不触发重建）
13. 未登录 → 401 + `X-Magpie-Sign-In`
14. 模型目录：session 探测优先、缓存命中、超时回退 `fellBack`
15. usage 卡片：`used` 不出现，`amount/limit` 正确，**且会话重建后卡片仍有数字**（按 key 索引）
16. `check.mjs` 契约（含任务 0 的 `.ts` 入口 spike）
17. parked 会话不被 `IDLE_MS` 淘汰；超过 `TOOL_TIMEOUT` 则被淘汰且 pending 按 isError 结掉
18. `tool_result` 到达时会话已被淘汰 → 走 replay 起新 turn，结果不丢
19. `--sandbox` 启动失败 → 503，不静默降级
20. 插件在 `input.magpie === undefined` 下可用（check.mjs 形状），选项回落到默认值
21. `auth.options` 每项 key 匹配 `/^[a-z0-9_-]{1,40}$/` 且 label 非空（宿主会静默丢弃不合规项）
22. `provider.models` 返回 `Record<modelId, Model>`，每项含 `family` 与 `capabilities.output`
23. 模型不在 121 个里 → 400，且不触碰账号状态
24. `TOOL_TIMEOUT` 到点 → MCP 收到 isError **且**发出 `session/cancel`
25. MCP proxy 用 `process.execPath` 启动（在没有 `node` 的 PATH 下仍能起来）

## 15. 已知限制

- 账号级剩余额度拿不到，usage 卡片只有 plan/user + 会话 token。
- 不开 thinking 的客户端看不到 Devin 的内部工具动作（§11.2）。
- 模型列表依赖一次 ACP 探测；探测失败时退到静态 4 项。
- 团队 MCP 无法禁用。
- 只用 in-process：会话随进程消失，重启后靠 replay 重建，不能 `session/load` 续接。
- assistant prefill、`max_tokens`、ACP 的 fs/terminal 客户端能力都不支持。
- `--sandbox` 是 Research Preview，依赖 Linux 的 bwrap；环境缺失时需要用户装包或关掉该选项。
- 内容哈希派生的会话 key 在"开头完全相同"的两个对话之间会碰撞；此时按 §5.3 开干净会话，
  不会串上下文，但代价是丢历史。
- 中途切换工具集合会触发会话重建（Devin 在 `session/new` 时固定 MCP 工具列表）。

## 16. 决策记录

| 决策 | 选项 | 结论 | 理由 |
|---|---|---|---|
| MCP 传输 | HTTP MCP vs stdio proxy | **stdio proxy** | `tools/call` 需挂起 30min，HTTP 客户端超时未验证且风险高；stdio 无超时语义 |
| 工具结果回传 | mid-turn prompt vs 挂起 MCP | **挂起 MCP** | 实测 mid-turn prompt 被合并，不可用 |
| 回合结束点 | 等 turn 结束 vs 遇桥接工具提前结束 | **提前结束** | 客户端必须先拿到 tool_use 才能执行 |
| 内部工具展示 | tool_use+tool_result vs thinking vs 静默 | **thinking（有 thinking 时）/ 静默** | Anthropic 不允许 assistant 里出现 tool_result；只写 tool_use 又会被客户端执行 |
| 工具 id | 映射 ACP `toolCallId` vs 直接用 `bridgeCallId` | **直接用 bridgeCallId** | 同参数并行按名字配对会串线；抑制自家 MCP 的 ACP 通知即可消除歧义 |
| 模型来源 | 目录 791 vs session 121 | **session 121 + 目录补价格** | 实测 `set_config_option` 拒绝非本 session 的模型 |
| 改造方式 | 增量改 `index.mjs` vs 移植 TS 重写 | **移植 `rpc/client/models` + 新写契约层** | 那三个模块 48 个测试已绿（rpc 12 / client 23 / models 13），只依赖 node 内置；剩余部分是 magpie 特有的，没有可复用代码 |
| 语言 | JS 单文件 vs TS 无构建 | **TS，`main: index.ts`** | magpie 宿主是 Bun，文档允许 .ts 入口；能直接带走 vitest 测试 |
| 登录 | 插件接管 OAuth vs 委托 CLI | **委托 CLI** | 用户已确认；宿主无 TTY，接管不可行 |
| 登录的 method 类型 | oauth vs api+authorize | **api + 哨兵 key** | oauth 必须返回 token；api+authorize 允许"只校验、不存凭据" |
| 隔离方式 | 仅 cwd vs cwd + `--sandbox` | **cwd + `--sandbox` 默认开** | bypass 下 `Exec(...)` 自动批准且以用户权限执行，cwd 保护不了；`--sandbox` 用 bwrap+seccomp 把 exec 限制在 workspace 内 |
| 进程模型 | daemon vs in-process | **只用 in-process** | 冷启动 735ms（实测）；daemon 的 session 累积与 `session/close` 语义未验证，不发布没测过的路径 |
| 入口语言 | `.mjs` vs `.ts` | **`.ts`** | 能直接带走已绿测试；唯一未实测的假设，用任务 0 spike 前置验证，失败则加一行 `bun build` 兜底 |
| 会话恢复 | 只 replay vs `session/load` + replay | **只 replay** | in-process 下没有可 load 的会话；load 能否重绑 mcpServers 也未验证 |
| 并发 | 409 vs 排队 | **排队** | 409 会变成用户可见错误，且 magpie 可能重试 |
| 分发 | magpie only vs 双入口 | **magpie only** | 用户已确认；省一个适配层 |
| 初始化位置 | `setup` vs `server()` | **`server()`** | 宿主 `loadPlugins` 只取 `default.server`，从不调用 `setup`（源码确认）；`setup` 留空只为过 check |
| 移植 `client.ts` | 原样 vs 改造 | **改造两处** | 原版声明 `readTextFile:true` 并真读文件（违反隔离），且把 `mcpServers: []` 写死（桥接失效） |
| `provider.models` 返回 | 数组/单对象 vs map | **`Record<modelId, Model>`** | 宿主 `Object.entries(next ?? {})`，其它形状直接丢空 |
| 选项 key | `inProcess` vs `in-process` | **全小写 + 必填 `label`** | 宿主 `OPTION_KEY=/^[a-z0-9_-]{1,40}$/`，大写项被静默丢弃 |
| 模型不在可选集 | 静默回退 vs 403 vs 400 | **400** | 回退会答非所选；403 会被记成账号权限问题 |
| MCP proxy 解释器 | `node` vs `process.execPath` | **`process.execPath`** | 宿主是 Bun，机器上可能没有 `node` |
| `TOOL_TIMEOUT` 到点 | 只回 isError vs 回错 + cancel | **回 isError + `session/cancel` + 标记 replay** | 否则 ACP turn 继续跑出客户端看不到的历史 |
