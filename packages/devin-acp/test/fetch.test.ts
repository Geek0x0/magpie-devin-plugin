import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { buildFetch } from "../src/dispatch.ts"
import { Pool } from "../src/pool.ts"
import type { AcpStopReason } from "../src/types.ts"

type Step = { type: "text"; text: string } | { type: "thought"; text: string } | { type: "toolCall"; name: string; input: unknown }
type FetchOpts = { signedIn?: boolean; model?: string; binary?: string; steps?: Step[]; hold?: number; stopReason?: AcpStopReason }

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
    models: ["adaptive"],
    steps: o.steps ?? [{ type: "text", text: "ok" }],
    hold: o.hold,
    stopReason: o.stopReason,
  })
  const pool = new Pool({
    binary: o.binary ?? BINARY,
    stateDir,
    sandbox: true,
    sessionMode: "accept-edits",
    maxLive: 4,
    idleMs: 600_000,
  })
  pools.push(pool)
  current = pool
  return buildFetch({
    pool,
    options: {},
    readAuthStatus: async () => ({ signedIn: o.signedIn !== false }),
  })
}

const poolOf = () => current!
const traceOf = () => JSON.parse(readFileSync(tracePath, "utf8")) as { prompts: unknown[] }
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
    const r = await fetchWith({ model: "not-there" })(url(), req({ model: "not-there", messages: [{ role: "user", content: "hi" }] }))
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
})
