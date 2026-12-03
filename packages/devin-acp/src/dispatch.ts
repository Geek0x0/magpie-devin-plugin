import { createHash } from "node:crypto"
import { AcpRpcError } from "./acp/rpc.ts"
import { createStreamEncoder, errorResponse, parseRequest, toAcpBlocks, toolResultsOf } from "./anthropic.ts"
import { anthropicToolsToBridgeTools, toolHashOf } from "./bridge.ts"
import type { AuthStatus } from "./cli.ts"
import type { PluginOptions } from "./contract.ts"
import { classify } from "./errors.ts"
import { resolveImages, type ResolvedImage } from "./images.ts"
import type { Pool, Session } from "./pool.ts"
import { buildPreamble, historyHashOf, splitBlocks } from "./replay.ts"
import { activeTurn, queueFor, startTurn, type Turn, type TurnEvents } from "./turn.ts"
import { isToolResultOnly, type ContentBlock, type Message, type ParsedRequest } from "./types.ts"
import { forgetUsage, recordUsage } from "./usage.ts"

type ToolResult = { id: string; text: string; isError: boolean }

export type Action =
  | { kind: "resume"; results: ToolResult[] }
  | { kind: "new_turn"; blocks: unknown[] }
  | { kind: "rebuild"; blocks: unknown[] }
  | { kind: "duplicate" }

/** Text of the answer to a tool result the parked turn has already consumed. */
export const DUPLICATE_TOOL_RESULT = "(duplicate tool result ignored)"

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

function lastUserIndex(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && !isToolResultOnly(messages[i])) return i
  }
  return -1
}

/**
 * Tool results of the trailing run of consecutive tool-result-only user
 * messages, earliest message first. A client may post the results of one
 * parked batch split across several such messages.
 */
function trailingToolResults(messages: Message[]): ToolResult[] {
  let start = messages.length
  while (start > 0 && messages[start - 1].role === "user" && isToolResultOnly(messages[start - 1])) start--
  return toolResultsOf(messages.slice(start))
}

export function sessionKeyOf(headers: Headers, parsed: ParsedRequest): { key: string; derived: boolean } {
  const explicit =
    headers.get("x-devin-acp-session") ||
    headers.get("x-magpie-session") ||
    parsed.metadata?.session_id
  if (typeof explicit === "string" && explicit) return { key: explicit, derived: false }
  const first = parsed.messages.find((m) => m.role === "user")
  const hash = createHash("sha256")
    .update(JSON.stringify({ system: systemOf(parsed), first: first ? textOf(first.content) : "" }))
    .digest("hex")
  return { key: `derived-${hash.slice(0, 32)}`, derived: true }
}

/** True when the session's recorded history is exactly the prefix of this request. */
function historyMatches(session: Session, parsed: ParsedRequest, idx: number): boolean {
  const { messages } = parsed
  if (session.historyHash === "") return messages.length === 1
  return session.historyHash === historyHashOf(messages.slice(0, idx), systemOf(parsed))
}

function systemBlock(system: string): unknown[] {
  return system ? [{ type: "text", text: `[system]\n${system}` }] : []
}

/** The caller's system prompt leads only the first prompt of a session; later turns already carry it. */
function freshBlocks(parsed: ParsedRequest, message: Message, images?: Map<string, ResolvedImage>): unknown[] {
  return [...systemBlock(systemOf(parsed)), ...toAcpBlocks(message, images)]
}

function rebuildBlocks(parsed: ParsedRequest): unknown[] {
  const system = systemOf(parsed)
  const preamble = buildPreamble(parsed.messages)
  const text = system ? `[system]\n${system}\n${preamble}` : preamble
  return splitBlocks(text).map((t) => ({ type: "text", text: t }))
}

/**
 * How a request continues a parked turn, if it does: a resume with the still
 * pending results, or a duplicate when every result was consumed already.
 * Only a parked turn can be continued; anything else is undefined.
 */
function continuationOf(
  parsed: ParsedRequest,
  turn: Turn | undefined,
): Extract<Action, { kind: "resume" | "duplicate" }> | undefined {
  if (!turn?.parked) return undefined
  const results = trailingToolResults(parsed.messages)
  if (results.length === 0) return undefined
  // Results of earlier rounds that this turn already consumed may still sit
  // in the trailing run; only the ones still pending are new.
  const fresh = results.filter((r) => turn.pending.has(r.id))
  if (fresh.length > 0) return { kind: "resume", results: fresh }
  // No id is pending: a retried or duplicated post. The parked turn belongs
  // to a newer round and must not be disturbed.
  return { kind: "duplicate" }
}

