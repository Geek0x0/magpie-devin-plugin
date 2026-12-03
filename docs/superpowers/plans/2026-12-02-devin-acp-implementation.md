# Devin ACP (magpie plugin) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把本机 `devin acp` 包成一个 magpie provider 插件 `devin-acp`，支持真流式、跨回合工具桥接、进程池与会话恢复，并通过上游契约检查。

**Architecture:** 移植同集成 OpenCode 版本里已绿的三个模块（JSON-RPC 传输、ACP 客户端、模型目录解析），新写 magpie 契约层、进程池、MCP 桥、回合状态机和 Anthropic 流式编码器。一个 magpie 会话对应一个 `devin acp` 子进程；回合在桥接工具处挂起，HTTP 提前返回 `tool_use`，下一请求把工具结果从 MCP 层回灌到同一个 ACP turn。

**Tech Stack:** TypeScript（Bun 直接运行，无构建）、Node 内置模块（`child_process`、`net`、`fs/promises`、`crypto`）、vitest、Anthropic Messages 的 HTTP 形状（只实现线上协议，不依赖 `@ai-sdk/anthropic`）。

**Spec:** `docs/superpowers/specs/2026-12-02-devin-acp-design.md`（下称"设计文档"，§编号指该文件）

## Global Constraints

- 包目录 `packages/devin-acp/`；仓库根放 `package.json`（workspaces）、`registry.json`、`scripts/`（上游原样副本）。
- 入口 `main: "./index.ts"`；**无构建步骤**；包内相对导入一律写显式 `.ts` 扩展名（`import { AcpRpc } from "./acp/rpc.ts"`）；`tsconfig.json` 用 `allowImportingTsExtensions: true` + `noEmit: true` + `moduleResolution: "bundler"`。
- `package.json` **不要 `exports` 字段**：上游 `check.mjs` 取入口时 `exports` 优先于 `main`，留着会把检查指向旧文件。
- 依赖安装：仓库根跑 `bun install`；测试一律用 `bunx vitest run`（不要 `npx`）。
- 运行时零依赖；`vitest`、`typescript`、`@types/node` 只进 `devDependencies`。
- 入口文件只导出 `default` 和 `_internal`；`check.mjs` 会把任何导出函数当成插件。
- `default` 形状固定 `{ id, setup, server }`，`setup` 为空实现（宿主从不调用它）。
- 所有 `input.magpie` 访问写成 `input.magpie?.option?.(...)`，因为 `check.mjs` 不传 `magpie`。
- 错误码边界：401 = 未登录；400 = 模型不在本 session 可选集；503 = `devin` 缺失/崩溃/超时。**不用 403，不用 409。**
- 权限请求应答必须是嵌套形状 `{outcome:{outcome:"selected", optionId}}`。
- 会话工作目录只能是 `<state>/ws/<hash>`；`clientCapabilities.fs.readTextFile` 必须是 `false`。
- `devin` 子进程一律 `spawn(..., { detached: true })`，清理用 `process.kill(-pid, "SIGKILL")`。
- 子进程命令行固定 `devin [--sandbox] acp --process-model in-process [--model <id>]`；`--sandbox` 是全局参数，必须在 `acp` 之前。**本期只支持 in-process**（设计文档 §15）。
- MCP proxy 用 `process.execPath` 启动，禁止写 `node`。
- 时间常量（默认值，可被测试覆盖）：`TURN_TIMEOUT=300_000`、`TOOL_TIMEOUT=1_800_000`、`TOOL_BATCH_MS=60`、`IDLE_MS=600_000`、`MAX_LIVE=8`、`MODELS_TTL=21_600_000`、`MODELS_PROBE_TIMEOUT=1_500`。
- 所有可注入的副作用（起进程、读 CLI、时钟）必须能从参数传入，测试不许碰真 `devin`。

## Review Focus

1. **客户端回传了一个我们不认得的 `tool_use_id`**（会话被 evict、工具超时、重启后）——当成新一轮开始并带上工具结果做 replay，不能丢、不能报错、不能 409。
2. **同参数的两个工具并行调用**——两个 `tool_use` 必须拿到不同 id，结果回到各自调用，不能按名字或参数配对。
3. **Devin 跑了内部工具（exec/read/write）**——assistant 消息里绝不能出现 `tool_result`，也不能出现客户端不认识的 `tool_use`。
4. **`provider.models` 在冷启动且 `devin` 挂掉时被调用**——约 2s 内返回可用列表并标记 `fellBack`，不能挂住模型选择器。
5. **客户端在流式中途 abort**——发 `session/cancel` 并清掉挂起状态，不能留下永远 parked 的 turn 占着进程。

---

### Task 0: 仓库脚手架 + 契约空壳

先证明 `.ts` 入口能被 `check.mjs` 加载（设计文档 §4.1 里唯一未实测的打包假设），再往下做。

**Files:**
- Create: `package.json`（仓库根）
- Create: `registry.json`（仓库根）
- Create: `scripts/check.mjs`、`scripts/registry.mjs`（从 `/tmp/opencode/ref-plugins/scripts/` 原样复制）
- Create: `packages/devin-acp/tsconfig.json`
- Create: `packages/devin-acp/vitest.config.ts`
- Create: `packages/devin-acp/index.ts`
- Modify: `packages/devin-acp/package.json`

**Interfaces:**
- Consumes: 无
- Produces: `export default { id: "devin-acp", setup(): Promise<void>, server(input, options): Promise<Hooks> }`；`Hooks = { auth, config, provider, "chat.headers" }`；`packages/devin-acp/package.json` 的 `main`/`files`/`magpie` 字段。

- [ ] **Step 1: 复制上游校验脚本**

```bash
mkdir -p scripts
cp /tmp/opencode/ref-plugins/scripts/check.mjs /tmp/opencode/ref-plugins/scripts/registry.mjs scripts/
```

- [ ] **Step 2: 建仓库根 `package.json` 与 `registry.json`**

`package.json` 照抄 `/tmp/opencode/ref-plugins/package.json`（`private: true`、`workspaces: ["packages/*"]`、`scripts.check`）。

`registry.json`：**先读** `/tmp/opencode/ref-plugins/registry.json`，挑一条现有条目，把它当模板逐字段替换，不要凭印象写。只加一条：

```json
{ "package": "@magpie-community/opencode-devin-acp", "name": "Devin (ACP)",
  "providers": ["devin-acp"], "community": true,
  "summary": { "en": "Devin CLI through its ACP server.", "zh": "通过 ACP 接入本机 Devin CLI。" } }
```

- [ ] **Step 3: 建 `tsconfig.json` 与 `vitest.config.ts`**

`packages/devin-acp/tsconfig.json`：`{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","allowImportingTsExtensions":true,"noEmit":true,"strict":true,"skipLibCheck":true,"types":["node"]},"include":["index.ts","src","test"]}`。
`vitest.config.ts` 照抄兄弟仓库：`{test:{environment:"node", include:["test/**/*.test.ts"]}}`。

- [ ] **Step 4: 写契约空壳 `index.ts`**

`hooks()` 必须**已经包含 `auth.loader`**，否则 `check.mjs` 直接失败。`loader` 返回
`{baseURL, apiKey:"devin-cli", headers:{}, fetch: () => notReady()}`，`notReady()` 返回 503。
`provider.models` 返回 `Record<string, Model>`（4 个静态条目，设计文档 §8.4）。
`auth.methods` 是单个 `{type:"api", label:"Devin CLI", keyless:true, authorize}`，
`authorize` 暂返回 `{type:"failed", error:"not wired yet"}`；`auth.options` 四项
（`bypass`/`thinking`/`internal-tools`/`sandbox`），每项带 `label`，key 全小写。

