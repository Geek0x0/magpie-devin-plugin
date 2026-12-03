// Devin as an ACP (Agent Client Protocol) agent, for OpenCode and magpie.
//
// Unlike packages/devin (which calls Windsurf's GetChatMessage API directly),
// this plugin runs the real `devin acp` process and speaks ACP's stdio
// JSON-RPC to it: the actual agentic loop, tool use and model routing all
// happen inside Devin's own CLI, exactly as it does for `devin` and
// `devin -p`. The plugin's job is translation: an incoming Anthropic
// Messages request becomes an ACP `session/prompt`, and the ACP
// `session/update` stream becomes an Anthropic SSE stream.
//
// v0 scope ("fully autonomous, display-only"): Devin runs its own built-in
// tools (shell, file read/write) against a private temp workdir. Tool
// activity is narrated back to the caller as tool_use/tool_result content
// blocks for display, but the caller's own tools are never invoked — no MCP
// bridge yet. See README.md for the planned follow-up (passing the caller's
// tools to Devin as a local MCP server via session/new's mcpServers).

import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { McpBridge } from "./mcp-bridge.mjs"

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROXY_SCRIPT = join(__dirname, "mcp-stdio-proxy.cjs")

const ID = "devin-acp"
const CHAT = "@ai-sdk/openai-compatible"
// ACP's own session modes (from session/new's `modes`); bypass never blocks
// on session/request_permission, which matters since v0 has no way to
// answer a permission prompt meaningfully (nothing upstream can see it).
const SESSION_MODE = "bypass"
// how long a model-list probe session may take before giving up
const MODELS_TIMEOUT = 20_000
// how long a prompt turn may run with no output at all before it's given up
const QUIET = 10 * 60_000

function cliPath() {
  return process.env.DEVIN_ACP_CLI_PATH || "devin"
}

// ---- a tiny stdio JSON-RPC client for one `devin acp` process -----------

class AcpProcess {
  constructor(proc) {
    this.proc = proc
    this.nextId = 1
    this.pending = new Map() // id -> {resolve, reject}
    this.listeners = new Set() // (notificationObj) => void, for session/update etc.
    this.buf = ""
    this.closed = false
    this.closeError = null
    proc.stdout.setEncoding("utf8")
    proc.stdout.on("data", (chunk) => this._onChunk(chunk))
    proc.on("close", (code, signal) => this._onClose(code, signal))
    proc.on("error", (e) => this._onClose(null, null, e))
  }

