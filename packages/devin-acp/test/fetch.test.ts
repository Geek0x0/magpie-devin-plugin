import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { buildFetch, DUPLICATE_TOOL_RESULT } from "../src/dispatch.ts"
import { AcpRpcError } from "../src/acp/rpc.ts"
import { CliMissingError, CliTimeoutError } from "../src/cli.ts"
import { classify } from "../src/errors.ts"
import { fetchImage, ImageFetchError } from "../src/images.ts"
import { Pool } from "../src/pool.ts"
import { activeTurn } from "../src/turn.ts"
import { buildUsage, forgetUsage } from "../src/usage.ts"
import type { AcpStopReason } from "../src/types.ts"

type Step = { type: "text"; text: string } | { type: "thought"; text: string } | { type: "toolCall"; name: string; input: unknown }
type FetchOpts = {
  signedIn?: boolean
  model?: string
  binary?: string
  steps?: Step[]
  hold?: number
  cancelHold?: number
  stopReason?: AcpStopReason
  cancelWaitMs?: number
  promptUsage?: Record<string, number>
  maxLive?: number
}

const BINARY = fileURLToPath(new URL("./fixtures/fake-devin", import.meta.url))
const pools: Pool[] = []
let current: Pool | undefined
let tracePath = ""

function fetchWith(o: FetchOpts = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "devin-acp-fetch-"))
  mkdirSync(join(stateDir, "ws"), { recursive: true })
  tracePath = join(stateDir, "trace.json")
  process.env.DEVIN_ACP_TRACE = tracePath
  process.env.DEVIN_ACP_SCENARIO = JSON.stringify({
    models: o.model ? ["adaptive", o.model] : ["adaptive"],
    steps: o.steps ?? [{ type: "text", text: "ok" }],
    hold: o.hold,
    cancelHold: o.cancelHold,
    promptUsage: o.promptUsage,
    stopReason: o.stopReason,
  })
  const pool = new Pool({
    binary: o.binary ?? BINARY,
    stateDir,
    sandbox: true,
    sessionMode: "accept-edits",
    maxLive: o.maxLive ?? 4,
    idleMs: 600_000,
  })
  pools.push(pool)
  current = pool
  return buildFetch({
    pool,
    options: {},
    readAuthStatus: async () => ({ signedIn: o.signedIn !== false }),
    cancelWaitMs: o.cancelWaitMs,
  })
}

const poolOf = () => current!
const activeTurnOf = () => activeTurn([...(poolOf() as any).sessions.values()][0])!
const traceOf = () => JSON.parse(readFileSync(tracePath, "utf8")) as { prompts: any[]; cancels: any[]; overlaps?: number }
const url = () => "http://127.0.0.1:0/devin-acp/v1/messages"
const req = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", "x-devin-acp-session": "s1" },
  body: JSON.stringify(body),
})

afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.shutdown()))
})