- [ ] **Step 5: 改 `packages/devin-acp/package.json`**

`main: "./index.ts"`、**删除 `exports` 字段**、`type: "module"`、`files` 覆盖
`index.ts`/`src`/`mcp-stdio-proxy.cjs`/README/NOTICE/LICENSE、`devDependencies` 三项、
`magpie` 五个字段；删除非法的 `magpie.options`。

- [ ] **Step 6: 装依赖**

Run: `bun install`
Expected: 生成 `node_modules`，无错误。

- [ ] **Step 7: 跑契约检查**

Run: `bun scripts/check.mjs devin-acp`
Expected: 通过。若报 registry 校验错，打开 `scripts/registry.mjs` 看它要求的字段，按 Step 2 的模板补齐。

- [ ] **Step 8: 验证进程组清理可行**

```bash
bun -e 'const {spawn}=require("child_process");const p=spawn("sleep",["30"],{detached:true,stdio:"ignore"});process.kill(-p.pid,"SIGKILL");setTimeout(()=>console.log("killed"),200)'
pgrep -f "sleep 30" || echo "no orphan"
```

Expected: 打印 `killed` 且 `no orphan`。

- [ ] **Step 9: 验证 `--sandbox` 可用**

Run: `devin --help | rg -n sandbox`；再 `timeout 3 devin --sandbox acp --process-model in-process`
Expected: 帮助里有 `--sandbox`；进程能启动不报参数错。不支持则把 `sandbox` 选项默认值改 `false` 并记进 README。

- [ ] **Step 10: Commit**

```bash
git add package.json registry.json scripts packages/devin-acp
git commit -m "devin-acp: scaffold magpie contract shell with runnable check"
```

---

### Task 1: 类型 + JSON-RPC 传输 + 测试替身

**Files:**
- Create: `packages/devin-acp/src/types.ts`
- Create: `packages/devin-acp/src/acp/rpc.ts`
- Create: `packages/devin-acp/test/acp/rpc.test.ts`
- Create: `packages/devin-acp/test/fixtures/fake-acp.ts`
- Source: `/home/kshi/workspace/code/opencode-devin-plugin/src/acp/rpc.ts`、`src/types.ts`、`test/acp/rpc.test.ts`、`test/fixtures/fake-acp.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `class AcpRpc { constructor(opts: {spawn: () => ChildProcessWithoutNullStreams; requestTimeoutMs?: number}); start(): void; request<T>(method: string, params: unknown, opts?: {timeoutMs?: number; signal?: AbortSignal}): Promise<T>; notify(method: string, params: unknown): void; onNotification(fn: (method: string, params: unknown) => void): void; onRequest(fn: (method: string, params: unknown) => Promise<unknown>): void; close(): Promise<void> }`
  - `class AcpRpcError extends Error { readonly code: number; readonly data?: unknown }`
  - `src/types.ts` 导出：`AcpUpdate`、`AcpStopReason`、`PermissionOutcome`、`PermissionRequest`、`McpServerSpec`、`ConfigOption`、`SessionMode`、`DevinSettings`、`ModelInfo`、`Catalog`、`Message`、`ContentBlock`、`ParsedRequest`

- [ ] **Step 1: 复制 `types.ts`、测试与 fixture（**不要**复制 `rpc.ts`）**

复制 `src/types.ts`、`test/acp/rpc.test.ts`、`test/fixtures/fake-acp.ts` 到对应路径；把 `types.ts` 里 OpenCode 专有的字段去掉，保留
`DevinSettings`/`ModelInfo`/`Catalog`/`AcpUpdate`/`AcpStopReason`/`PermissionOutcome`，
新增 `Message = {role:"user"|"assistant"; content: string | ContentBlock[]}`、
`ContentBlock`（`text|image|tool_use|tool_result|thinking` 的联合）、`McpServerSpec`、
`ConfigOption`、`SessionMode = "accept-edits"|"smart"|"ask"|"plan"|"bypass"`、`ParsedRequest`。
导入路径改成 `.ts` 扩展名。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/acp/rpc.test.ts`
Expected: FAIL（`rpc.ts` 尚未实现）

- [ ] **Step 3: 移植 `rpc.ts`（从兄弟仓库复制，改导入路径）**

按设计文档 §3 的分帧规则（换行分隔、无 `Content-Length`、stderr 环形缓冲 8KiB、`timeoutMs: 0` 表示不限时）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/acp/rpc.test.ts`
Expected: **12 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: port ACP JSON-RPC transport and shared types"
```

---

### Task 2: 移植 ACP 客户端（含三处必改）

**Files:**
- Create: `packages/devin-acp/src/acp/client.ts`
- Create: `packages/devin-acp/test/acp/client.test.ts`
- Source: `/home/kshi/workspace/code/opencode-devin-plugin/src/acp/client.ts`、`test/acp/client.test.ts`

**Interfaces:**
- Consumes: `AcpRpc`、`AcpRpcError`、`types.ts`（Task 1）
- Produces:
  - `class AcpClient { constructor(rpc: AcpRpc, cfg: {cwd: string}); init(): Promise<void>; newSession(opts?: {mcpServers?: McpServerSpec[]; mode?: SessionMode}): Promise<{sessionId: string; configOptions: ConfigOption[]; modes: unknown}>; prompt(sessionId: string, blocks: unknown[], opts: {signal?: AbortSignal; onUpdate(u: AcpUpdate): void}): Promise<AcpStopReason>; cancel(sessionId: string): Promise<void>; setPermissionHandler(fn: (r: PermissionRequest) => Promise<PermissionOutcome>): void; setConfigOption(sessionId: string, configId: string, value: string): Promise<ConfigOption[]>; close(): Promise<void> }`（`mcpServers` **可选**：移植过来的测试会无参调用 `newSession()`）

- [ ] **Step 1: 复制测试并改造**

复制 `test/acp/client.test.ts`，做四处改动：
1. 删掉 3 条 `fs/readTextFile === true` / `fs/read_text_file` 用例，新增 2 条：
   `newSession 把 mcpServers 传给 session/new`、`newSession 返回 configOptions`。
2. 第 79 行 `expect(sessionId).toBe("sess-42")` → `expect(result.sessionId).toBe("sess-42")`。
3. 第 89 行用返回值当字符串的地方 → `result.sessionId`。
4. 导入路径改 `.ts`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/acp/client.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 复制 `client.ts` 并做三处修改**

1. `init()` 的 `clientCapabilities.fs` → `{ readTextFile: false, writeTextFile: false }`；删除 `readFileHandler`/`setReadFileHandler`；`fs/read_text_file` 一律回 `AcpRpcError(-32601)`。
2. `newSession(opts?)` 把 `opts?.mcpServers ?? []` 传进 `session/new`，返回 `{sessionId, configOptions, modes}`。
3. 新增 `setConfigOption(sessionId, configId, value)`，返回新的 `configOptions`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/acp/client.test.ts`
Expected: **22 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: port ACP client with mcpServers and no fs reads"
```

---

### Task 3: 移植模型目录解析

**Files:**
- Create: `packages/devin-acp/src/models.ts`
- Create: `packages/devin-acp/test/models.test.ts`
- Create: `packages/devin-acp/test/fixtures/devin-models-{real,free,paid,aliases}.json`（**四个都要**）
- Source: 兄弟仓库同名文件