  _onChunk(chunk) {
    this.buf += chunk
    let nl
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(nl + 1)
      if (!line.trim()) continue
      let obj
      try {
        obj = JSON.parse(line)
      } catch {
        continue // a stray non-JSON line on stdout; ignore rather than crash the session
      }
      this._onMessage(obj)
    }
  }

  _onMessage(obj) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, "id") && (obj.result !== undefined || obj.error !== undefined)) {
      const p = this.pending.get(obj.id)
      if (p) {
        this.pending.delete(obj.id)
        if (obj.error) p.reject(new Error(obj.error.message || JSON.stringify(obj.error)))
        else p.resolve(obj.result)
      }
      return
    }
    if (obj && obj.method === "session/request_permission") {
      // v0: always allow. The session is created in `bypass` mode so this
      // should not fire in practice; this is a safety net, not the primary path.
      const options = obj.params?.options ?? []
      const allow = options.find((o) => /allow/i.test(o.optionId ?? o.id ?? "") || /allow/i.test(o.kind ?? "")) ?? options[0]
      this._send({ jsonrpc: "2.0", id: obj.id, result: { outcome: allow ? { outcome: "selected", optionId: allow.optionId ?? allow.id } : { outcome: "cancelled" } } })
      return
    }
    if (obj && obj.method === "fs/read_text_file") {
      this._send({ jsonrpc: "2.0", id: obj.id, error: { code: -32601, message: "not supported in v0" } })
      return
    }
    if (obj && obj.method === "fs/write_text_file") {
      this._send({ jsonrpc: "2.0", id: obj.id, error: { code: -32601, message: "not supported in v0" } })
      return
    }
    // session/update and Devin-private _cognition.ai/* notifications
    for (const fn of this.listeners) {
      try {
        fn(obj)
      } catch {}
    }
  }

  _onClose(code, signal, err) {
    if (this.closed) return
    this.closed = true
    this.closeError = err || new Error(`devin acp exited (code=${code} signal=${signal})`)
    for (const [, p] of this.pending) p.reject(this.closeError)
    this.pending.clear()
  }

  _send(obj) {
    if (this.closed) return
    this.proc.stdin.write(JSON.stringify(obj) + "\n")
  }

  // request sends a JSON-RPC request and resolves with its result.
  request(method, params, timeoutMs = QUIET) {
    if (this.closed) return Promise.reject(this.closeError ?? new Error("devin acp is closed"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`devin acp: ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this._send({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method, params) {
    this._send({ jsonrpc: "2.0", method, params })
  }

  onNotification(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  kill() {
    if (this.closed) return
    try {
      this.proc.stdin.end()
    } catch {}
    try {
      this.proc.kill()
    } catch {}
  }
}

// spawnAcp starts `devin acp` and returns a ready-to-use AcpProcess, having
// already completed the `initialize` handshake.
async function spawnAcp({ processModel = "daemon", model, agentType } = {}) {
  const args = ["acp"]
  if (processModel) args.push("--process-model", processModel)
  if (model) args.push("--model", model)
  if (agentType) args.push("--agent-type", agentType)
  const proc = spawn(cliPath(), args, { stdio: ["pipe", "pipe", "pipe"] })
  const acp = new AcpProcess(proc)
  // surface stderr only on failure; devin's own logging is routine, not an error signal by itself
  let stderr = ""
  proc.stderr.setEncoding("utf8")
  proc.stderr.on("data", (d) => {
    stderr += d
    if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024)
  })
  acp._stderr = () => stderr
  try {
    const initResult = await acp.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "opencode-devin-acp", version: "0.1.0" },
      },
      30_000,
    )
    acp.initResult = initResult
  } catch (e) {
    acp.kill()
    throw new Error(`devin acp failed to initialize: ${e.message}${stderr ? `\n${stderr.slice(-2000)}` : ""}`)
  }
  return acp
}

// ---- auth: devin acp reads devin auth login's own stored credentials ----
// ----       directly, so there is nothing for this plugin to carry.   ----

function runCLI(...args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cliPath(), args, { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    p.stdout.on("data", (b) => (out += b))
    p.stderr.on("data", (b) => (out += b))
    const timer = setTimeout(() => p.kill(), 15_000)
    p.on("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    p.on("close", (code) => {
      clearTimeout(timer)
      resolve({ out, code })
    })
  })
}

async function cliSignedIn() {
  try {
    const { out } = await runCLI("auth", "status")
    return out.includes("Logged in")
  } catch {
    return false
  }
}

// ---- models: read the live list from a throwaway ACP session ------------

let modelsCache = { at: 0, models: null, error: null }
const MODELS_FRESH = 5 * 60_000

async function listModels(wait = true) {
  if (modelsCache.models && Date.now() - modelsCache.at < MODELS_FRESH) return modelsCache.models
  if (!wait && modelsCache.models) return modelsCache.models
  const dir = await mkdtemp(join(tmpdir(), "devin-acp-models-"))
  let acp
  try {
    acp = await spawnAcp({ processModel: "in-process" })
    const res = await acp.request("session/new", { cwd: dir, mcpServers: [] }, MODELS_TIMEOUT)
    const modelOpt = (res.configOptions ?? []).find((c) => c.id === "model")
    const options = modelOpt?.options ?? []
    const models = options
      .filter((o) => o.value && o.value !== "adaptive" && o.value !== "fusion" && !String(o.value).startsWith("fusion-"))
      .map((o) => ({ id: o.value, name: o.name || o.value, image: o._meta?.["cognition.ai/supportsImages"] !== false }))
    if (models.length) {
      modelsCache = { at: Date.now(), models, error: null }
    } else if (!modelsCache.models) {
      modelsCache = { at: 0, models: [{ id: "adaptive", name: "Adaptive", image: true }], error: "devin acp returned no model options" }
    }
  } catch (e) {
    if (!modelsCache.models) modelsCache = { at: 0, models: [{ id: "adaptive", name: "Adaptive", image: true }], error: e.message }
  } finally {
    acp?.kill()
    rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  return modelsCache.models
}

function runtimeModel(m) {
  return {
    id: m.id,
    providerID: ID,
    name: m.name,
    api: { id: m.id },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    capabilities: {
      temperature: false,
      reasoning: true,
      attachment: m.image,
      toolcall: true,
      input: { text: true, image: m.image, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: {},
  }
}

function configModel(m) {
  return {
    id: m.id,
    name: m.name,
    tool_call: true,
    reasoning: true,
    attachment: m.image,
    temperature: false,
    modalities: { input: m.image ? ["text", "image"] : ["text"], output: ["text"] },
    limit: { context: 0, output: 0 },
  }
}

// ---- session pool: one devin ACP session per calling conversation -------

// sessions keys a live {acp, sessionId, cwd, busy} by the conversation id
// the caller supplies (falls back to a fresh id per request, so each
// request still works even when the caller gives no stable id — it just
// loses session reuse across turns).
const sessions = new Map()

function conversationKey(req) {
  return req?.headers?.get?.("x-magpie-session") || req?.metadata?.sessionId || null
}

async function sessionFor(key, model, tools) {
  let s = key && sessions.get(key)
  if (s && !s.acp.closed) {
    s.bridge?.setTools(tools)
    return s
  }
  const cwd = await mkdtemp(join(tmpdir(), "devin-acp-session-"))
  const acp = await spawnAcp({ processModel: "daemon", model })

  // the MCP bridge: a loopback-only server this plugin hosts, exposing the
  // caller's own declared tools to Devin. Devin talks to it over ordinary
  // stdio (via mcp-stdio-proxy.cjs, which just forwards to the bridge's
  // TCP port) so from Devin's side it's an unremarkable local MCP server.
  const bridge = new McpBridge()
  const port = await bridge.start()
  bridge.setTools(tools)
  const mcpServers = tools?.length ? [{ name: "devin-acp-bridge", command: process.execPath, args: [PROXY_SCRIPT, String(port)], env: [] }] : []

  const res = await acp.request("session/new", { cwd, mcpServers }, 30_000)
  // pin bypass mode so no tool call ever blocks on a permission prompt we
  // have no good way to surface to the caller in v0
  try {
    if ((res.modes?.availableModes ?? []).some((m) => m.id === SESSION_MODE)) {
      await acp.request("session/set_mode", { sessionId: res.sessionId, modeId: SESSION_MODE }, 10_000)
    }
  } catch {
    // not fatal: fall back to whatever mode session/new picked
  }
  s = { acp, sessionId: res.sessionId, cwd, bridge, createdAt: Date.now(), pendingBridgeCalls: new Map() }
  if (key) sessions.set(key, s)
  return s
}

function forget(key, s) {
  if (key) sessions.delete(key)
  s.acp.kill()
  rm(s.cwd, { recursive: true, force: true }).catch(() => {})
}

// ---- Anthropic Messages <-> ACP translation ------------------------------

// toAcpPrompt turns the Anthropic request's last user turn into ACP prompt
// content blocks. v0 sends only the newest user message's content (ACP
// sessions keep their own history once created), concatenating prior turns
// as plain text the first time a session is created for a conversation that
// already has history (e.g. a caller that doesn't give a stable session id).
function toAcpPrompt(messages) {
  const blocks = []
  const last = messages[messages.length - 1]
  const content = Array.isArray(last?.content) ? last.content : [{ type: "text", text: String(last?.content ?? "") }]
  for (const part of content) {
    if (part.type === "text" && part.text) blocks.push({ type: "text", text: part.text })
    else if (part.type === "image" && part.source?.data) {
      blocks.push({ type: "image", mimeType: part.source.media_type || "image/png", data: part.source.data })
    }
  }
  if (!blocks.length) blocks.push({ type: "text", text: "" })
  return blocks
}

function historyPreamble(messages) {
  // only used the first time a fresh session is created with more than one
  // message already in the request (no prior session to carry it)
  const prior = messages.slice(0, -1)
  if (!prior.length) return ""
  const lines = prior.map((m) => {
    const text = Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n") : String(m.content ?? "")
    return `[${m.role}]\n${text}`
  })
  return `Here is the prior conversation history for context:\n\n${lines.join("\n\n")}\n\n---\nNow respond to the latest message:\n\n`
}

const stopReasonMap = { end_turn: "end_turn", max_tokens: "max_tokens", cancelled: "end_turn", refusal: "end_turn" }

// streamTurn runs one session/prompt call, translating ACP session/update
// notifications into an Anthropic-shaped stream of SSE-style events pushed
// to `emit`. Resolves with the final {stopReason, usage}.
async function streamTurn(acp, sessionId, promptBlocks, emit, bridge) {
  const toolOpen = new Map() // toolCallId -> index assigned for content_block ordering
  const toolOutput = new Map() // toolCallId -> latest non-empty output text seen across tool_call_update events
  let lastUsage = null // the most recent usage_update seen, carried through if the turn stops early for a bridge call
  let blockIndex = 0
  // when the bridge gets a tools/call from Devin, the real client must run
  // it — stash the pending bridge call here and let the caller (fetch())
  // decide to end the Anthropic turn early with stop_reason "tool_use"
  // rather than waiting for session/prompt to resolve (which it won't,
  // until the bridge call is resolved from a later HTTP request)
  let pendingBridgeCall = null
  const onBridgeCall = bridge
    ? (call) => {
        pendingBridgeCall = call
      }
    : null
  if (bridge) bridge.onToolCall = onBridgeCall
  let textBlockOpen = false
  const openTextBlock = () => {
    if (textBlockOpen) return
    textBlockOpen = true
    emit({ type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } })
  }
  const closeTextBlock = () => {
    if (!textBlockOpen) return
    textBlockOpen = false
    emit({ type: "content_block_stop", index: blockIndex })
    blockIndex++
  }

  const off = acp.onNotification((obj) => {
    if (obj.method !== "session/update" || obj.params?.sessionId !== sessionId) return
    const u = obj.params.update
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        openTextBlock()
        const text = u.content?.text ?? ""
        if (text) emit({ type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text } })
        break
      }
      case "tool_call": {
        closeTextBlock()
        const idx = blockIndex++
        toolOpen.set(u.toolCallId, idx)
        emit({
          type: "content_block_start",
          index: idx,
          content_block: { type: "tool_use", id: u.toolCallId, name: u._meta?.["cognition.ai/inferenceToolName"] || u.kind || "tool", input: u.rawInput ?? {} },
        })
        emit({ type: "content_block_stop", index: idx })
        break
      }
      case "tool_call_update": {
        // output arrives on intermediate in_progress updates; the terminal
        // completed/failed update usually carries no content of its own, so
        // accumulate as updates come in and read back the latest on completion
        const chunk = (u.content ?? [])
          .map((c) => (c.content?.content?.type === "text" ? c.content.content.text : c.content?.type === "text" ? c.content.text : ""))
          .filter(Boolean)
          .join("\n")
        if (chunk) toolOutput.set(u.toolCallId, chunk)
        if (u.status !== "completed" && u.status !== "failed") break
        const idx = toolOpen.get(u.toolCallId)
        if (idx === undefined) break
        const text = toolOutput.get(u.toolCallId) ?? ""
        const resultIdx = blockIndex++
        emit({
          type: "content_block_start",
          index: resultIdx,
          content_block: { type: "tool_result", tool_use_id: u.toolCallId, content: text, is_error: u.status === "failed" },
        })
        emit({ type: "content_block_stop", index: resultIdx })
        break
      }
      case "usage_update": {
        lastUsage = { inputTokens: u._meta?.["cognition.ai/inputTokens"] ?? 0, outputTokens: u._meta?.["cognition.ai/outputTokens"] ?? 0, cachedReadTokens: u._meta?.["cognition.ai/cachedReadTokens"] ?? 0, cachedWriteTokens: u._meta?.["cognition.ai/cachedWriteTokens"] ?? 0 }
        emit({ type: "usage", usage: { input_tokens: lastUsage.inputTokens, output_tokens: lastUsage.outputTokens, cache_read_input_tokens: lastUsage.cachedReadTokens, cache_creation_input_tokens: lastUsage.cachedWriteTokens } })
        break
      }
      default:
        break // session_info_update and other bookkeeping: nothing to translate in v0
    }
  })

  const promptPromise = acp.request("session/prompt", { sessionId, prompt: promptBlocks }, QUIET)
  try {
    if (!bridge) {
      const result = await promptPromise
      closeTextBlock()
      return result
    }
    // race the prompt's own completion against a bridge call arriving —
    // a poll loop is simplest here since the bridge sets pendingBridgeCall
    // synchronously from its own socket handler, not via a promise this
    // function can await directly alongside promptPromise
    let settled = false
    promptPromise.then(() => (settled = true), () => (settled = true))
    while (!settled && !pendingBridgeCall) {
      await new Promise((r) => setTimeout(r, 25))
    }
    if (pendingBridgeCall) {
      closeTextBlock()
      return { stopReason: "tool_use", usage: lastUsage, pendingBridgeCall, promptPromise }
    }
    const result = await promptPromise
    closeTextBlock()
    return result
  } finally {
    if (bridge) bridge.onToolCall = null
    off()
  }
}

// toolUseEvent builds the tool_use content_block_start/stop pair for a
// pending bridge call, so the caller sees it the same way a Devin-native
// tool_call would have looked.
function toolUseEvent(call) {
  return { type: "content_block_start", content_block: { type: "tool_use", id: call.toolCallId, name: call.name, input: call.input } }
}

// continueTurn resumes watching an already-in-flight session/prompt after a
// bridge call's result has just been fed back in. It reuses the same
// notification translation as streamTurn but never sends a new prompt.
async function continueTurn(s, promptPromise, emit) {
  const toolOpen = new Map()
  const toolOutput = new Map()
  let blockIndex = 0
  let textBlockOpen = false
  const openTextBlock = () => {
    if (textBlockOpen) return
    textBlockOpen = true
    emit({ type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } })
  }
  const closeTextBlock = () => {
    if (!textBlockOpen) return
    textBlockOpen = false
    emit({ type: "content_block_stop", index: blockIndex })
    blockIndex++
  }
  let pendingBridgeCall = null
  if (s.bridge) s.bridge.onToolCall = (call) => (pendingBridgeCall = call)

  const off = s.acp.onNotification((obj) => {
    if (obj.method !== "session/update" || obj.params?.sessionId !== s.sessionId) return
    const u = obj.params.update
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        openTextBlock()
        const text = u.content?.text ?? ""
        if (text) emit({ type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text } })
        break
      }
      case "tool_call": {
        closeTextBlock()
        const idx = blockIndex++
        toolOpen.set(u.toolCallId, idx)
        emit({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: u.toolCallId, name: u._meta?.["cognition.ai/inferenceToolName"] || u.kind || "tool", input: u.rawInput ?? {} } })
        emit({ type: "content_block_stop", index: idx })
        break
      }
      case "tool_call_update": {
        const chunk = (u.content ?? [])
          .map((c) => (c.content?.content?.type === "text" ? c.content.content.text : c.content?.type === "text" ? c.content.text : ""))
          .filter(Boolean)
          .join("\n")
        if (chunk) toolOutput.set(u.toolCallId, chunk)
        if (u.status !== "completed" && u.status !== "failed") break
        const idx = toolOpen.get(u.toolCallId)
        if (idx === undefined) break
        const text = toolOutput.get(u.toolCallId) ?? ""
        const resultIdx = blockIndex++
        emit({ type: "content_block_start", index: resultIdx, content_block: { type: "tool_result", tool_use_id: u.toolCallId, content: text, is_error: u.status === "failed" } })
        emit({ type: "content_block_stop", index: resultIdx })
        break
      }
      case "usage_update": {
        emit({ type: "usage", usage: { input_tokens: u._meta?.["cognition.ai/inputTokens"] ?? 0, output_tokens: u._meta?.["cognition.ai/outputTokens"] ?? 0, cache_read_input_tokens: u._meta?.["cognition.ai/cachedReadTokens"] ?? 0, cache_creation_input_tokens: u._meta?.["cognition.ai/cachedWriteTokens"] ?? 0 } })
        break
      }
      default:
        break
    }
  })

  try {
    let settled = false
    promptPromise.then(() => (settled = true), () => (settled = true))
    while (!settled && !pendingBridgeCall) {
      await new Promise((r) => setTimeout(r, 25))
    }
    if (pendingBridgeCall) {
      closeTextBlock()
      return { stopReason: "tool_use", usage: null, pendingBridgeCall, promptPromise }
    }
    const result = await promptPromise
    closeTextBlock()
    return result
  } finally {
    if (s.bridge) s.bridge.onToolCall = null
    off()
  }
}

// ---- the plugin -----------------------------------------------------------

export default {
  id: ID,
  async setup() {},
  async server() {
    return DevinAcpPlugin()
  },
}

export async function DevinAcpPlugin() {
  return {
    async loader() {
      const signedIn = await cliSignedIn()
      if (!signedIn) return { type: "failed", error: "Devin isn't signed in: run `devin auth login`" }
      return { type: "success", provider: ID, key: "", metadata: {} }
    },
    async models() {
      const list = await listModels()
      return Object.fromEntries(list.map((m) => [m.id, configModel(m)]))
    },
    async runtimeModels() {
      const list = await listModels()
      return list.map(runtimeModel)
    },
    async fetch(req, { model, messages, tools, stream: wantStream } = {}) {
      const key = conversationKey(req) || randomUUID()
      const isNewConversationKey = !conversationKey(req)
      let s
      try {
        s = await sessionFor(isNewConversationKey ? null : key, model, tools)
      } catch (e) {
        return failureResponse(502, `devin acp: couldn't start a session: ${e.message}`)
      }

      // a continuation request: the previous turn ended with stop_reason
      // "tool_use" because Devin called a tool through our MCP bridge, and
      // this request is the caller sending that tool's real result back —
      // resolve the pending bridge call instead of starting a new prompt
      const last = messages[messages.length - 1]
      const toolResults = Array.isArray(last?.content) ? last.content.filter((p) => p.type === "tool_result") : []
      if (toolResults.length && s.pendingBridgeCall) {
        const call = s.pendingBridgeCall
        s.pendingBridgeCall = null
        const match = toolResults.find((r) => r.tool_use_id === call.toolCallId) ?? toolResults[0]
        const text = Array.isArray(match.content) ? match.content.filter((p) => p.type === "text").map((p) => p.text).join("\n") : String(match.content ?? "")
        s.bridge.resolve(call.bridgeCallId, text, !!match.is_error)

        const events = []
        let finalResult
        try {
          finalResult = await continueTurn(s, call.promptPromise, (e) => events.push(e))
        } catch (e) {
          forget(isNewConversationKey ? null : key, s)
          return failureResponse(502, `devin acp: ${e.message}`)
        }
        if (finalResult?.stopReason === "tool_use" && finalResult.pendingBridgeCall) {
          // the matching tool_use block is already in `events` — Devin's own
          // tool_call notification put it there via the normal handler. Keep
          // the live session/prompt promise attached to the call so the next
          // continuation can keep listening on the same in-flight turn.
          s.pendingBridgeCall = { ...finalResult.pendingBridgeCall, promptPromise: finalResult.promptPromise }
          return buildAnthropicResponse(events, "tool_use", finalResult.usage ?? {}, wantStream)
        }
        const stopReason = stopReasonMap[finalResult?.stopReason] ?? "end_turn"
        const usage = finalResult?.usage ?? {}
        return buildAnthropicResponse(events, stopReason, usage, wantStream)
      }

      let promptBlocks = toAcpPrompt(messages)
      if (!sessions.has(key) || isNewConversationKey) {
        // first turn in a fresh session: fold prior history in as plain text,
        // since there is no prior ACP session to have already seen it
        const preamble = historyPreamble(messages)
        if (preamble) promptBlocks = [{ type: "text", text: preamble }, ...promptBlocks]
      }

      const events = []
      let finalResult
      try {
        finalResult = await streamTurn(s.acp, s.sessionId, promptBlocks, (e) => events.push(e), s.bridge)
      } catch (e) {
        forget(isNewConversationKey ? null : key, s)
        return failureResponse(502, `devin acp: ${e.message}`)
      }

      if (finalResult?.stopReason === "tool_use" && finalResult.pendingBridgeCall) {
        // the matching tool_use block is already in `events` — Devin's own
        // tool_call notification put it there via the normal handler. Keep
        // the live session/prompt promise attached to the call so a later
        // continuation can keep listening on the same in-flight turn.
        s.pendingBridgeCall = { ...finalResult.pendingBridgeCall, promptPromise: finalResult.promptPromise }
        return buildAnthropicResponse(events, "tool_use", finalResult.usage ?? {}, wantStream)
      }

      const stopReason = stopReasonMap[finalResult?.stopReason] ?? "end_turn"
      const usage = finalResult?.usage ?? {}
      return buildAnthropicResponse(events, stopReason, usage, wantStream)
    },
  }
}

