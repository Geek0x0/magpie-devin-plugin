// Manual real-machine acceptance script. Not collected by vitest. Run: bun test/e2e.manual.mjs
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { buildHooks } from "../src/contract.ts"
import { buildFetch } from "../src/dispatch.ts"
import { Pool } from "../src/pool.ts"
import { readAuthStatus } from "../src/cli.ts"

const BASE = "/tmp/opencode"
await mkdir(BASE, { recursive: true })
const stateDir = await mkdtemp(join(BASE, "devin-acp-e2e-"))
const marker = stateDir
const binary = process.env.DEVIN_ACP_CLI_PATH ?? "devin"
const cwd = process.cwd()
const options = {}
const results = []
const log = (...a) => console.log(new Date().toISOString(), ...a)
const record = (name, ok, evidence) => {
  results.push({ name, ok, evidence })
  log(ok ? "PASS" : "FAIL", name, "-", evidence)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

process.env.DEVIN_ACP_STATE_DIR = stateDir
const pool = new Pool({ binary, stateDir, sandbox: true, sessionMode: "bypass", maxLive: 8, idleMs: 600_000 })
const fetchImpl = buildFetch({ pool, options, readAuthStatus })
const hooks = await buildHooks({ directory: cwd, worktree: cwd }, options, { fetchImpl, stateDir })

const models = await hooks.provider.models({}, { auth: {} })
const modelId = Object.values(models).find((m) => !/^(adaptive|fusion)/.test(m.api.id))?.api.id
if (!modelId) throw new Error("no real model id: " + JSON.stringify(Object.keys(models)))
log("model", modelId, "of", Object.keys(models).length)

const URL_ = "http://127.0.0.1:0/devin-acp/v1/messages"
const TOOL = { name: "get_time", description: "return the time", input_schema: { type: "object", properties: {} } }

async function post(sessionKey, messages, { tools, signal, stream = true, system } = {}) {
  const body = { model: modelId, max_tokens: 64, stream, messages }
  if (tools) body.tools = tools
  if (system) body.system = system
  const res = await fetchImpl(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", "x-devin-acp-session": sessionKey },
    body: JSON.stringify(body),
    signal,
  })
  return res
}

// Reads an SSE response into { status, events:[{t,type,data}], text, toolUses, stop, start }
async function readSse(res, t0 = Date.now()) {
  const out = { status: res.status, events: [], text: "", toolUses: [], stop: undefined, firstDelta: undefined, end: undefined }
  if (!res.body) return out
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  const cur = new Map()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const dl = raw.split("\n").find((l) => l.startsWith("data:"))
        if (!dl) continue
        let d
        try { d = JSON.parse(dl.slice(5)) } catch { continue }
        const t = Date.now() - t0
        out.events.push({ t, type: d.type })
        if (d.type === "content_block_start" && d.content_block?.type === "tool_use") {
          cur.set(d.index, { id: d.content_block.id, name: d.content_block.name, json: "" })
        }
        if (d.type === "content_block_delta") {
          if (d.delta?.type === "text_delta") {
            out.firstDelta ??= t
            out.text += d.delta.text
          }
          if (d.delta?.type === "input_json_delta") cur.get(d.index).json += d.delta.partial_json
        }
        if (d.type === "content_block_stop" && cur.has(d.index)) {
          const c = cur.get(d.index)
          out.toolUses.push({ id: c.id, name: c.name, input: c.json ? JSON.parse(c.json) : {} })
          cur.delete(d.index)
        }
        if (d.type === "message_delta") out.stop = d.delta?.stop_reason
        if (d.type === "message_stop") out.end = t
      }
    }
  } catch (e) {
    out.error = String(e)
  }
  return out
}

const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const assistantOf = (r) => ({
  role: "assistant",
  content: [
    ...(r.text ? [{ type: "text", text: r.text }] : []),
    ...r.toolUses.map((u) => ({ type: "tool_use", id: u.id, name: u.name, input: u.input })),
  ],
})
const toolResultMsg = (pairs) => ({
  role: "user",
  content: pairs.map(([id, text]) => ({ type: "tool_result", tool_use_id: id, content: text })),
})
const childPid = (key) => {
  const s = pool.sessions.get(key)
  return s?.client?.rpc?.child?.pid
}
const allPids = new Set()
const track = (key) => {
  const p = childPid(key)
  if (p) allPids.add(p)
  return p
}
async function run(name, fn) {
  if (process.env.ONLY && !process.env.ONLY.split(",").includes(name)) return
  try {
    await fn()
  } catch (e) {
    record(name, false, "threw: " + (e?.stack ?? e))
  }
}