**Interfaces:**
- Consumes: `types.ts`（Task 1）
- Produces:
  - `parseCatalog(json: unknown): Catalog`
  - `loadCatalog(settings: {binary: string; modelsTTLms: number}, deps?: {cacheDir?: string; now?: () => number; run?: (b: string, a: string[]) => Promise<string>}): Promise<Catalog>`

- [ ] **Step 1: 复制测试与四个 fixture**

```bash
cp .../test/models.test.ts packages/devin-acp/test/models.test.ts
cp .../test/fixtures/devin-models-*.json packages/devin-acp/test/fixtures/
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/models.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 复制 `models.ts` 并改导入**

原样复制（`cost_summary` 前三段、`cost_tier:"Free"` 归零、缺失默认 262144/32768、缓存原子写）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/models.test.ts`
Expected: **13 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: port model catalog parsing"
```

---

### Task 4: `devin` 子进程调用层

**Files:**
- Create: `packages/devin-acp/src/cli.ts`
- Create: `packages/devin-acp/test/cli.test.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `type AuthStatus = { signedIn: boolean; name?: string; email?: string; plan?: string; tier?: string; userId?: string }`
  - `readAuthStatus(opts?: {binary?: string; force?: boolean}): Promise<AuthStatus>`（60s 缓存，5s 超时）
  - `listModelsJson(opts?: {binary?: string; timeoutMs?: number}): Promise<unknown>`
  - `cliPath(): string`（`process.env.DEVIN_ACP_CLI_PATH || "devin"`）
  - `class CliTimeoutError`、`class CliMissingError`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/cli.test.ts
it("parses a signed-in status", async () => {
  const st = await readAuthStatus({ binary: fakeBin("Logged in (via Devin).\nPlan  Max\nName  Ada\nEmail a@b.c\nUser ID  u-1"), force: true })
  expect(st).toEqual({ signedIn: true, name: "Ada", email: "a@b.c", plan: "Max", userId: "u-1" })
})
it("treats other output as signed out", async () => {
  expect((await readAuthStatus({ binary: fakeBin("Not logged in"), force: true })).signedIn).toBe(false)
})
it("times out a hanging models list", async () => {
  await expect(listModelsJson({ binary: fakeBin("", 5000), timeoutMs: 50 })).rejects.toBeInstanceOf(CliTimeoutError)
})
```

`fakeBin(content, sleepMs = 0)` 写一个**内容写死**的临时 shell 脚本，绝不读位置参数 ——
`execFile` 会传 `["auth","status"]` / `["models","list","--format","json"]`，`$1` 永远是子命令名：

```sh
#!/bin/sh
printf '%s\n' 'Logged in (via Devin).' 'Plan  Max' 'Name  Ada' 'Email a@b.c' 'User ID  u-1'
```
（`content` 按行拆开逐行 `printf '%s\n'`，空行也照发；`sleepMs > 0` 时在末尾追加一行字面量 `sleep 5`。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/cli.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `cli.ts`**

`execFile` + `timeout` + `maxBuffer: 16*1024*1024`；输出含 `Logged in` 视为已登录，按行抓
`Plan|Name|Email|User ID`；ENOENT → `CliMissingError`；超时 → `CliTimeoutError`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/cli.test.ts`
Expected: **3 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add devin CLI auth status and model list helpers"
```

---

### Task 5: MCP 桥（TCP server + stdio proxy）

**Files:**
- Create: `packages/devin-acp/src/bridge.ts`
- Modify: `packages/devin-acp/mcp-stdio-proxy.cjs`
- Create: `packages/devin-acp/test/bridge.test.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `type BridgeTool = { name: string; description: string; inputSchema: unknown }`
  - `type BridgeCall = { bridgeCallId: string; name: string; input: unknown }`
  - `class McpBridge { static start(opts: {tools: BridgeTool[]}): Promise<McpBridge>; readonly port: number; readonly token: string; readonly serverName: string; setTools(tools: BridgeTool[]): void; setOnCall(fn: (call: BridgeCall) => void): void; resolve(bridgeCallId: string, text: string, isError: boolean): boolean; stop(): Promise<void> }`
  - `anthropicToolsToBridgeTools(tools: unknown[]): BridgeTool[]`
  - `toolHashOf(tools: BridgeTool[]): string`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/bridge.test.ts
