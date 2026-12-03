// test/contract.test.ts
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { buildHooks, type HooksDeps } from "../src/contract.ts"

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8"))

const input = (o: any = {}) => ({ client: {}, project: {}, directory: "/tmp/dac", worktree: "/tmp/dac", $: undefined, ...o })
// 每个测试都必须拿到全新的 stateDir：缓存文件是共享的，复用 tmpdir() 会让后面的用例读到前面写下的 models.json。
const deps = (o: any = {}): HooksDeps => ({
  readAuthStatus: async () => ({ signedIn: true, plan: "Max", name: "Ada" }),
  listModelsJson: async () => fixture("devin-models-real.json"),
  probeSessionModels: async () => ({ ids: ["adaptive", "swe-2-1-medium"], images: new Set(["swe-2-1-medium"]) }),
  stateDir: mkdtempSync(join(tmpdir(), "dac-contract-")), ...o,
})
it("declares npm and static models for check.mjs", async () => {
  const h: any = await buildHooks(input(), {}, deps()); const cfg: any = { provider: {} }; await h.config(cfg)
  expect(cfg.provider["devin-acp"].npm).toBe("@ai-sdk/anthropic")
  expect(Object.keys(cfg.provider["devin-acp"].models).length).toBeGreaterThan(0)
})
it("auth has a keyless api method and a loader", async () => {
  const h: any = await buildHooks(input(), {}, deps())
  expect(h.auth.methods[0]).toMatchObject({ type: "api", keyless: true })
  expect(typeof h.auth.loader).toBe("function")
})
it("every option key is lowercase and labelled", async () => {
  const h: any = await buildHooks(input(), {}, deps())
  for (const o of h.auth.options) { expect(o.key).toMatch(/^[a-z0-9_-]{1,40}$/); expect(o.label).toBeTruthy() }
})
it("provider.models returns a map of full Model objects", async () => {
  const h: any = await buildHooks(input(), {}, deps())
  const m = await h.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })
  expect(Array.isArray(m)).toBe(false)
  const first: any = Object.values(m)[0]
  expect(first).toMatchObject({ api: { npm: "@ai-sdk/anthropic" }, capabilities: { output: { text: true } } })
  expect(first.family).toBeTruthy()
})
it("serves the cache without probing", async () => {
  let probes = 0
  const d = deps({ probeSessionModels: async () => { probes++; return { ids: ["adaptive"], images: new Set() } } })
  const h1: any = await buildHooks(input(), {}, d)
  await h1.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })   // 首次探测并写缓存
  const h2: any = await buildHooks(input(), {}, d)
  const m2 = await h2.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })
  expect(probes).toBe(1)                                                                   // 第二次走磁盘缓存
  expect(Object.keys(m2)).toContain("adaptive")
})
it("marks fellBack when the probe fails", async () => {
  const h: any = await buildHooks(input(), {}, deps({ probeSessionModels: async () => { throw new Error("boom") }, listModelsJson: async () => { throw new Error("boom") } }))
  const m = await h.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })
  expect(m[Symbol.for("magpie.fellBack")]).toBe(true)
})
it("authorize fails when devin is not signed in", async () => {
  const h: any = await buildHooks(input(), {}, deps({ readAuthStatus: async () => ({ signedIn: false }) }))
  await expect(h.auth.methods[0].authorize()).resolves.toMatchObject({ type: "failed" })
})
it("chat.headers injects the session id", async () => {
  const h: any = await buildHooks(input(), {}, deps()); const out = { headers: {} as Record<string,string> }
  await h["chat.headers"]({ sessionID: "ses-1" }, out)
  expect(out.headers["x-devin-acp-session"]).toBe("ses-1")
})
it("keeps plugin state out of the project directory", async () => {
  const stateEnv = mkdtempSync(join(tmpdir(), "dac-state-"))
  const project = mkdtempSync(join(tmpdir(), "dac-project-"))
  const prev = process.env.DEVIN_ACP_STATE_DIR
  process.env.DEVIN_ACP_STATE_DIR = stateEnv
  try {
    const { stateDir: _omit, ...d } = deps()
    const h: any = await buildHooks(input({ directory: project, worktree: project }), {}, d)
    await h.provider.models({ models: {} }, { auth: { type: "api", key: "devin-cli" } })
    expect(existsSync(join(stateEnv, "models.json"))).toBe(true)
    expect(existsSync(join(project, "models.json"))).toBe(false)
    expect(existsSync(join(project, "ws"))).toBe(false)
  } finally {
    if (prev === undefined) delete process.env.DEVIN_ACP_STATE_DIR
    else process.env.DEVIN_ACP_STATE_DIR = prev
  }
})