describe("fetch", () => {
  it("returns 401 with a sign-in header when devin is signed out", async () => {
    const r = await fetchWith({ signedIn: false })(url(), req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }))
    expect(r.status).toBe(401)
    expect(r.headers.get("x-magpie-sign-in")).toBe("expired")
    expect(poolOf().live).toBe(0)
  })
  it("returns 400 for a model the session does not offer", async () => {
    const r = await fetchWith({ model: "other" })(url(), req({ model: "not-there", messages: [{ role: "user", content: "hi" }] }))
    expect(r.status).toBe(400)
  })
  it("returns 503 when the devin binary is missing", async () => {
    const r = await fetchWith({ binary: "/nonexistent/devin" })(url(), req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }))
    expect(r.status).toBe(503)
  })
  it("streams the first text delta before the turn ends", async () => {
    const r = await fetchWith({ steps: [{ type: "text", text: "hello" }], hold: 500 })(
      url(),
      req({ model: "adaptive", stream: true, messages: [{ role: "user", content: "hi" }] }),
    )
    const reader = r.body!.getReader()
    let seen = ""
    const t0 = Date.now()
    while (!seen.includes("text_delta")) seen += new TextDecoder().decode((await reader.read()).value)
    expect(seen).toContain("text_delta")
    expect(Date.now() - t0).toBeLessThan(450)
    await reader.cancel()
  })
  it("recovers after the client cancels the SSE body mid-turn", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "hello" }], hold: 300 })
    const u1 = { role: "user", content: "one" }
    const r = await f(url(), req({ model: "adaptive", stream: true, messages: [u1] }))
    const reader = r.body!.getReader()
    await reader.read()
    await reader.cancel()
    const r2 = await f(url(), req({ model: "adaptive", messages: [u1, { role: "assistant", content: "hello" }, { role: "user", content: "two" }] }))
    expect(r2.status).toBe(200)
    expect(JSON.stringify(await r2.json())).toContain("hello")
    expect(traceOf().cancels.length).toBeGreaterThan(0)
  }, 4000)
  it("returns tool_use and keeps the turn parked", async () => {
    const r = await fetchWith({ steps: [{ type: "toolCall", name: "read_file", input: { path: "a" } }] })(
      url(),
      req({
        model: "adaptive",
        tools: [{ name: "read_file", description: "", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hi" }],
      }),
    )
    const body = await r.text()
    expect(body).toContain('"type":"tool_use"')
    expect(body).toContain('"stop_reason":"tool_use"')
    expect(poolOf().parkedCount()).toBe(1)
  })
  it("treats an unknown tool_use_id as a fresh turn with replay", async () => {
    const r = await fetchWith({})(
      url(),
      req({
        model: "adaptive",
        messages: [
          { role: "user", content: "q" },
          { role: "assistant", content: [{ type: "tool_use", id: "ghost", name: "read_file", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "ghost", content: "DATA" }] },
        ],
      }),
    )
    expect(r.status).toBe(200)
    expect(JSON.stringify(traceOf().prompts[0])).toContain("DATA")
  })
  it("maps stopReason refusal to a 200 end_turn", async () => {
    const r = await fetchWith({ steps: [{ type: "text", text: "no" }], stopReason: "refusal" })(
      url(),
      req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }),
    )
    expect(r.status).toBe(200)
    expect(await r.text()).toContain('"end_turn"')
  })
  it("resumes a parked turn when the tool_result arrives", async () => {
    const f = fetchWith({ steps: [{ type: "toolCall", name: "read_file", input: { path: "a" } }, { type: "text", text: "done" }] })
    const tools = [{ name: "read_file", description: "", input_schema: { type: "object" } }]
    const first = await (await f(url(), req({ model: "adaptive", tools, messages: [{ role: "user", content: "hi" }] }))).json()
    const use = first.content.find((c: any) => c.type === "tool_use")
    const r = await f(
      url(),
      req({
        model: "adaptive",
        tools,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [use] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "DATA" }] },
        ],
      }),
    )
    expect(r.status).toBe(200)
    expect(JSON.stringify(await r.json())).toContain("done")
    expect(traceOf().prompts.length).toBe(1)
  })

  it("resumes a second tool round on the same turn", async () => {
    const f = fetchWith({
      steps: [
        { type: "toolCall", name: "read_file", input: { path: "a" } },
        { type: "toolCall", name: "read_file", input: { path: "b" } },
        { type: "text", text: "done" },
      ],
    })
    const tools = [{ name: "read_file", description: "", input_schema: { type: "object" } }]
    const q = { role: "user", content: "hi" }
    const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
    const a = r1.content.find((c: any) => c.type === "tool_use")
    expect(poolOf().parkedCount()).toBe(1)
    const m2 = [q, { role: "assistant", content: [a] }, { role: "user", content: [{ type: "tool_result", tool_use_id: a.id, content: "A" }] }]
    const r2 = await (await f(url(), req({ model: "adaptive", tools, messages: m2 }))).json()
    const b = r2.content.find((c: any) => c.type === "tool_use")
    expect(b).toBeTruthy()
    expect(b.id).not.toBe(a.id)
    expect(poolOf().parkedCount()).toBe(1)
    const m3 = [...m2, { role: "assistant", content: [b] }, { role: "user", content: [{ type: "tool_result", tool_use_id: b.id, content: "B" }] }]
    const r3 = await (await f(url(), req({ model: "adaptive", tools, messages: m3 }))).json()
    expect(JSON.stringify(r3)).toContain("done")
    expect(poolOf().parkedCount()).toBe(0)
    const t = traceOf()
    expect(t.prompts.length).toBe(1)
    expect(JSON.stringify(t.prompts)).not.toContain("[tool_result]")
  })

  it("resumes two visible tool results in one request while a late call is held", async () => {
    const f = fetchWith({
      steps: [
        {
          type: "parallelToolCalls",
          calls: [
            { name: "read_file", input: { p: "a" } },
            { name: "read_file", input: { p: "b" } },
            { name: "read_file", input: { p: "c" }, delayMs: 500 },
          ],
        } as any,
        { type: "text", text: "after-all" },
      ],
    })
    const tools = [{ name: "read_file", description: "", input_schema: { type: "object" } }]
    const q = { role: "user", content: "hi" }
    const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
    const ab = r1.content.filter((c: any) => c.type === "tool_use")
    expect(ab).toHaveLength(2)
    // c is held while parked: wait until it has arrived at the bridge.
    await new Promise((r) => setTimeout(r, 700))
    const m2 = [
      q,
      { role: "assistant", content: ab },
      { role: "user", content: ab.map((u: any) => ({ type: "tool_result", tool_use_id: u.id, content: "R" })) },
    ]
    const r2 = await (await f(url(), req({ model: "adaptive", tools, messages: m2 }))).json()
    const c = r2.content.filter((x: any) => x.type === "tool_use")
    expect(c).toHaveLength(1)
    expect(r2.stop_reason).toBe("tool_use")
    expect(poolOf().parkedCount()).toBe(1)
    const m3 = [...m2, { role: "assistant", content: c }, { role: "user", content: [{ type: "tool_result", tool_use_id: c[0].id, content: "C" }] }]
    const r3 = await (await f(url(), req({ model: "adaptive", tools, messages: m3 }))).json()
    expect(JSON.stringify(r3)).toContain("after-all")
    expect(r3.stop_reason).toBe("end_turn")
    expect(traceOf().prompts.length).toBe(1)
  })

  it("cancels a parked turn on a new user message and keeps the process", async () => {
    const f = fetchWith({ steps: [{ type: "toolCall", name: "read_file", input: {} }] })
    const tools = [{ name: "read_file", description: "", input_schema: { type: "object" } }]
    const q = { role: "user", content: "hi" }
    const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
    const a = r1.content.find((c: any) => c.type === "tool_use")
    expect(poolOf().parkedCount()).toBe(1)
    const r2 = await f(
      url(),
      req({ model: "adaptive", tools, messages: [q, { role: "assistant", content: [a] }, { role: "user", content: "never mind, say hi" }] }),
    )
    expect(r2.status).toBe(200)
    const t = traceOf()
    expect(t.cancels.length).toBeGreaterThan(0)
    expect(t.prompts.length).toBe(2)
    expect(t.prompts[1].sessionId).toBe(t.prompts[0].sessionId)
    expect(JSON.stringify(t.prompts[1])).toContain("never mind")
    expect(JSON.stringify(t.prompts[1])).not.toContain("[tool_result]")
  })

  it("waits for a cancelled parked prompt to return before the next prompt", async () => {
    const f = fetchWith({ steps: [{ type: "toolCall", name: "read_file", input: {} }], cancelHold: 300 })
    const tools = [{ name: "read_file", description: "", input_schema: { type: "object" } }]
    const q = { role: "user", content: "hi" }
    const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
    const a = r1.content.find((c: any) => c.type === "tool_use")
    const r2 = await f(url(), req({ model: "adaptive", tools, messages: [q, { role: "assistant", content: [a] }, { role: "user", content: "next" }] }))
    expect(r2.status).toBe(200)
    await r2.text()
    const t = traceOf()
    expect(t.prompts.length).toBe(2)
    expect(t.prompts[1].sessionId).toBe(t.prompts[0].sessionId)
    expect(t.overlaps ?? 0).toBe(0)
  })

  it("waits for an aborted prompt to return before the next prompt", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "slow" }], hold: 400 })
    const u1 = { role: "user", content: "one" }
    const ac = new AbortController()
    const r1 = await f(url(), { ...req({ model: "adaptive", stream: true, messages: [u1] }), signal: ac.signal })
    const reader = r1.body!.getReader()
    await reader.read()
    ac.abort()
    const r2 = await f(url(), req({ model: "adaptive", messages: [u1, { role: "assistant", content: "slow" }, { role: "user", content: "two" }] }))
    expect(r2.status).toBe(200)
    await r2.text()
    const t = traceOf()
    expect(t.prompts.length).toBe(2)
    expect(t.overlaps ?? 0).toBe(0)
  })

  it("evicts the session when a cancelled prompt never returns", async () => {
    const f = fetchWith({ steps: [{ type: "toolCall", name: "read_file", input: {} }], cancelHold: 5000, cancelWaitMs: 100 })
    const tools = [{ name: "read_file", description: "", input_schema: { type: "object" } }]
    const q = { role: "user", content: "hi" }
    const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
    const a = r1.content.find((c: any) => c.type === "tool_use")
    const before = (poolOf() as any).sessions.get("s1")
    const r2 = await f(url(), req({ model: "adaptive", tools, messages: [q, { role: "assistant", content: [a] }, { role: "user", content: "next" }] }))
    expect(r2.status).toBe(200)
    await r2.text()
    const after = (poolOf() as any).sessions.get("s1")
    expect(after).not.toBe(before)
    expect(before.client.alive).toBe(false)
    expect(poolOf().live).toBe(1)
  })

  it("does not replay when a content-derived key sees different history", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "ok" }] })
    const h = { method: "POST", headers: { "content-type": "application/json" } }
    const turns = (second: string, third: string) => [
      { role: "user", content: "AAA" },
      { role: "assistant", content: "x" },
      { role: "user", content: second },
      ...(third ? [{ role: "assistant", content: "y" }, { role: "user", content: third }] : []),
    ]
    const system = "SYS-derived"
    await f(url(), { ...h, body: JSON.stringify({ model: "adaptive", system, messages: turns("BBB-old", "") }) })
    const r = await f(url(), { ...h, body: JSON.stringify({ model: "adaptive", system, messages: turns("CCC-new", "DDD-last") }) })
    expect(r.status).toBe(200)
    const t = traceOf()
    expect(t.prompts.length).toBe(1)
    const prompts = JSON.stringify(t.prompts)
    expect(t.prompts[0].prompt[0]).toEqual({ type: "text", text: "[system]\nSYS-derived" })
    expect(prompts).toContain("DDD-last")
    expect(prompts).not.toContain("BBB-old")
    expect(prompts).not.toContain("CCC-new")
  })

  it("sends the system prompt once on a fresh session and never again", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "ok" }] })
    const u1 = { role: "user", content: "one" }
    await (await f(url(), req({ model: "adaptive", system: "SYS-fresh", messages: [u1] }))).json()
    const m2 = [u1, { role: "assistant", content: "ok" }, { role: "user", content: "two" }]
    await (await f(url(), req({ model: "adaptive", system: "SYS-fresh", messages: m2 }))).json()
    const t = traceOf()
    expect(t.prompts.length).toBe(2)
    expect(t.prompts[0].prompt).toEqual([
      { type: "text", text: "[system]\nSYS-fresh" },
      { type: "text", text: "one" },
    ])
    expect(t.prompts[1].prompt).toEqual([{ type: "text", text: "two" }])
  })

  it("puts the system prompt first in a rebuild preamble", async () => {
    const r = await fetchWith({})(
      url(),
      req({
        model: "adaptive",
        system: [{ type: "text", text: "SYS-replay" }],
        messages: [
          { role: "user", content: "q" },
          { role: "assistant", content: "a" },
          { role: "user", content: "q2" },
        ],
      }),
    )
    expect(r.status).toBe(200)
    const text = traceOf().prompts[0].prompt.map((b: any) => b.text).join("")
    expect(text.startsWith("[system]\nSYS-replay\n[user] q")).toBe(true)
    expect(text.match(/SYS-replay/g)).toHaveLength(1)
  })

  it("does not record a 0 / 0 usage card when the context size is unknown", async () => {
    forgetUsage("s1")
    const f = fetchWith({ promptUsage: { inputTokens: 10, outputTokens: 2 } })
    const r = await f(url(), req({ model: "adaptive", messages: [{ role: "user", content: "hi" }] }))
    expect((await r.json()).usage).toMatchObject({ input_tokens: 10, output_tokens: 2 })
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true }) as any })
    expect(u.windows).toEqual([])
  })

  it("does not evict a session with a live turn when another key needs room", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "kept" }], hold: 300, maxLive: 1 })
    const body = { model: "adaptive", messages: [{ role: "user", content: "hi" }] }
    const other = { ...req(body), headers: { "content-type": "application/json", "x-devin-acp-session": "s2" } }
    const first = f(url(), req(body))
    await new Promise((r) => setTimeout(r, 100))
    const [a, b] = await Promise.all([first, f(url(), other)])
    expect(a.status).toBe(200)
    expect(JSON.stringify(await a.json())).toContain("kept")
    expect(b.status).toBe(200)
  })

  it("rebuilds after a cancelled first turn when the next request differs", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "slow" }], hold: 300 })
    const ac = new AbortController()
    const r1 = await f(url(), { ...req({ model: "adaptive", stream: true, messages: [{ role: "user", content: "first" }] }), signal: ac.signal })
    const reader = r1.body!.getReader()
    await reader.read()
    ac.abort()
    const before = (poolOf() as any).sessions.get("s1")
    const r2 = await f(url(), req({ model: "adaptive", messages: [{ role: "user", content: "unrelated" }] }))
    expect(r2.status).toBe(200)
    await r2.text()
    // A fresh devin process re-creates the trace file, so it holds only the new prompt.
    expect((poolOf() as any).sessions.get("s1")).not.toBe(before)
    const t = traceOf()
    expect(t.prompts.length).toBe(1)
    expect(JSON.stringify(t.prompts[0])).toContain("unrelated")
    expect(JSON.stringify(t.prompts[0])).not.toContain("first")
  })

  it("continues in-session after a cancelled first turn when history matches", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "slow" }], hold: 300 })
    const u1 = { role: "user", content: "first" }
    const ac = new AbortController()
    const r1 = await f(url(), { ...req({ model: "adaptive", stream: true, messages: [u1] }), signal: ac.signal })
    const reader = r1.body!.getReader()
    await reader.read()
    ac.abort()
    const r2 = await f(url(), req({ model: "adaptive", messages: [u1, { role: "assistant", content: "slow" }, { role: "user", content: "second" }] }))
    expect(r2.status).toBe(200)
    await r2.text()
    const t = traceOf()
    expect(t.prompts[1].sessionId).toBe(t.prompts[0].sessionId)
    expect(t.prompts[1].prompt).toEqual([{ type: "text", text: "second" }])
  })

  it("serializes concurrent requests on one key", async () => {
    const f = fetchWith({ steps: [{ type: "text", text: "ok" }], hold: 300 })
    const u1 = { role: "user", content: "one" }
    const t0 = Date.now()
    const [a, b] = await Promise.all([
      f(url(), req({ model: "adaptive", messages: [u1] })),
      f(url(), req({ model: "adaptive", messages: [u1, { role: "assistant", content: "ok" }, { role: "user", content: "two" }] })),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550)
    expect(traceOf().prompts.length).toBe(2)
  })
  describe("review fixes", () => {
    const tools = [{ name: "read_file", description: "", input_schema: { type: "object" } }]
    const q = { role: "user", content: "hi" }
    const result = (id: string, content: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] })

    it("F1: resolves split tool results one request at a time without hanging", async () => {
      const f = fetchWith({
        steps: [
          { type: "parallelToolCalls", calls: [{ name: "read_file", input: { p: "a" } }, { name: "read_file", input: { p: "b" } }] } as any,
          { type: "text", text: "after-both" },
        ],
      })
      const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
      const [a, b] = r1.content.filter((c: any) => c.type === "tool_use")
      expect(b).toBeTruthy()
      const asst = { role: "assistant", content: [a, b] }

      const r2 = await f(url(), req({ model: "adaptive", tools, messages: [q, asst, result(a.id, "A")] }))
      expect(r2.status).toBe(200)
      const j2 = await r2.json()
      expect(j2.stop_reason).toBe("end_turn")
      expect(JSON.stringify(j2)).not.toContain("after-both")
      expect(poolOf().parkedCount()).toBe(1)

      const r3 = await f(url(), req({ model: "adaptive", tools, messages: [q, asst, result(a.id, "A"), result(b.id, "B")] }))
      expect(JSON.stringify(await r3.json())).toContain("after-both")
      expect(poolOf().parkedCount()).toBe(0)
      expect(traceOf().prompts.length).toBe(1)
      expect(traceOf().cancels).toEqual([])
    }, 8000)

    it("F1: collects results spread over consecutive tool-result messages in one request", async () => {
      const f = fetchWith({
        steps: [
          { type: "parallelToolCalls", calls: [{ name: "read_file", input: { p: "a" } }, { name: "read_file", input: { p: "b" } }] } as any,
          { type: "text", text: "after-both" },
        ],
      })
      const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
      const [a, b] = r1.content.filter((c: any) => c.type === "tool_use")
      const r2 = await f(url(), req({ model: "adaptive", tools, messages: [q, { role: "assistant", content: [a, b] }, result(a.id, "A"), result(b.id, "B")] }))
      expect(JSON.stringify(await r2.json())).toContain("after-both")
      expect(traceOf().prompts.length).toBe(1)
    }, 8000)

    it("F1: answers a duplicate of a consumed tool result without touching the parked turn", async () => {
      const f = fetchWith({
        steps: [
          { type: "toolCall", name: "read_file", input: { path: "a" } },
          { type: "toolCall", name: "read_file", input: { path: "b" } },
          { type: "text", text: "done" },
        ],
      })
      const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
      const a = r1.content.find((c: any) => c.type === "tool_use")
      const m2 = [q, { role: "assistant", content: [a] }, result(a.id, "A")]
      const r2 = await (await f(url(), req({ model: "adaptive", tools, messages: m2 }))).json()
      const b = r2.content.find((c: any) => c.type === "tool_use")
      expect(b).toBeTruthy()
      const session = [...(poolOf() as any).sessions.values()][0]
      const pendingBefore = [...activeTurnOf().pending.keys()]

      const dup = await f(url(), req({ model: "adaptive", tools, messages: m2 }))
      expect(dup.status).toBe(200)
      const dj = await dup.json()
      expect(dj.stop_reason).toBe("end_turn")
      expect(dj.content).toEqual([{ type: "text", text: DUPLICATE_TOOL_RESULT }])
      expect(activeTurnOf().parked).toBe(true)
      expect([...activeTurnOf().pending.keys()]).toEqual(pendingBefore)
      expect(session.parkedAt).not.toBeNull()
      expect(traceOf().cancels).toEqual([])

      const r3 = await (await f(url(), req({ model: "adaptive", tools, messages: [...m2, { role: "assistant", content: [b] }, result(b.id, "B")] }))).json()
      expect(JSON.stringify(r3)).toContain("done")
      expect(traceOf().prompts.length).toBe(1)
    })

    it("F1: a tool result followed by a normal user message starts a new turn", async () => {
      const f = fetchWith({ steps: [{ type: "toolCall", name: "read_file", input: {} }] })
      const r1 = await (await f(url(), req({ model: "adaptive", tools, messages: [q] }))).json()
      const a = r1.content.find((c: any) => c.type === "tool_use")
      const r2 = await f(
        url(),
        req({ model: "adaptive", tools, messages: [q, { role: "assistant", content: [a] }, result(a.id, "A"), { role: "user", content: "fresh-question" }] }),
      )
      expect(r2.status).toBe(200)
      await r2.text()
      const t = traceOf()
      expect(t.cancels.length).toBeGreaterThan(0)
      expect(t.prompts.length).toBe(2)
      expect(t.prompts[1].sessionId).toBe(t.prompts[0].sessionId)
      expect(t.prompts[1].prompt).toEqual([{ type: "text", text: "fresh-question" }])
    })

    it("F3: keys the session on metadata.session_id when no header is sent", async () => {
      const f = fetchWith({})
      const h = { method: "POST", headers: { "content-type": "application/json" } }
      const metadata = { session_id: "meta-1" }
      const u1 = { role: "user", content: "one" }
      await (await f(url(), { ...h, body: JSON.stringify({ model: "adaptive", metadata, messages: [u1] }) })).json()
      const m2 = [u1, { role: "assistant", content: "ok" }, { role: "user", content: "two" }]
      await (await f(url(), { ...h, body: JSON.stringify({ model: "adaptive", metadata, messages: m2 }) })).json()
      expect([...(poolOf() as any).sessions.keys()]).toEqual(["meta-1"])
      const t = traceOf()
      expect(t.prompts.length).toBe(2)
      expect(t.prompts[1].sessionId).toBe(t.prompts[0].sessionId)
      expect(t.prompts[1].prompt).toEqual([{ type: "text", text: "two" }])
    })

    it("F5: keeps the text of a mixed text + tool_result user message", async () => {
      const f = fetchWith({})
      const mixed = { role: "user", content: [{ type: "text", text: "MIXED-TEXT" }, { type: "tool_result", tool_use_id: "ghost", content: "R" }] }
      await (await f(url(), req({ model: "adaptive", messages: [mixed] }))).json()
      await (await f(url(), req({ model: "adaptive", messages: [mixed, { role: "assistant", content: "ok" }, { role: "user", content: "two" }] }))).json()
      const t = traceOf()
      expect(JSON.stringify(t.prompts[0].prompt)).toContain("MIXED-TEXT")
      // Dispatch and replay agree the mixed message is a user turn, so the
      // history hash matches and the follow-up continues in-session.
      expect(t.prompts.length).toBe(2)
      expect(t.prompts[1].prompt).toEqual([{ type: "text", text: "two" }])
    })

    describe("F7: URL images", () => {
      // 1x1 transparent PNG
      const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
      let server: Server
      let base = ""
      beforeAll(async () => {
        server = createServer((rq, rs) => {
          if (rq.url === "/ok.png") {
            rs.writeHead(200, { "content-type": "image/png" })
            rs.end(PNG)
          } else if (rq.url === "/big.png") {
            // No content-length: the cap must hold while streaming.
            rs.writeHead(200, { "content-type": "image/png", "transfer-encoding": "chunked" })
            const chunk = Buffer.alloc(1024 * 1024)
            let sent = 0
            const pump = () => {
              while (sent < 11) {
                sent++
                if (!rs.write(chunk)) return void rs.once("drain", pump)
              }
              rs.end()
            }
            pump()
          } else if (rq.url === "/text") {
            rs.writeHead(200, { "content-type": "text/html" })
            rs.end("<html>")
          } else {
            rs.writeHead(404)
            rs.end()
          }
        })
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      })
      afterAll(async () => {
        server.closeAllConnections?.()
        await new Promise<void>((r) => server.close(() => r()))
      })
      const imageMsg = (u: string) => ({ role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "url", url: u } }] })

      it("downloads a URL image into a base64 ACP block", async () => {
        const r = await fetchWith({})(url(), req({ model: "adaptive", messages: [imageMsg(`${base}/ok.png`)] }))
        expect(r.status).toBe(200)
        await r.text()
        expect(traceOf().prompts[0].prompt).toEqual([
          { type: "text", text: "look" },
          { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ])
      })

      it("answers 400 naming the URL for a 404 image", async () => {
        const u = `${base}/missing.png`
        const r = await fetchWith({})(url(), req({ model: "adaptive", messages: [imageMsg(u)] }))
        expect(r.status).toBe(400)
        const body = await r.json()
        expect(body.error.type).toBe("invalid_request_error")
        expect(body.error.message).toContain(u)
        expect(body.error.message).toContain("404")
      })

      it("answers 400 naming the URL for an oversized image", async () => {
        const u = `${base}/big.png`
        const r = await fetchWith({})(url(), req({ model: "adaptive", messages: [imageMsg(u)] }))
        expect(r.status).toBe(400)
        const body = await r.json()
        expect(body.error.message).toContain(u)
        expect(body.error.message).toMatch(/larger than/)
      })

      it("rejects non-http schemes, wrong content types and timeouts", async () => {
        await expect(fetchImage("file:///etc/passwd")).rejects.toBeInstanceOf(ImageFetchError)
        await expect(fetchImage(`${base}/text`)).rejects.toThrow(/unsupported content type text\/html/)
        const hang = (async (_u: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch
        await expect(fetchImage(`${base}/ok.png`, { timeoutMs: 20, fetchImpl: hang })).rejects.toThrow(/timed out after 20ms/)
      })
    })
  })
})