it("lists tools and blocks until resolve", async () => {
  const b = await McpBridge.start({ tools: [tool("read_file")] })
  let got: BridgeCall | undefined
  b.setOnCall((c) => { got = c })
  const c = await connectProxy(b)                       // 起 proxy 子进程，读它的 stdout
  expect(await c.listTools()).toContain("read_file")
  const pending = c.call("read_file", { path: "a" })
  await waitFor(() => got !== undefined)
  expect(b.resolve(got!.bridgeCallId, "ok", false)).toBe(true)
  expect(await pending).toMatchObject({ content: [{ type: "text", text: "ok" }] })
})
it("destroys the socket on a wrong handshake token", async () => {
  const b = await McpBridge.start({ tools: [] })
  await expect(connectRaw(b.port, { magpie_bridge_token: "wrong" })).rejects.toThrow(/closed/)
})
it("gives two identical parallel calls distinct ids and results", async () => {
  const b = await McpBridge.start({ tools: [tool("read_file")] })
  const seen: BridgeCall[] = []; b.setOnCall((c) => seen.push(c))
  const c = await connectProxy(b)
  const a = c.call("read_file", { path: "same" }), z = c.call("read_file", { path: "same" })
  await waitFor(() => seen.length === 2)
  expect(seen[0].bridgeCallId).not.toBe(seen[1].bridgeCallId)
  b.resolve(seen[1].bridgeCallId, "second", false); b.resolve(seen[0].bridgeCallId, "first", false)
  expect(await a).toMatchObject({ content: [{ text: "first" }] })
  expect(await z).toMatchObject({ content: [{ text: "second" }] })
})
it("returns false for an unknown bridgeCallId", async () => {
  const b = await McpBridge.start({ tools: [] })
  expect(b.resolve("nope", "", false)).toBe(false)
})
it("proxy sends the token handshake itself", async () => {
  const b = await McpBridge.start({ tools: [] })
  const c = await connectProxy(b)                      // 不做任何握手，直接 listTools
  expect(await c.listTools()).toEqual([])              // 能通说明 proxy 自己发了
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/bridge.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `bridge.ts` 与 proxy**

TCP 只绑 `127.0.0.1`，`port=0`；`token=crypto.randomUUID()`；首行必须是
`{"magpie_bridge_token":"<token>"}`，否则 `socket.destroy()`。`tools/call` 生成
`bridgeCallId=crypto.randomUUID()`，登记 `{resolve, socket, rpcId}`，调 `onCall` 后**不回包**；
`resolve()` 发 `{jsonrpc:"2.0", id: rpcId, result:{content:[{type:"text",text}], isError}}`。
**proxy 在 connect 后先自己写握手行**，再双向转发 stdin/stdout（否则真实 MCP 路径在 T15 才暴露问题）。
`toolHashOf` = 对 `name+description+JSON.stringify(inputSchema)` 排序后 sha256 前 16 位。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/bridge.test.ts`
Expected: **5 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add loopback MCP bridge with token handshake"
```

---

### Task 6: `fake-devin` 测试替身

真实的 `devin acp` 才能证明运行时行为，但 CI 里不能跑它。这个替身要能：说 ACP、按脚本发
通知、**spawn `mcpServers` 并对它发 `tools/call`**、记录 trace 供断言。

**Files:**
- Create: `packages/devin-acp/test/fixtures/fake-devin.ts`
- Create: `packages/devin-acp/test/fixtures/fake-devin`（可执行 shell wrapper）
- Create: `packages/devin-acp/test/fake-devin.test.ts`

**Interfaces:**
- Consumes: `mcp-stdio-proxy.cjs`（Task 5）
- Produces:
  - 可执行入口：`test/fixtures/fake-devin`，接受任意 `devin` argv（忽略），用 `bun` 运行 `fake-devin.ts`
  - 环境变量：`DEVIN_ACP_SCENARIO`（JSON）、`DEVIN_ACP_TRACE`（输出文件路径）
  - `type Scenario = { models?: string[]; images?: string[]; steps: Step[]; stopReason?: AcpStopReason; hold?: number }`，`Step = {type:"text",text} | {type:"thought",text} | {type:"toolCall",name,input} | {type:"cancel"}`（`hold` 是"发出最后一条 step 后、返回 `session/prompt` 结果前"的毫秒延迟，供"流式先到"测试用；`stopReason` 决定 `session/prompt` 的返回值，默认 `end_turn`）
  - 测试辅助 `runFakeDevin(scenario, args?): {request(method: string, params: unknown): Promise<any>; notify(method: string, params: unknown): void; trace(): Trace; stop(): Promise<void>}`（在 `test/helpers/fake.ts`）

- [ ] **Step 1: 写会失败的测试**

```ts
// test/fake-devin.test.ts
it("answers initialize and session/new with model configOptions", async () => {
  const r = runFakeDevin({ models: ["adaptive", "swe-2-1-medium"], steps: [{ type: "text", text: "hi" }] })
  const init = await r.request("initialize", { protocolVersion: 1 })
  expect(init.agentCapabilities.loadSession).toBe(true)
  const s = await r.request("session/new", { cwd: "/tmp", mcpServers: [] })
  expect(s.configOptions.find((o: any) => o.category === "model").options.map((o: any) => o.value))
    .toEqual(["adaptive", "swe-2-1-medium"])
})
it("spawns the mcp server and calls the scripted tool", async () => {
  const b = await McpBridge.start({ tools: [tool("read_file")] })       // 真 bridge，否则 proxy 连到空端口
  b.setOnCall((c) => b.resolve(c.bridgeCallId, "DATA", false))
  const r = runFakeDevin({ steps: [{ type: "toolCall", name: "read_file", input: { path: "a" } }, { type: "text", text: "done" }] })
  const s = await r.request("session/new", { cwd: "/tmp", mcpServers: [{ name: b.serverName, command: process.execPath, args: [proxyPath, String(b.port), b.token] }] })
  await r.request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] })
  expect(r.trace().toolCalls[0]).toMatchObject({ name: "read_file", input: { path: "a" } })
  await b.stop()
})
it("records session/cancel", async () => {
  const r = runFakeDevin({ steps: [{ type: "text", text: "slow" }] })
  const s = await r.request("session/new", { cwd: "/tmp", mcpServers: [] })
  r.notify("session/cancel", { sessionId: s.sessionId })
  await waitFor(() => r.trace().cancels.length === 1)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/fake-devin.test.ts`
Expected: FAIL（fixture 不存在）

- [ ] **Step 3: 实现替身**

`fake-devin.ts` 顶部 `#!/usr/bin/env bun`，从 `DEVIN_ACP_SCENARIO` 读脚本，stdin/stdout 走换行 JSON-RPC；
`session/new` 返回 `configOptions` 三段（mode/model/thought_level），model 段由 `scenario.models` 生成，
`_meta["cognition.ai/supportsImages"]` 由 `scenario.images` 决定；`session/prompt` 逐条执行 steps，
`toolCall` 时对 `mcpServers[0]` spawn 出的子进程发 MCP `initialize`/`tools/list`/`tools/call`，
把 `content[0].text` 作为 `tool_call_update` 的 content 发回并继续；`session/set_config_option` 在
`value` 不属于 `scenario.models` 时回 JSON-RPC 错误 `-32602`（真实 Devin 就是这样拒绝的，T13 的 400 测试依赖它），
属于时回新的 `configOptions`；trace 写 `{argv, notifications, toolCalls, cancels, configOptions, prompts}`。

**trace 必须每发生一个事件就追加并 flush 到文件**，不能等进程退出时一次性写：T8 的工具超时测试在
进程还活着时用 `waitFor(() => trace().cancels.length === 1)` 轮询，T13 的 replay 测试也在进程存活期间
读 `traceOf().prompts[0]`。`trace()` 每次调用都重新读并解析当前文件内容。

`test/helpers/fake.ts` 提供 `runFakeDevin`（临时目录、进程、行协议客户端）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/fake-devin.test.ts`
Expected: **3 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add scripted fake devin ACP server for runtime tests"
```

---

### Task 7: 进程池与会话生命周期

**Files:**
- Create: `packages/devin-acp/src/pool.ts`
- Create: `packages/devin-acp/test/pool.test.ts`

**Interfaces:**
- Consumes: `AcpRpc`/`AcpClient`（T1/T2）、`McpBridge`/`toolHashOf`（T5）、`fake-devin`（T6）
- Produces:
  - `type Session = { key: string; client: AcpClient; sessionId: string; cwd: string; model: string; mode: SessionMode; toolHash: string; historyHash: string; bridge: McpBridge; lastUsedAt: number; parkedAt: number | null }`（**不含 `turn`**，由 T8 用 `WeakMap` 持有）
  - `type AcquireOpts = { model: string; tools: BridgeTool[]; mode?: SessionMode; onToolCall: (c: BridgeCall) => void }`
  - `class Pool { constructor(cfg: PoolConfig); acquire(key: string, opts: AcquireOpts): Promise<Session>; has(key: string): Promise<boolean>; evict(key: string): Promise<void>; touch(s: Session): void; sweep(now?: number): void; parkedCount(): number; readonly live: number; shutdown(): Promise<void> }`
  - `type PoolConfig = { binary: string; stateDir: string; sandbox: boolean; sessionMode: SessionMode; maxLive: number; idleMs: number }`
  - `spawnDevin(cfg: PoolConfig, args: string[]): ChildProcess`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/pool.test.ts —— binary 指向 test/fixtures/fake-devin
it("spawns detached with sandbox before acp", async () => {
  const p = spawnDevin(cfg(), ["--model", "adaptive"])
  expect(p.spawnargs.slice(1)).toEqual(["--sandbox", "acp", "--process-model", "in-process", "--model", "adaptive"])
  expect((p as any).spawnfile).toBe(cfg().binary)
  p.kill()
})
it("reuses the session for the same key", async () => {
  const a = await pool.acquire("k", opts()), b = await pool.acquire("k", opts())
  expect(b.sessionId).toBe(a.sessionId)
})
it("evicts LRU beyond maxLive", async () => {
  await pool.acquire("a", opts()); await pool.acquire("b", opts()); await pool.acquire("c", opts())
  expect(pool.live).toBe(2); expect(await pool.has("a")).toBe(false)
})
it("does not idle-evict a parked session", async () => {
  const s = await pool.acquire("k", opts()); s.parkedAt = Date.now()
  pool.sweep(Date.now() + 60_000)
  expect(await pool.has("k")).toBe(true)
})
it("evicts an all-parked pool by oldest park and errors its pending calls", async () => {
  const p = poolWith({ maxLive: 1 })
  const a = await p.acquire("a", opts()); a.parkedAt = 1_000
  const b = await p.acquire("b", opts()); b.parkedAt = 2_000
  p.sweep(3_000)
  expect(await p.has("a")).toBe(false)
  expect(await p.has("b")).toBe(true)
  expect(errorCallsFor("a")).toContain("evicted")
})
it("kills the whole process group and removes the cwd on evict", async () => {
  const s = await pool.acquire("k", opts()); const cwd = s.cwd
  await pool.evict("k")
  expect(existsSync(cwd)).toBe(false); expect(isRunning(s)).toBe(false)
})
it("answers permission requests with the first allow option", async () => {
  const s = await pool.acquire("k", opts())
  const out = await s.client["permissionHandler"]({ sessionId: s.sessionId, toolCall: {}, options: [{ optionId: "no", kind: "reject_once" }, { optionId: "yes", kind: "allow_once" }] })
  expect(out).toEqual({ outcome: { outcome: "selected", optionId: "yes" } })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/pool.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `pool.ts`**

`acquire` 命中则 `touch` 并返回；未命中则 `mkdtemp(join(stateDir,"ws","s-"))` → `McpBridge.start`
→ `setOnCall(opts.onToolCall)` → `spawnDevin` → `client.init()` → `setPermissionHandler`（选第一个
`kind` 以 `allow` 开头的选项，否则 `{outcome:{outcome:"cancelled"}}`）→
`newSession({mcpServers:[{name: bridge.serverName, command: process.execPath, args:[PROXY, port, token], env:[]}], mode})`
→ `setConfigOption(model)` → 登记。

**`acquire` 自己就要立刻执行 `maxLive` 上限**（不能只靠 30s 的 `sweep`，否则测试里的 `pool.live`
在 `acquire` 之后就已经超了）：登记完新会话后，若 `live > maxLive`，按"非 parked LRU → 最早 parked"
的顺序淘汰，**刚 acquire 的那个会话永远不是被淘汰者**；淘汰时把它的 pending 调用以 isError 结掉。

`evict`：`bridge.stop()` → `kill(-pid)` → `rm(cwd,{recursive:true})`。
`sweep(now)`: 非 parked 且超 `idleMs` → evict；再复用同一套 `maxLive` 淘汰逻辑。
定时器 30s 调 `sweep()`；`process.on("exit"|"SIGINT"|"SIGTERM")` → `shutdown()`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/pool.test.ts`
Expected: **7 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add session pool with process-group teardown"
```

---

### Task 8: 回合状态机

**Files:**
- Create: `packages/devin-acp/src/turn.ts`
- Create: `packages/devin-acp/test/turn.test.ts`

**Interfaces:**
- Consumes: `Session`/`Pool`（T7）、`BridgeCall`（T5）
- Produces:
  - `type TurnUsage = { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number; used: number; size: number }`
  - `type TurnEvents = { text(d: string): void; thought(d: string): void; internalTool(line: string): void; usage(u: TurnUsage): void; toolUse(c: BridgeCall): void; end(r: AcpStopReason): void; error(e: unknown): void }`
  - `type Turn = { parked: boolean; pending: Map<string, BridgeCall>; resolveToolResult(id: string, text: string, isError: boolean): boolean; cancel(): void; done: Promise<void> }`
  - `type TurnOpts = { turnTimeoutMs?: number; toolTimeoutMs?: number; batchMs?: number; signal?: AbortSignal }`
  - `startTurn(session: Session, prompt: unknown[], ev: TurnEvents, opts?: TurnOpts): Turn`
  - `activeTurn(session: Session): Turn | undefined`
  - `queueFor<T>(session: Session, fn: () => Promise<T>): Promise<T>`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/turn.test.ts —— 用 fake-devin 脚本驱动
it("emits tool_use after the batch window and ends the turn", async () => {
  const ev = recorder()
  const t = await startWith(steps => steps, [{ type: "toolCall", name: "a", input: {} }, { type: "toolCall", name: "b", input: {} }], ev, { batchMs: 20 })
  await t.done
  expect(ev.toolUses.map(x => x.name)).toEqual(["a", "b"])
  expect(ev.ends).toEqual(["end_turn"])
})
it("keeps the ACP turn alive while parked", async () => {
  const t = await startWithOneTool()
  await t.done
  expect(t.parked).toBe(true); expect(trace().cancels).toEqual([])
})
it("resumes the same turn when the tool result arrives", async () => {
  const t = await startWithOneTool(); await t.done
  expect(t.resolveToolResult([...t.pending.keys()][0], "ok", false)).toBe(true)
  await waitFor(() => ev.texts.includes("after-tool"))
  expect(ev.toolUses).toHaveLength(1)
})
it("does not time out a parked turn", async () => {
  const t = await startWithOneTool({ turnTimeoutMs: 50 }); await t.done
  await sleep(200)
  expect(ev.errors).toEqual([]); expect(t.parked).toBe(true)
})
it("cancels and errors the call on tool timeout", async () => {
  const t = await startWithOneTool({ toolTimeoutMs: 50 }); await t.done
  await waitFor(() => trace().cancels.length === 1)
  expect(t.pending.size).toBe(0)
})
it("serializes concurrent requests on one session", async () => {
  const order: string[] = []
  await Promise.all([queueFor(s, async () => { order.push("a1"); await sleep(30); order.push("a2") }), queueFor(s, async () => { order.push("b") })])
  expect(order).toEqual(["a1", "a2", "b"])
})
it("aborts on signal", async () => {
  const ac = new AbortController(); const t = await startWithOneTool({ signal: ac.signal }); await t.done
  ac.abort(); await waitFor(() => trace().cancels.length === 1)
})
it("returns false for an unknown tool id", async () => {
  const t = await startWithOneTool(); await t.done
  expect(t.resolveToolResult("unknown", "", false)).toBe(false)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/turn.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `turn.ts`**

`onUpdate` 映射：`agent_message_chunk`→`text`；`agent_thought_chunk`→`thought`；
`usage_update`→算增量（见设计文档 §11.1）并带 `used/size`；`tool_call` 且
`_meta["cognition.ai/toolName"]` 以 `mcp__<serverName>__` 开头 → **丢弃**；其它内部 `tool_call` → `internalTool`；
`user_message_chunk` → 忽略。`onToolCall` 收集进 batch，`batchMs` 后逐个 `ev.toolUse`，
然后 `ev.end("end_turn")`、`turn.parked=true`、`session.parkedAt=Date.now()`，**不 cancel**。
`resolveToolResult` 命中则 `bridge.resolve` 并删除；未命中返回 `false`。
`toolTimeoutMs` 到点：`bridge.resolve(id,"tool timed out",true)` + `client.cancel()`。
`turnTimeoutMs` 只在非 parked 时计时。`signal` abort → `client.cancel()`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/turn.test.ts`
Expected: **8 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add turn state machine with parked tool continuations"
```

---

### Task 9: 历史 replay

**Files:**
- Create: `packages/devin-acp/src/replay.ts`
- Create: `packages/devin-acp/test/replay.test.ts`

**Interfaces:**
- Consumes: `Message`（`types.ts`，T1）
- Produces:
  - `historyHashOf(messages: Message[], system: string): string`
  - `buildPreamble(messages: Message[], opts?: {maxBytes?: number; toolResultBytes?: number}): string`
  - `splitBlocks(text: string, maxBytes?: number): string[]`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/replay.test.ts
it("ignores assistant echoes and tool results in the hash", () => {
  const base: Message[] = [{ role: "user", content: "q" }]
  const h = historyHashOf(base, "sys")
  expect(historyHashOf([...base, { role: "assistant", content: "a" }], "sys")).toBe(h)
  expect(historyHashOf([...base, { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "x" }] }], "sys")).toBe(h)
  expect(historyHashOf([...base, { role: "user", content: "q2" }], "sys")).not.toBe(h)
})
it("keeps tool traces in the preamble", () => {
  const p = buildPreamble([
    { role: "user", content: "q" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "DATA" }] },
  ])
  expect(p).toContain("[tool_use read_file]")
  expect(p).toContain("[tool_result]")
  expect(p).toContain("DATA")
})
it("truncates the oldest tool results first", () => {
  const p = buildPreamble(manyTools(20), { toolResultBytes: 10 })
  expect(p.indexOf("[tool_result]")).toBeGreaterThan(-1)
  expect(p).toContain("…")                     // 被截断的标记
})
it("never truncates the original question", () => {
  const p = buildPreamble(manyTools(20), { maxBytes: 200 })
  expect(p).toContain("ORIGINAL-QUESTION")
})
it("splits an oversized prompt into blocks", () => {
  expect(splitBlocks("x".repeat(200_000)).length).toBe(2)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/replay.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `replay.ts`**

格式照设计文档 §7.3；工具结果截到 `toolResultBytes`（默认 2KiB），先砍最老工具结果再砍最老轮次，
user 原始提问不截断；`splitBlocks` 按 128KiB 切。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/replay.test.ts`
Expected: **5 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add history replay with tool traces"
```

---

### Task 10: Anthropic 编码器

**Files:**
- Create: `packages/devin-acp/src/anthropic.ts`
- Create: `packages/devin-acp/test/anthropic.test.ts`

**Interfaces:**
- Consumes: `TurnEvents`/`TurnUsage`（T8）、`Message`/`ContentBlock`/`ParsedRequest`（T1）
- Produces:
  - `parseRequest(body: unknown): ParsedRequest`（`{model, system, messages, tools, stream, thinking, maxTokens}`）
  - `createStreamEncoder(opts: {model: string; thinking: boolean; internalTools: boolean; stream: boolean}): { events: TurnEvents; response(): Response }`
  - `collectResponse(events: TurnEvents): unknown`
  - `errorResponse(status: number, type: string, message: string, headers?: Record<string,string>): Response`
  - `toolResultsOf(messages: Message[]): {id: string; text: string; isError: boolean}[]`
  - `toAcpBlocks(message: Message): unknown[]`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/anthropic.test.ts
it("never emits tool_result in the assistant message", async () => {
  const { events, response } = createStreamEncoder({ model: "m", thinking: true, internalTools: true, stream: true })
  events.internalTool("▸ exec ls"); events.text("done"); events.end("end_turn")
  const raw = await response().text()
  expect(raw).not.toContain("tool_result")
  expect(raw).toContain('"text_delta"')
})
// 注意：`Response` 的 body 只能异步读，凡是要看事件流的测试都必须是 `async` 且 `await response().text()`。
it("opens and closes thinking blocks without overlap", async () => {
  const { events, response } = createStreamEncoder({ model: "m", thinking: true, internalTools: true, stream: true })
  events.thought("a"); events.text("b"); events.thought("c"); events.internalTool("▸ t"); events.end("end_turn")
  const idx = rawEvents(await response().text()).filter(e => e.type === "content_block_start").map(e => e.index)
  expect(idx).toEqual([...idx].sort((x, y) => x - y))
  expect(new Set(idx).size).toBe(idx.length)
})
it("emits tool_use with the bridge id and input json delta", async () => {
  const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true })
  events.toolUse({ bridgeCallId: "u1", name: "read_file", input: { path: "a" } }); events.end("end_turn")
  const evs = rawEvents(await response().text())
  expect(evs.find(e => e.content_block?.type === "tool_use").content_block).toMatchObject({ id: "u1", name: "read_file" })
  expect(evs.find(e => e.delta?.type === "input_json_delta").delta.partial_json).toBe('{"path":"a"}')
})
it("forces stop_reason tool_use when a tool_use was emitted", async () => {
  const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true })
  events.toolUse({ bridgeCallId: "u1", name: "read_file", input: {} }); events.end("end_turn")
  expect(rawEvents(await response().text()).at(-1).delta).toMatchObject({ stop_reason: "tool_use" })
})
it("reports per-turn usage, not the session total", async () => {
  const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true })
  events.usage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 0, used: 1000, size: 262144 })
  events.end("end_turn")
  const last = rawEvents(await response().text()).at(-1)
  expect(last.usage).toMatchObject({ output_tokens: 20 })
})
it("parses tool_result blocks", () => {
  expect(toolResultsOf([{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x", is_error: true }] }]))
    .toEqual([{ id: "t1", text: "x", isError: true }])
})
it("returns a non-stream body with the same blocks", () => {
  const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: false })
  events.text("hi"); events.end("end_turn")
  expect(response().headers.get("content-type")).toContain("application/json")
})
it("builds anthropic error bodies", async () => {
  expect(await errorResponse(401, "authentication_error", "x").json()).toMatchObject({ type: "error", error: { type: "authentication_error" } })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/anthropic.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `anthropic.ts`**

事件序列照设计文档 §11.1；tool_use 的 `content_block_start` 带 `input:{}`，随后一条
`input_json_delta`；`internalTools && thinking` 时 `internalTool` 开一个 thinking 块写一行后立刻关；
`stream` 决定返回 `text/event-stream` 还是 JSON。

**`stop_reason` 由编码器决定，不由调用方传入**：只要这一条 assistant 消息里出现过任何
`tool_use` 块，最终 `stop_reason` 就是 `"tool_use"`（即使 `events.end()` 传的是 `end_turn`，
因为 T8 在 parked 批次上就是调 `ev.end("end_turn")`）；没有 tool_use 时按传入值映射。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/anthropic.test.ts`
Expected: **8 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add Anthropic stream encoder"
```

---

### Task 11: usage 卡片

**Files:**
- Create: `packages/devin-acp/src/usage.ts`
- Create: `packages/devin-acp/test/usage.test.ts`

**Interfaces:**
- Consumes: `readAuthStatus`（T4）
- Produces:
  - `recordUsage(key: string, u: {used: number; size: number}): void`
  - `forgetUsage(key: string): void`
  - `buildUsage(deps: {readAuthStatus: () => Promise<AuthStatus>}): Promise<UsageResult>`
  - `type UsageResult = {plan?: string; user?: string; signIn?: "expired"; windows: UsageWindow[]}`
  - `type UsageWindow = {name: string; amount?: number; limit?: number; unit?: "tokens"; display?: string}`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/usage.test.ts
it("never sends a used percentage", async () => {
  recordUsage("k", { used: 1200, size: 262144 })
  const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true, plan: "Max", name: "Ada" }) })
  expect(JSON.stringify(u)).not.toContain('"used"')
})
it("reports the last session context as amount/limit", async () => {
  recordUsage("k", { used: 1200, size: 262144 })
  const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true }) })
  expect(u.windows[0]).toMatchObject({ amount: 1200, limit: 262144, unit: "tokens" })
})
it("degrades to plan and user only", async () => {
  forgetUsage("k")
  const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true, plan: "Max", name: "Ada" }) })
  expect(u).toMatchObject({ plan: "Max", user: "Ada", windows: [] })
})
it("marks signIn expired when signed out", async () => {
  const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: false }) })
  expect(u.signIn).toBe("expired")
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/usage.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `usage.ts`**