await run("streaming", async () => {
  const key = "e2e-stream" // a one-token reply arrives in a single ACP chunk, so use a longer one
  const t0 = Date.now()
  const r = await readSse(await post(key, [user("Write the numbers 1 to 300 separated by spaces, nothing else.")]), t0)
  track(key)
  const ok = r.status === 200 && r.firstDelta !== undefined && r.end !== undefined && r.end - r.firstDelta >= 300
  record("streaming", ok, `status=${r.status} firstDelta=${r.firstDelta}ms message_stop=${r.end}ms gap=${r.end - r.firstDelta}ms text=${JSON.stringify(r.text)} events=${r.events.length}`)
})

await run("bridge tool", async () => {
  const key = "e2e-bridge"
  const m1 = [user("Call get_time, then say done.")]
  const r1 = await readSse(await post(key, m1, { tools: [TOOL] }))
  const pid1 = track(key)
  const sid1 = pool.sessions.get(key)?.sessionId
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const tu = r1.toolUses[0]
  const ok1 = r1.stop === "tool_use" && tu && uuid.test(tu.id) && tu.name.includes("get_time")
  const parked = pool.parkedCount()
  const r2 = await readSse(await post(key, [...m1, assistantOf(r1), toolResultMsg([[tu?.id, "12:00"]])], { tools: [TOOL] }))
  const sid2 = pool.sessions.get(key)?.sessionId
  const ok2 = r2.status === 200 && r2.stop === "end_turn" && sid1 === sid2 && childPid(key) === pid1
  record("bridge tool", !!(ok1 && ok2), `tool_use=${JSON.stringify(r1.toolUses)} stop1=${r1.stop} parked=${parked} stop2=${r2.stop} sessionId same=${sid1 === sid2} (${sid1}) pid=${pid1} text2=${JSON.stringify(r2.text)}`)
})

await run("identical-args parallel tools", async () => {
  const key = "e2e-parallel"
  const m1 = [user("Call the get_time tool twice, with identical empty arguments, in the same step (do not list tools first; it is directly available). Then reply with the two results separated by a comma.")]
  let last = await readSse(await post(key, m1, { tools: [TOOL] }))
  track(key)
  const firstBatch = last.toolUses.length
  const uses = [...last.toolUses]
  let msgs = [...m1, assistantOf(last)]
  const answers = new Map()
  const values = ["one", "two"]
  let guard = 0
  while (last.stop === "tool_use" && guard++ < 4) {
    const pairs = last.toolUses.map((u) => {
      const v = values[answers.size] ?? "two"
      answers.set(u.id, v)
      return [u.id, v]
    })
    msgs = [...msgs, toolResultMsg(pairs)]
    last = await readSse(await post(key, msgs, { tools: [TOOL] }))
    uses.push(...last.toolUses)
    msgs = [...msgs, assistantOf(last)]
  }
  const ids = new Set(uses.map((u) => u.id))
  const distinct = uses.length >= 2 && ids.size === uses.length
  const ok = distinct && last.stop === "end_turn" && /one/i.test(last.text) && /two/i.test(last.text)
  record("identical-args parallel tools", ok, `firstBatchCalls=${firstBatch} ids=${JSON.stringify([...ids])} answers=${JSON.stringify([...answers])} final stop=${last.stop} text=${JSON.stringify(last.text)}`)
})

await run("parked continuation survives 90s", async () => {
  const key = "e2e-park90"
  const m1 = [user("Call get_time, then say done.")]
  const r1 = await readSse(await post(key, m1, { tools: [TOOL] }))
  const pid = track(key)
  const tu = r1.toolUses[0]
  const parkedBefore = pool.parkedCount()
  await sleep(90_000)
  const alive = (() => { try { process.kill(pid, 0); return true } catch { return false } })()
  const r2 = await readSse(await post(key, [...m1, assistantOf(r1), toolResultMsg([[tu?.id, "12:00"]])], { tools: [TOOL] }))
  const ok = !!tu && r2.status === 200 && r2.stop === "end_turn" && alive
  record("parked continuation survives 90s", ok, `tool_use=${tu?.id} parkedBefore=${parkedBefore} pid=${pid} aliveAfter90s=${alive} stop2=${r2.stop} text2=${JSON.stringify(r2.text)}`)
})