function failureResponse(status, message) {
  return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message } }), { status, headers: { "Content-Type": "application/json" } })
}

// buildAnthropicResponse assembles the collected content_block events into
// either a single Messages response body or an SSE stream, mirroring what
// the Anthropic Messages API itself would send.
function buildAnthropicResponse(events, stopReason, usage, wantStream) {
  const content = []
  let current = null
  for (const e of events) {
    if (e.type === "content_block_start") {
      current = { ...e.content_block }
      content.push(current)
    } else if (e.type === "content_block_delta" && current) {
      if (e.delta.type === "text_delta") current.text = (current.text ?? "") + e.delta.text
    } else if (e.type === "content_block_stop") {
      current = null
    }
  }
  const message = {
    id: `msg_${randomUUID()}`,
    type: "message",
    role: "assistant",
    model: "devin-acp",
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: usage.inputTokens ?? 0, output_tokens: usage.outputTokens ?? 0, cache_read_input_tokens: usage.cachedReadTokens ?? 0, cache_creation_input_tokens: usage.cachedWriteTokens ?? 0 },
  }

  if (!wantStream) {
    return new Response(JSON.stringify(message), { status: 200, headers: { "Content-Type": "application/json" } })
  }

  const encoder = new TextEncoder()
  const sseEvent = (event, data) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(sseEvent("message_start", { type: "message_start", message: { ...message, content: [] } }))
      let idx = 0
      for (const block of content) {
        controller.enqueue(sseEvent("content_block_start", { type: "content_block_start", index: idx, content_block: block.type === "text" ? { type: "text", text: "" } : block }))
        if (block.type === "text" && block.text) {
          controller.enqueue(sseEvent("content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "text_delta", text: block.text } }))
        }
        controller.enqueue(sseEvent("content_block_stop", { type: "content_block_stop", index: idx }))
        idx++
      }
      controller.enqueue(sseEvent("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: message.usage }))
      controller.enqueue(sseEvent("message_stop", { type: "message_stop" }))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })
}

export const _internal = { spawnAcp, AcpProcess, listModels, sessionFor, toAcpPrompt, historyPreamble, streamTurn, buildAnthropicResponse, cliSignedIn }