模块级 `Map<string,{used,size}>` 以 magpie `key` 为键，每轮覆盖，evict 时 `forgetUsage`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/usage.test.ts`
Expected: **4 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add usage card"
```

---

### Task 12: 契约层（config / auth / provider.models / chat.headers）

**Files:**
- Create: `packages/devin-acp/src/contract.ts`
- Modify: `packages/devin-acp/index.ts`
- Create: `packages/devin-acp/test/contract.test.ts`

**Interfaces:**
- Consumes: `readAuthStatus`/`listModelsJson`（T4）、`loadCatalog`/`Catalog`（T3）、`buildUsage`/`recordUsage`（T11）、`AcpRpc`/`AcpClient`（T1/T2）
- Produces:
  - `buildHooks(input: PluginInput, options?: PluginOptions, deps?: HooksDeps): Promise<Hooks>`
  - `type HooksDeps = { fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; readAuthStatus?: typeof readAuthStatus; listModelsJson?: typeof listModelsJson; probeSessionModels?: typeof probeSessionModels; now?: () => number; stateDir?: string }`
  - `type PluginOptions = { bypass?: boolean; thinking?: boolean; internalTools?: boolean; sandbox?: boolean }`
  - `PROVIDER_ID = "devin-acp"`、`BASE_URL = "http://127.0.0.1:0/devin-acp"`
  - `probeSessionModels(cfg: {binary: string; stateDir: string; timeoutMs?: number}): Promise<{ids: string[]; images: Set<string>}>`
  - `toOpenCodeModels(catalog: Catalog, ids: string[], images: Set<string>): Record<string, Model>`

