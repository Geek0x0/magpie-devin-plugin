// A minimal stdio MCP server, one per devin-acp session, that exposes the
// calling client's own Anthropic `tools` to Devin. Devin's `tools/call`
// requests land here and are NOT resolved locally: they are hung as a
// pending bridge call that `fetch()` resolves from a *later* HTTP request
// carrying the client's real tool_result (see index.mjs's continuation
// path). This mirrors Anthropic's own multi-turn tool_use contract instead
// of executing anything itself — the whole point is that the caller's own
// client is the one that actually runs the tool.

import { spawn } from "node:child_process"

// anthropicToolsToMcp turns Anthropic Messages `tools` entries into MCP's
// tools/list shape (name, description, inputSchema).
export function anthropicToolsToMcp(tools) {
  return (tools ?? []).map((t) => ({
    name: t.name,
    description: t.description ?? "",
    inputSchema: t.input_schema ?? t.inputSchema ?? { type: "object", properties: {} },
  }))
}

// McpBridge runs its own JSON-RPC-over-stdio server as a child process pair:
// rather than spawning a *separate* OS process, it runs in-process and hands
// Devin a small wrapper script (via `command`/`args`) that proxies stdio to
// an IPC channel back to this process. This keeps the bridge's state (the
// pending call registry) directly in the plugin's own memory, with no extra
// serialization boundary.
//
// Simpler alternative used here: the bridge listens on a Unix domain socket
// (or a named pipe on Windows) and the spawned helper process is just `nc`
// equivalent — but to avoid depending on any external binary, the bridge
// instead runs as a tiny Node script launched as the MCP server's `command`,
// communicating with the parent plugin process over a local TCP port on
// 127.0.0.1. This matches ACP's `mcpServers` contract (stdio command/args)
// while keeping the actual pending-call state in the main process.
export class McpBridge {
  constructor() {
    this.pending = new Map() // bridgeCallId -> {resolve, reject, name, input}
    this.onToolCall = null // (call) => void, set by streamTurn to react to a new pending call
    this.nextCallId = 1
    this.tools = []
    this.server = null
    this.port = 0
  }

  setTools(tools) {
    this.tools = anthropicToolsToMcp(tools)
  }

  // start listens on loopback only, for the helper process to connect to.
  async start() {
    const net = await import("node:net")
    this.server = net.createServer((socket) => this._handleConnection(socket))
    await new Promise((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(0, "127.0.0.1", resolve)
    })
    this.port = this.server.address().port
    return this.port
  }

  stop() {
    try {
      this.server?.close()
    } catch {}
    for (const [, p] of this.pending) p.reject(new Error("MCP bridge stopped"))
    this.pending.clear()
  }

  _handleConnection(socket) {
    this.socket = socket
    let buf = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        let obj
        try {
          obj = JSON.parse(line)
        } catch {
          continue
        }
        this._handleMessage(socket, obj)
      }
    })
    socket.on("error", () => {})
  }

  _send(socket, obj) {
    try {
      socket.write(JSON.stringify(obj) + "\n")
    } catch {}
  }

  _handleMessage(socket, obj) {
    if (obj.method === "initialize") {
      this._send(socket, { jsonrpc: "2.0", id: obj.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "devin-acp-bridge", version: "0.1.0" } } })
      return
    }
    if (obj.method === "notifications/initialized") return // no response expected for a notification
    if (obj.method === "tools/list") {
      this._send(socket, { jsonrpc: "2.0", id: obj.id, result: { tools: this.tools } })
      return
    }
    if (obj.method === "tools/call") {
      const bridgeCallId = String(this.nextCallId++)
      const name = obj.params?.name
      const input = obj.params?.arguments ?? {}
      const call = { bridgeCallId, name, input, rpcId: obj.id, socket }
      const promise = new Promise((resolve, reject) => {
        this.pending.set(bridgeCallId, { resolve, reject, call })
      })
      // resolving this promise (from fetch()'s continuation path, once the
      // real client sends the tool_result back) sends the MCP response
      promise.then(
        (result) => this._send(socket, { jsonrpc: "2.0", id: obj.id, result: { content: [{ type: "text", text: result.text }], isError: !!result.isError } }),
        (err) => this._send(socket, { jsonrpc: "2.0", id: obj.id, error: { code: -32000, message: err?.message ?? String(err) } }),
      )
      this.onToolCall?.(call)
      return
    }
    // anything else (ping, resources/*, prompts/*): respond with "not supported" rather than hanging the connection
    if (obj.id !== undefined) this._send(socket, { jsonrpc: "2.0", id: obj.id, error: { code: -32601, message: "method not supported by devin-acp's bridge" } })
  }

  // resolve feeds a tool_result back in, keyed by the toolCallId Devin saw
  // (which the plugin's own tool_call bookkeeping must map to a bridgeCallId
  // — see index.mjs's pendingByToolCallId).
  resolve(bridgeCallId, text, isError = false) {
    const p = this.pending.get(bridgeCallId)
    if (!p) return false
    this.pending.delete(bridgeCallId)
    p.resolve({ text, isError })
    return true
  }

  reject(bridgeCallId, message) {
    const p = this.pending.get(bridgeCallId)
    if (!p) return false
    this.pending.delete(bridgeCallId)
    p.reject(new Error(message))
    return true
  }
}

// helperScript is the tiny stdio<->TCP proxy devin acp spawns as the MCP
// server's `command`. It has no state of its own: every JSON-RPC line it
// reads from stdin goes to the bridge's TCP port, and every line the bridge
// sends back goes to stdout — Devin only ever sees an ordinary stdio MCP
// server, never a TCP connection.
export function helperScriptSource(port) {
  return `
const net = require('node:net');
const sock = net.connect(${port}, '127.0.0.1');
let buf = '';
process.stdin.on('data', (d) => sock.write(d));
sock.on('data', (d) => process.stdout.write(d));
sock.on('close', () => process.exit(0));
sock.on('error', () => process.exit(1));
`
}