describe("classify", () => {
  it("maps errors to statuses", () => {
    expect(classify(new AcpRpcError("ACP child exited", -32001, undefined, true))).toMatchObject({ status: 503, type: "overloaded_error" })
    expect(classify(new CliMissingError("devin")).status).toBe(503)
    expect(classify(new CliTimeoutError(["x"], 1)).status).toBe(503)
    expect(classify(new AcpRpcError("bad", -32602)).status).toBe(400)
    expect(classify(new Error("boom")).status).toBe(500)
  })
  it("keeps a -32602 reply mentioning sandbox a 400", () => {
    expect(classify(new AcpRpcError("unknown model: sandbox-model", -32602))).toMatchObject({ status: 400, type: "invalid_request_error" })
    expect(classify(new AcpRpcError("tool sandbox said no", -32603)).status).toBe(500)
  })
  it("maps sandbox failures to api_error 503 with an install hint", () => {
    // Review fix F8: only startup/transport failures get the sandbox hint, so
    // the RPC case is now a child exit (-32003, transport) instead of a
    // well-formed -32603 reply from a running server.
    for (const err of [
      new Error("bwrap: setting up uid map: Permission denied"),
      new AcpRpcError("ACP child exited (code=1): sandbox failed to start", -32003, undefined, true),
    ]) {
      const c = classify(err)
      expect(c).toMatchObject({ status: 503, type: "api_error" })
      expect(c.message).toMatch(/install bubblewrap or disable sandbox/)
    }
  })
})
