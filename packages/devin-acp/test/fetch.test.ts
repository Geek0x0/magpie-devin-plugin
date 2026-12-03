import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { buildFetch } from "../src/dispatch.ts"
import { AcpRpcError } from "../src/acp/rpc.ts"
import { CliMissingError, CliTimeoutError } from "../src/cli.ts"
import { classify } from "../src/errors.ts"
import { Pool } from "../src/pool.ts"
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
})

describe("classify", () => {
  it("maps errors to statuses", () => {
    expect(classify(new AcpRpcError("ACP child exited", -32001, undefined, true))).toMatchObject({ status: 503, type: "overloaded_error" })
    expect(classify(new CliMissingError("devin")).status).toBe(503)
    expect(classify(new CliTimeoutError(["x"], 1)).status).toBe(503)
    expect(classify(new AcpRpcError("bad", -32602)).status).toBe(400)
    expect(classify(new Error("boom")).status).toBe(500)
  })
  it("maps sandbox failures to api_error 503 with an install hint", () => {
    for (const err of [new Error("bwrap: setting up uid map: Permission denied"), new AcpRpcError("sandbox failed to start", -32603)]) {
      const c = classify(err)
      expect(c).toMatchObject({ status: 503, type: "api_error" })
      expect(c.message).toMatch(/install bubblewrap or disable sandbox/)
    }
  })
})