- [ ] **Step 1: 写会失败的测试**

```ts
// test/contract.test.ts
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const input = (o: any = {}) => ({ client: {}, project: {}, directory: "/tmp/dac", worktree: "/tmp/dac", $: undefined, ...o })
// 每个测试都必须拿到全新的 stateDir：缓存文件是共享的，复用 tmpdir() 会让后面的用例读到前面写下的 models.json。
const deps = (o: any = {}): HooksDeps => ({
  readAuthStatus: async () => ({ signedIn: true, plan: "Max", name: "Ada" }),
  listModelsJson: async () => fixture("devin-models-real.json"),
  probeSessionModels: async () => ({ ids: ["adaptive", "swe-2-1-medium"], images: new Set(["swe-2-1-medium"]) }),
  stateDir: mkdtempSync(join(tmpdir(), "dac-contract-")), ...o,
})
it("declares npm and static models for check.mjs", async () => {
  const h = await buildHooks(input(), {}, deps()); const cfg: any = { provider: {} }; await h.config(cfg)
  expect(cfg.provider["devin-acp"].npm).toBe("@ai-sdk/anthropic")
  expect(Object.keys(cfg.provider["devin-acp"].models).length).toBeGreaterThan(0)
})
it("auth has a keyless api method and a loader", async () => {
  const h = await buildHooks(input(), {}, deps())
  expect(h.auth.methods[0]).toMatchObject({ type: "api", keyless: true })
  expect(typeof h.auth.loader).toBe("function")
})
it("every option key is lowercase and labelled", async () => {
  const h = await buildHooks(input(), {}, deps())
  for (const o of h.auth.options) { expect(o.key).toMatch(/^[a-z0-9_-]{1,40}$/); expect(o.label).toBeTruthy() }
})
it("provider.models returns a map of full Model objects", async () => {
  const h = await buildHooks(input(), {}, deps())
  const m = await h.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })
  expect(Array.isArray(m)).toBe(false)
  const first = Object.values(m)[0]
  expect(first).toMatchObject({ api: { npm: "@ai-sdk/anthropic" }, capabilities: { output: { text: true } } })
  expect(first.family).toBeTruthy()
})
it("serves the cache without probing", async () => {
  let probes = 0
  const d = deps({ probeSessionModels: async () => { probes++; return { ids: ["adaptive"], images: new Set() } } })
  const h1 = await buildHooks(input(), {}, d)
  await h1.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })   // 首次探测并写缓存
  const h2 = await buildHooks(input(), {}, d)
  const m2 = await h2.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })
  expect(probes).toBe(1)                                                                   // 第二次走磁盘缓存
  expect(Object.keys(m2)).toContain("adaptive")
})
it("marks fellBack when the probe fails", async () => {
  const h = await buildHooks(input(), {}, deps({ probeSessionModels: async () => { throw new Error("boom") }, listModelsJson: async () => { throw new Error("boom") } }))
  const m = await h.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })
  expect(m[Symbol.for("magpie.fellBack")]).toBe(true)
})
it("authorize fails when devin is not signed in", async () => {
  const h = await buildHooks(input(), {}, deps({ readAuthStatus: async () => ({ signedIn: false }) }))
  await expect(h.auth.methods[0].authorize()).resolves.toMatchObject({ type: "failed" })
})
it("chat.headers injects the session id", async () => {
  const h = await buildHooks(input(), {}, deps()); const out = { headers: {} as Record<string,string> }
  await h["chat.headers"]({ sessionID: "ses-1" }, out)
  expect(out.headers["x-devin-acp-session"]).toBe("ses-1")
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/contract.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `contract.ts` 并接到 `index.ts`**

`config` 用 `??=`；`auth.methods[0].authorize` 调 `readAuthStatus({force:true})`；
`auth.loader` 返回 `{baseURL, apiKey:"devin-cli", headers:{}, fetch:(u,i) => deps.fetchImpl ? deps.fetchImpl(u,i) : notReady()}`；
`provider.models`：读 `<stateDir>/models.json`（含 `{fetchedAt, ids, images, catalog}`）→ 未过期直接返回 →
否则并发 `probeSessionModels` + `listModelsJson`（1.5s 上限）→ join → 写缓存 → 失败则静态兜底 + `fellBack`。

**缓存的 `images` 必须存成数组**：`JSON.stringify(new Set(["a"]))` 得到 `{}`，缓存命中时 `images.has()`
会直接抛错。写入时 `images: [...images]`，读取时 `new Set(cached.images)`。
`auth.usage` 用 `buildUsage`；`"chat.headers"` 注入 `x-devin-acp-session`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/contract.test.ts && cd ../.. && bun scripts/check.mjs devin-acp`
Expected: **8 passed**，check 通过

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: add magpie contract layer"
```

---

### Task 13: 分发逻辑、错误分类与 fetch 装配

**Files:**
- Create: `packages/devin-acp/src/dispatch.ts`
- Create: `packages/devin-acp/src/errors.ts`
- Create: `packages/devin-acp/test/fetch.test.ts`
- Modify: `packages/devin-acp/index.ts`

**Interfaces:**
- Consumes: `Pool`（T7）、`startTurn`/`activeTurn`/`resolveToolResult`（T8）、`historyHashOf`/`buildPreamble`（T9）、`createStreamEncoder`/`parseRequest`（T10）、`recordUsage`（T11）
- Produces:
  - `decideAction(session: Session, parsed: ParsedRequest, ctx: {toolHash: string}): {kind: "resume"; results: ToolResult[]} | {kind: "new_turn"; blocks: unknown[]} | {kind: "rebuild"; blocks: unknown[]}`
  - `sessionKeyOf(headers: Headers, parsed: ParsedRequest): {key: string; derived: boolean}`
  - `classify(err: unknown): {status: number; type: string; message: string; headers?: Record<string,string>}`
  - `buildFetch(deps: {pool: Pool; options: PluginOptions; readAuthStatus: () => Promise<AuthStatus>}): (url: string, init: RequestInit) => Promise<Response>`
    （`readAuthStatus` 必须在 `pool.acquire` **之前**检查：未登录直接 401，不要先起进程）

- [ ] **Step 1: 写会失败的测试**

```ts
// test/fetch.test.ts
it("returns 401 with a sign-in header when devin is signed out", async () => {
  const r = await fetchWith({ signedIn: false })(url(), req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }))
  expect(r.status).toBe(401); expect(r.headers.get("x-magpie-sign-in")).toBe("expired")
})
it("returns 400 for a model the session does not offer", async () => {
  const r = await fetchWith({ model: "not-there" })(url(), req({ model: "not-there", messages: [{ role: "user", content: "hi" }] }))
  expect(r.status).toBe(400)
})
it("returns 503 when the devin binary is missing", async () => {
  const r = await fetchWith({ binary: "/nonexistent/devin" })(url(), req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }))
  expect(r.status).toBe(503)
})
it("streams the first text delta before the turn ends", async () => {
  const r = await fetchWith({ steps: [{ type: "text", text: "hello" }], hold: 500 })(url(), req({ model: "adaptive", stream: true, messages: [{ role: "user", content: "hi" }] }))
  const reader = r.body!.getReader(); const first = new TextDecoder().decode((await reader.read()).value)
  expect(first).toContain("text_delta")
})
it("returns tool_use and keeps the turn parked", async () => {
  const r = await fetchWith({ steps: [{ type: "toolCall", name: "read_file", input: { path: "a" } }] })(url(), req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }))
  const body = await r.text()
  expect(body).toContain('"type":"tool_use"'); expect(body).toContain('"stop_reason":"tool_use"')
  expect(poolOf().parkedCount()).toBe(1)
})
it("treats an unknown tool_use_id as a fresh turn with replay", async () => {
  const r = await fetchWith({})(url(), req({ model: "adaptive", messages: [
    { role: "user", content: "q" },
    { role: "assistant", content: [{ type: "tool_use", id: "ghost", name: "read_file", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "ghost", content: "DATA" }] },
  ] }))
  expect(r.status).toBe(200); expect(traceOf().prompts[0]).toContain("DATA")
})
it("maps stopReason refusal to a 200 end_turn", async () => {
  const r = await fetchWith({ steps: [{ type: "text", text: "no" }], stopReason: "refusal" })(url(), req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }))
  expect(r.status).toBe(200); expect(await r.text()).toContain('"end_turn"')
})
```

测试文件内部自己写三个 helper（不是被测模块的一部分）：

```ts
type FetchOpts = { signedIn?: boolean; model?: string; binary?: string; steps?: Step[]; hold?: number; stopReason?: AcpStopReason }
// fetchWith(o): 用 fake-devin 起 Pool + buildFetch；o.signedIn=false 时注入 readAuthStatus 返回未登录，
//               o.model 覆盖场景里的可选模型列表（用于 400 用例）
// poolOf(): 取回那个 Pool 实例；traceOf(): 取回 fake-devin 的 trace
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/devin-acp && bunx vitest run test/fetch.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `dispatch.ts`、`errors.ts` 与 `buildFetch`**

