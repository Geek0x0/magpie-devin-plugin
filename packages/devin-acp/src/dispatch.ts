import { createHash } from "node:crypto"
import { anthropicToolsToBridgeTools, toolHashOf } from "./bridge.ts"
import { createStreamEncoder, errorResponse, parseRequest, toAcpBlocks, toolResultsOf } from "./anthropic.ts"
import type { AuthStatus } from "./cli.ts"
import type { PluginOptions } from "./contract.ts"
import { classify } from "./errors.ts"
import type { Pool, Session } from "./pool.ts"
import { buildPreamble, historyHashOf, splitBlocks } from "./replay.ts"
import { activeTurn, startTurn, type Turn, type TurnEvents } from "./turn.ts"
import type { ContentBlock, Message, ParsedRequest } from "./types.ts"
import { forgetUsage, recordUsage } from "./usage.ts"

type ToolResult = { id: string; text: string; isError: boolean }

export type Action =
  | { kind: "resume"; results: ToolResult[] }
  | { kind: "new_turn"; blocks: unknown[] }
  | { kind: "rebuild"; blocks: unknown[] }

function textOf(content: string | ContentBlock[] | undefined): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((c) => (c?.type === "text" ? c.text : "")).filter(Boolean).join("\n")
}

function systemOf(parsed: ParsedRequest): string {
  const s = parsed.system
  if (typeof s === "string") return s
  if (Array.isArray(s)) return s.map((b) => b.text).join("\n")
  return ""
}

function isToolResultMessage(m: Message): boolean {
  return Array.isArray(m.content) && m.content.some((b) => b?.type === "tool_result")
}

function lastUserIndex(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && !isToolResultMessage(messages[i])) return i
  }
  return -1
}

export function sessionKeyOf(headers: Headers, parsed: ParsedRequest): { key: string; derived: boolean } {
  const explicit =
    headers.get("x-devin-acp-session") || headers.get("x-magpie-session") || (parsed as { metadata?: { session_id?: unknown } }).metadata?.session_id
  if (typeof explicit === "string" && explicit) return { key: explicit, derived: false }
  const first = parsed.messages.find((m) => m.role === "user")
  const hash = createHash("sha256")
    .update(JSON.stringify({ system: systemOf(parsed), first: first ? textOf(first.content) : "" }))
    .digest("hex")
  return { key: `derived-${hash.slice(0, 32)}`, derived: true }
}

export function decideAction(session: Session, parsed: ParsedRequest, ctx: { toolHash: string; turn?: Turn }): Action {
  const { messages } = parsed
  if (ctx.turn) {
    const results = toolResultsOf(messages)
    if (results.length > 0 && results.every((r) => ctx.turn!.pending.has(r.id))) return { kind: "resume", results }
  }
  const system = systemOf(parsed)
  const idx = lastUserIndex(messages)
  const replayable =
    idx >= 0 &&
    !ctx.turn &&
    session.model === parsed.model &&
    session.toolHash === ctx.toolHash &&
    !(session as unknown as { needsReplay?: boolean }).needsReplay
  if (replayable) {
    const fresh = session.historyHash === "" && messages.length === 1
    if (fresh || session.historyHash === historyHashOf(messages.slice(0, idx), system)) {
      return { kind: "new_turn", blocks: toAcpBlocks(messages[idx]) }
    }
  }
  return { kind: "rebuild", blocks: splitBlocks(buildPreamble(messages)).map((text) => ({ type: "text", text })) }
}

export function buildFetch(deps: {
  pool: Pool
  options: PluginOptions
  readAuthStatus: () => Promise<AuthStatus>
}): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  const { pool, options } = deps

  return async (input, init) => {
    try {
      return await handle(new Request(input, init))
    } catch (err) {
      const c = classify(err)
      return errorResponse(c.status, c.type, c.message, c.headers)
    }
  }

  async function handle(request: Request): Promise<Response> {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return errorResponse(400, "invalid_request_error", "request body is not valid JSON")
    }
    const parsed = parseRequest(body)

    const auth = await deps.readAuthStatus()
    if (!auth.signedIn) {
      return errorResponse(401, "authentication_error", "devin is signed out; run `devin auth login`", {
        "X-Magpie-Sign-In": "expired",
      })
    }

    const { key } = sessionKeyOf(request.headers, parsed)
    const tools = anthropicToolsToBridgeTools(parsed.tools ?? [])
    const toolHash = toolHashOf(tools)
    const system = systemOf(parsed)
    const acquireOpts = { model: parsed.model, tools, onToolCall: () => {} }

    let session = await pool.acquire(key, acquireOpts)
    let turn = activeTurn(session)
    let action = decideAction(session, parsed, { toolHash, turn })

    if (action.kind !== "resume") {
      // A parked turn that is not being resumed holds half-finished history.
      turn?.cancel()
      if (action.kind === "rebuild" && session.historyHash !== "") {
        await pool.evict(key)
        forgetUsage(key)
        session = await pool.acquire(key, acquireOpts)
      }
      turn = undefined
    }

    const stream = parsed.stream === true
    const encoder = createStreamEncoder({
      model: parsed.model,
      stream,
      thinking: options.thinking !== false && parsed.thinking?.type !== "disabled",
      internalTools: options.internalTools !== false,
    })

    let failure: unknown
    let finish!: () => void
    const segment = new Promise<void>((resolve) => (finish = resolve))
    const ev: TurnEvents = {
      ...encoder.events,
      usage(u) {
        encoder.events.usage(u)
        recordUsage(key, { used: u.used, size: u.size })
        session.lastUsedAt = Date.now()
      },
      end(r) {
        encoder.events.end(r)
        finish()
      },
      error(e) {
        failure = e
        encoder.events.error(e)
        finish()
      },
    }

    if (action.kind === "resume") {
      const t = turn!
      request.signal?.addEventListener("abort", () => t.cancel(), { once: true })
      for (const r of action.results) t.resolveToolResult(r.id, r.text, r.isError, ev)
    } else {
      session.historyHash = historyHashOf(parsed.messages, system)
      session.toolHash = toolHash
      ;(session as unknown as { needsReplay?: boolean }).needsReplay = false
      startTurn(session, action.blocks, ev, { signal: request.signal })
    }

    if (stream) return encoder.response()
    await segment
    if (failure !== undefined) {
      const c = classify(failure)
      return errorResponse(c.status, c.type, c.message, c.headers)
    }
    return encoder.response()
  }
}