await run("abort", async () => {
  const key = "e2e-abort"
  const warm = await readSse(await post(key, [user("Reply with exactly: OK")]))
  track(key)
  const m1 = [user("Reply with exactly: OK"), { role: "assistant", content: [{ type: "text", text: warm.text }] }, user("Write the numbers 1 to 300 separated by spaces, nothing else.")]
  const baseParked = pool.parkedCount()
  const ac = new AbortController()
  const t0 = Date.now()
  let abortedAt = 0
  const timer = setTimeout(() => { abortedAt = Date.now() - t0; ac.abort() }, 2000)
  const res = await post(key, m1, { signal: ac.signal })
  const r = await Promise.race([readSse(res, t0), sleep(20_000).then(() => "hang")])
  clearTimeout(timer)
  const hung = r === "hang"
  const endedAt = Date.now() - t0
  const parked = pool.parkedCount()
  const f = await readSse(await post(key, [...m1, { role: "assistant", content: [{ type: "text", text: "1" }] }, user("Reply with exactly: OK")]))
  const ok = !hung && parked === 0 && f.status === 200 && f.stop === "end_turn" && /OK/.test(f.text)
  record("abort", ok, `abortedAt=${abortedAt}ms streamEndedAt=${endedAt}ms hung=${hung} baseParked=${baseParked} parkedAfter=${parked} partialChars=${typeof r === "object" ? r.text.length : "n/a"} followup status=${f.status} stop=${f.stop} text=${JSON.stringify(f.text)}`)
})

await run("401", async () => {
  const wrapper = join(stateDir, "devin-signed-out.sh")
  await writeFile(wrapper, '#!/bin/sh\necho "Not logged in"\nexit 1\n')
  await chmod(wrapper, 0o755)
  const prev = process.env.DEVIN_ACP_CLI_PATH
  process.env.DEVIN_ACP_CLI_PATH = wrapper
  try {
    const { readAuthStatus: ras } = await import("../src/cli.ts")
    const pool2 = new Pool({ binary: wrapper, stateDir, sandbox: true, sessionMode: "bypass", maxLive: 2, idleMs: 600_000 })
    const f2 = buildFetch({ pool: pool2, options, readAuthStatus: () => ras({ force: true }) })
    const h2 = await buildHooks({ directory: cwd, worktree: cwd }, options, { fetchImpl: f2, stateDir })
    const res = await h2.auth.loader(undefined, undefined).fetch(URL_, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelId, max_tokens: 8, messages: [user("hi")] }),
    })
    const hdr = res.headers.get("X-Magpie-Sign-In")
    await pool2.shutdown()
    record("401", res.status === 401 && hdr === "expired", `status=${res.status} X-Magpie-Sign-In=${hdr}`)
  } finally {
    if (prev === undefined) delete process.env.DEVIN_ACP_CLI_PATH
    else process.env.DEVIN_ACP_CLI_PATH = prev
  }
})

await run("restart recovery", async () => {
  const key = "e2e-restart"
  const m1 = [user("Remember the word PINEAPPLE. Reply with exactly: noted")]
  const r1 = await readSse(await post(key, m1))
  const pid1 = track(key)
  process.kill(pid1, "SIGKILL")
  await sleep(500)
  const m2 = [...m1, assistantOf(r1), user("What word did I ask you to remember? Reply with that word only.")]
  const r2 = await readSse(await post(key, m2))
  const pid2 = track(key)
  const ok = r2.status === 200 && r2.stop === "end_turn" && /pineapple/i.test(r2.text) && !!pid2 && pid2 !== pid1
  let retry = ""
  if (!ok) {
    // Diagnostic only: does an immediate resend recover? The check above stays FAIL regardless.
    const r3 = await readSse(await post(key, m2))
    retry = ` | resend: status=${r3.status} stop=${r3.stop} text=${JSON.stringify(r3.text)} pid=${track(key)}; firstAttemptEvents=${JSON.stringify(r2.events.map((e) => e.type))} err=${r2.error ?? ""}`
  }
  record("restart recovery", ok, `oldPid=${pid1} newPid=${pid2} status=${r2.status} stop=${r2.stop} text=${JSON.stringify(r2.text)} first=${JSON.stringify(r1.text)}${retry}`)
})

await run("no orphans", async () => {
  for (const k of pool.sessions.keys()) track(k)
  await pool.shutdown()
  await sleep(1500)
  const alive = [...allPids].filter((p) => { try { process.kill(p, 0); return true } catch { return false } })
  let listed = ""
  try { listed = execFileSync("pgrep", ["-af", "devin.*acp"], { encoding: "utf8" }) } catch {}
  const mine = listed.split("\n").filter((l) => l.includes(marker))
  const cwdHits = []
  for (const p of listed.split("\n").map((l) => l.split(" ")[0]).filter(Boolean)) {
    try {
      const c = execFileSync("readlink", [`/proc/${p}/cwd`], { encoding: "utf8" }).trim()
      if (c.startsWith(marker)) cwdHits.push(`${p}:${c}`)
    } catch {}
  }
  record("no orphans", alive.length === 0 && mine.length === 0 && cwdHits.length === 0, `trackedPids=${JSON.stringify([...allPids])} stillAlive=${JSON.stringify(alive)} pgrepMarkerMatches=${mine.length} cwdMatches=${JSON.stringify(cwdHits)}`)
})

console.log("\n=== SUMMARY ===")
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}`)
process.exit(results.some((r) => !r.ok) || (!process.env.ONLY && results.length < 8) ? 1 : 0)