`decideAction` 是"续传 / 新回合 / 重建"的**唯一**归属（设计文档 §7.2/§7.4）：
有 `activeTurn` 且最后一个 user 消息带 `tool_result` 且 id 在 `turn.pending` 里 → `resume`；
有 parked turn 但来的是新 user 消息 → `cancel` + 以 isError 结掉 pending → `new_turn`；
`historyHashOf` 不匹配（parked 时跳过）或 `toolHash` 变化或没有会话 → `rebuild`（带 `buildPreamble`）。
`classify` 按设计文档 §10；`buildFetch` 解析 body → `sessionKeyOf` → `pool.acquire` → `decideAction`
→ `startTurn` → `ev.usage` 时 `recordUsage(key, {used, size})` → 返回 `Response`
（stream 用 `ReadableStream`，每个 SSE 事件立即 enqueue）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/devin-acp && bunx vitest run test/fetch.test.ts`
Expected: **7 passed**

- [ ] **Step 5: Commit**

```bash
git commit -am "devin-acp: wire dispatch, error classification and fetch"
```

---

### Task 14: 打包与文档

**Files:**
- Modify: `packages/devin-acp/package.json`
- Create: `packages/devin-acp/README.md`、`packages/devin-acp/README.en.md`
- Create: `packages/devin-acp/LICENSE`、`packages/devin-acp/NOTICE`
- Delete: `packages/devin-acp/index.mjs`、`packages/devin-acp/mcp-bridge.mjs`
- Modify: `registry.json`

**Interfaces:**
- Consumes: 全部
- Produces: 可发布包

- [ ] **Step 1: 删掉旧实现**

```bash
git rm packages/devin-acp/index.mjs packages/devin-acp/mcp-bridge.mjs
```

- [ ] **Step 2: 写中英 README**

必须写明：需要先 `devin auth login`；`--sandbox` 与 bwrap 依赖；不开 thinking 时看不到内部工具；
usage 卡片没有账号级额度；团队 MCP 无法禁用；只支持 in-process；`DEVIN_ACP_CLI_PATH` 与 `DEVIN_ACP_MAX_SESSIONS`。

- [ ] **Step 3: 加 LICENSE 与 NOTICE**

MIT；NOTICE 声明移植自 `opencode-devin-plugin` 并保留其版权行。

- [ ] **Step 4: 校验 `files` 覆盖所有入口**

```bash
cd packages/devin-acp && bun -e 'const p=require("./package.json");const fs=require("fs");for(const f of p.files){if(!fs.existsSync(f))throw new Error("missing "+f)};if(p.exports)throw new Error("drop exports");console.log("files ok")'
```

Expected: `files ok`

- [ ] **Step 5: Commit**

```bash
git add -A packages/devin-acp registry.json
git commit -m "devin-acp: package, docs and license"
```

---

### Task 15: 真机端到端

**Files:**
- Create: `packages/devin-acp/test/e2e.manual.md`

**Interfaces:**
- Consumes: 全部
- Produces: 验收记录

- [ ] **Step 1: 全量测试与契约检查**

Run: `cd packages/devin-acp && bunx vitest run && cd ../.. && bun scripts/check.mjs devin-acp`
Expected: 全部通过

- [ ] **Step 2: 装进本地 magpie**

Run: `magpie plugin add ./packages/devin-acp && magpie plugin login devin-acp`
Expected: 登录成功（哨兵 key），模型列表出现可选模型

- [ ] **Step 3: 逐项手工核对**

多轮流式、桥接工具调用与结果回传、parked 续传（用一个 sleep 60 的工具）、abort、
退出登录后的 401、`pgrep -f "devin acp"` 在会话 evict 后为空。

**重启恢复**：在同一个对话里把会话逼到 evict（等 `IDLE_MS` 或直接 `kill` 掉 `devin acp` 子进程），
再发下一条消息，确认 Devin 仍能接着上文回答（说明 replay preamble 生效），且新进程正常起来。

每项在 `e2e.manual.md` 记结果。

- [ ] **Step 4: Commit**

```bash
git add packages/devin-acp/test/e2e.manual.md
git commit -m "devin-acp: record end-to-end verification"
```