export function decideAction(
  session: Session,
  parsed: ParsedRequest,
  ctx: { toolHash: string; turn?: Turn; images?: Map<string, ResolvedImage> },
): Action {
  const continuation = continuationOf(parsed, ctx.turn)
  if (continuation) return continuation
  const { messages } = parsed
  const last = messages[messages.length - 1]
  const idx = lastUserIndex(messages)
  if (
    idx >= 0 &&
    !isToolResultOnly(last) &&
    session.model === parsed.model &&
    session.toolHash === ctx.toolHash &&
    !session.needsReplay &&
    historyMatches(session, parsed, idx)
  ) {
    const fresh = session.historyHash === ""
    return {
      kind: "new_turn",
      blocks: fresh ? freshBlocks(parsed, messages[idx], ctx.images) : toAcpBlocks(messages[idx], ctx.images),
    }
  }
  return { kind: "rebuild", blocks: rebuildBlocks(parsed) }
}

type Started = { response: Response; settled: Promise<void> }
const RETRY = Symbol("retry")
const CANCEL_WAIT_MS = 5_000

/** True when `p` settles within `ms`. */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const cap = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
  })
  return Promise.race([p.then(() => true, () => true), cap]).finally(() => clearTimeout(timer))
}

export function buildFetch(deps: {
  pool: Pool
  options: PluginOptions
  readAuthStatus: () => Promise<AuthStatus>
  /** How long to wait for a cancelled prompt to return before evicting its session. */
  cancelWaitMs?: number
}): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  const { pool, options } = deps
  const cancelWaitMs = deps.cancelWaitMs ?? CANCEL_WAIT_MS
  const locks = new Map<string, Promise<unknown>>()
  const busyToken = new WeakMap<Session, object>()

  // pool.acquire is not deduplicated, so acquire/evict for one key is serialized here.
  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
    locks.set(key, run)
    void run.then(
      () => locks.get(key) === run && locks.delete(key),
      () => locks.get(key) === run && locks.delete(key),
    )
    return run
  }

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

    const { key, derived } = sessionKeyOf(request.headers, parsed)
    const tools = anthropicToolsToBridgeTools(parsed.tools ?? [])
    const toolHash = toolHashOf(tools)
    const system = systemOf(parsed)
    const stream = parsed.stream === true
    const acquireOpts = { model: parsed.model, tools, onToolCall: () => {} }
    const acquire = () => withLock(key, () => pool.acquire(key, acquireOpts))
    const replace = () =>
      withLock(key, async () => {
        await pool.evict(key)
        forgetUsage(key)
        return pool.acquire(key, acquireOpts)
      })

    function sink(session: Session) {
      let owner: Turn | undefined
      let bodyCancelled = false
      const encoder = createStreamEncoder({
        model: parsed.model,
        stream,
        thinking: options.thinking !== false && parsed.thinking?.type !== "disabled",
        internalTools: options.internalTools !== false,
        onCancel: () => {
          bodyCancelled = true
          owner?.cancel()
        },
      })
      let failure: unknown
      let finish!: () => void
      const segment = new Promise<void>((resolve) => (finish = resolve))
      const ev: TurnEvents = {
        ...encoder.events,
        usage(u) {
          encoder.events.usage(u)
          if (u.size > 0) recordUsage(key, { used: u.used, size: u.size })
          session.lastUsedAt = Date.now()
        },
        end(r) {
          try {
            // A cancelled first turn still left its prompt in Devin's history:
            // record it so a different next request rebuilds instead of
            // appending to that stale history.
            if (r !== "cancelled" || session.historyHash === "") {
              session.historyHash = historyHashOf(parsed.messages, system)
              session.toolHash = toolHash
            }
            encoder.events.end(r)
          } finally {
            finish()
          }
        },
        error(e) {
          try {
            failure = e
            session.needsReplay = true
            encoder.events.error(e)
          } finally {
            finish()
          }
        },
      }
      // The stream body may be cancelled before or after the turn exists.
      const bind = (t: Turn) => {
        owner = t
        if (bodyCancelled) t.cancel()
      }
      const finishResponse = async (): Promise<Started> => {
        if (!stream) await segment
        if (failure instanceof AcpRpcError && failure.transport) void pool.evict(key, session)
        const response =
          !stream && failure !== undefined
            ? (() => {
                const c = classify(failure)
                return errorResponse(c.status, c.type, c.message, c.headers)
              })()
            : encoder.response()
        return { response, settled: segment }
      }
      return { ev, segment, finishResponse, bind }
    }

    // A session is busy while a response segment is streaming; capacity
    // eviction skips it. A parked turn is not busy (its segment ended) and
    // keeps the pool's parked-session policy.
    function markBusy(session: Session, segment: Promise<void>): void {
      const token = {}
      session.busy = true
      busyToken.set(session, token)
      void segment.finally(() => {
        if (busyToken.get(session) === token) session.busy = false
      })
    }

    function watchAbort(turn: Turn, segment: Promise<void>): void {
      const signal = request.signal
      if (!signal) return
      if (signal.aborted) {
        turn.cancel()
        return
      }
      const onAbort = () => turn.cancel()
      signal.addEventListener("abort", onAbort, { once: true })
      void segment.then(() => signal.removeEventListener("abort", onAbort))
    }

    function duplicate(): Started {
      const encoder = createStreamEncoder({ model: parsed.model, stream, thinking: false, internalTools: false })
      encoder.events.text(DUPLICATE_TOOL_RESULT)
      encoder.events.end("end_turn")
      return { response: encoder.response(), settled: Promise.resolve() }
    }

    function resume(session: Session, turn: Turn, results: ToolResult[]): Promise<Started> {
      const s = sink(session)
      s.bind(turn)
      markBusy(session, s.segment)
      watchAbort(turn, s.segment)
      turn.resolveToolResults(results, s.ev)
      return s.finishResponse()
    }

    async function exec(initial: Session): Promise<Started> {
      let session = initial
      let turn = activeTurn(session)
      const continuation = continuationOf(parsed, turn)
      if (continuation?.kind === "resume") return resume(session, turn!, continuation.results)
      if (continuation?.kind === "duplicate") return duplicate()

      // Download URL images before touching any live turn: a bad image is a
      // 400 for this request and must not cost the parked turn its state.
      const idx = lastUserIndex(parsed.messages)
      const images = await resolveImages(idx >= 0 ? parsed.messages[idx] : undefined)

      // A parked, aborted or timed-out turn that is not being resumed: wait
      // until its prompt has really returned so two prompts never run on one
      // ACP session at once. Only a new user message cancels it (failing its
      // pending tool calls); a tool-result-only request for unknown ids does
      // not, and falls through to the rebuild path below.
      if (turn) {
        if (!isToolResultOnly(parsed.messages.at(-1))) turn.cancel()
        const returned = await settlesWithin(turn.finished, cancelWaitMs)
        turn = undefined
        if (!returned) session = await replace()
      }
      if (session.model !== parsed.model) {
        try {
          await session.client.setConfigOption(session.sessionId, "model", parsed.model)
          session.model = parsed.model
        } catch {
          session = await replace()
        }
      }
      const action = decideAction(session, parsed, { toolHash, images })
      let blocks = action.kind === "new_turn" || action.kind === "rebuild" ? action.blocks : []
      if (action.kind === "rebuild" && (session.historyHash !== "" || session.needsReplay)) {
        const mismatch = idx >= 0 && !historyMatches(session, parsed, idx)
        const cleanable = derived && mismatch && !session.needsReplay && !isToolResultOnly(parsed.messages.at(-1))
        session = await replace()
        if (cleanable) blocks = freshBlocks(parsed, parsed.messages[idx], images)
      }
      session.needsReplay = false

      const s = sink(session)
      markBusy(session, s.segment)
      const t = startTurn(session, blocks, s.ev)
      s.bind(t)
      watchAbort(t, s.segment)
      return s.finishResponse()
    }

    const session = await acquire()
    if (continuationOf(parsed, activeTurn(session))) {
      // Tool-result continuations bypass the queue: they must reach the parked turn at once.
      const r = await exec(session)
      return r.response
    }

    let target = session
    for (;;) {
      const outcome = await new Promise<Response | typeof RETRY>((resolve, reject) => {
        void queueFor(target, async () => {
          try {
            if ((await acquire()) !== target) return resolve(RETRY)
            const r = await exec(target)
            resolve(r.response)
            await r.settled
          } catch (err) {
            reject(err)
          }
        })
      })
      if (outcome !== RETRY) return outcome
      target = await acquire()
    }
  }
}
