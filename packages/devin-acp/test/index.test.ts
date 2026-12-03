import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it } from "vitest"
import plugin, { _internal } from "../index.ts"

const input = { client: {}, project: {}, directory: "/tmp/dac", worktree: "/tmp/dac", $: undefined } as any

afterAll(async () => {
  await _internal.currentPool()?.shutdown()
})

it("does not leak a pool when server() is called twice", async () => {
  process.env.DEVIN_ACP_STATE_DIR = mkdtempSync(join(tmpdir(), "dac-index-"))
  await plugin.server(input, {})
  const first = _internal.currentPool()!
  expect(first).toBeTruthy()
  await plugin.server(input, {})
  const second = _internal.currentPool()!
  expect(second).not.toBe(first)
  await expect(first.acquire("k", { model: "adaptive", tools: [], onToolCall() {} })).rejects.toThrow(/shut down/)
})
