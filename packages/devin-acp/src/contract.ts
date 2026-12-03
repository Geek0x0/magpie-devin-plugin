import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { AcpClient } from "./acp/client.ts"
import { AcpRpc } from "./acp/rpc.ts"
import { errorResponse } from "./anthropic.ts"
import { cliPath, listModelsJson, readAuthStatus } from "./cli.ts"
import { parseCatalog } from "./models.ts"
import type { Catalog } from "./types.ts"
import { buildUsage } from "./usage.ts"

export const PROVIDER_ID = "devin-acp"
export const BASE_URL = "http://127.0.0.1:0/devin-acp"

const API_KEY = "devin-cli"
const NPM = "@ai-sdk/anthropic"
const CACHE_FILE = "models.json"
const CACHE_TTL_MS = 21_600_000
const PROBE_TIMEOUT_MS = 1_500
const DEFAULT_CONTEXT = 262_144
const DEFAULT_OUTPUT = 32_768
const FELL_BACK = Symbol.for("magpie.fellBack")

export type PluginInput = {
  client?: unknown
  project?: unknown
  directory?: string
  worktree?: string
  $?: unknown
  magpie?: { option?: (provider: string, key: string) => boolean | undefined }
}

export type PluginOptions = { bypass?: boolean; thinking?: boolean; internalTools?: boolean; sandbox?: boolean }

export type HooksDeps = {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>
  readAuthStatus?: typeof readAuthStatus
  listModelsJson?: typeof listModelsJson
  probeSessionModels?: typeof probeSessionModels
  now?: () => number
  stateDir?: string
}

export type Model = {
  id: string
  name: string
  family: string
  api: { id: string; url: string; npm: string }
  limit: { context: number; output: number }
  capabilities: {
    reasoning: boolean
    toolcall: boolean
    attachment: boolean
    temperature: boolean
    input: { text: boolean; image: boolean }
    output: { text: boolean }
  }
  cost: { input: number; output: number; cache: { read: number; write: number } }
  variants: Record<string, unknown>
  release_date: string | undefined
  status: "active"
  /** Set only for models the catalog prices at zero; magpie shows a free badge. */
  free?: true
}

type Settings = Required<PluginOptions>

const OPTIONS: Array<{ key: string; field: keyof Settings; label: string }> = [
  // Selects Devin's session mode only (on: bypass, off: accept-edits).
  // Permission requests are auto-approved either way.
  { key: "bypass", field: "bypass", label: "Bypass session mode (permissions always auto-approved)" },
  { key: "thinking", field: "thinking", label: "Show thinking" },
  { key: "internal-tools", field: "internalTools", label: "Show internal tools" },
  { key: "sandbox", field: "sandbox", label: "Sandbox exec" },
]

const DEFAULTS: Settings = { bypass: true, thinking: true, internalTools: true, sandbox: true }

function model(
  id: string,
  info: { name?: string; family?: string; limit?: Model["limit"]; cost?: { input: number; output: number; cache: { read: number } } },
  image: boolean,
): Model {
  const c = info.cost
  const free = c !== undefined && c.input === 0 && c.output === 0 && c.cache.read === 0
  return {
    ...(free ? { free: true as const } : {}),
    id,
    name: info.name ?? id,
    family: info.family || id,
    api: { id, url: BASE_URL, npm: NPM },
    limit: info.limit ?? { context: DEFAULT_CONTEXT, output: DEFAULT_OUTPUT },
    capabilities: {
      reasoning: true,
      toolcall: true,
      attachment: image,
      temperature: false,
      input: { text: true, image },
      output: { text: true },
    },
    cost: {
      input: info.cost?.input ?? 0,
      output: info.cost?.output ?? 0,
      cache: { read: info.cost?.cache.read ?? 0, write: 0 },
    },
    variants: {},
    release_date: undefined,
    status: "active",
  }
}

// Design doc section 8.4: served when no probe has ever succeeded.
const STATIC_MODELS: Record<string, Model> = Object.fromEntries(
  [
    "swe-2-1-medium",
    "swe-2-1-high",
    "adaptive",
    "fusion-claude-fable-5-2-medium-sidekick-swe-2-1-medium",
  ].map((id) => [id, model(id, {}, true)]),
)

function fallbackModels(): Record<string, Model> {
  const out: Record<string, Model> = structuredClone(STATIC_MODELS)
  Object.defineProperty(out, FELL_BACK, { value: true, enumerable: false })
  return out
}

/** `adaptive` and `fusion*` routers go last so a concrete model leads the picker. */
function rank(id: string): number {
  return id === "adaptive" || id.startsWith("fusion") ? 1 : 0
}

/**
 * One OpenCode Model per id; an empty `ids` list falls back to the whole
 * catalog. Order is kept except that `adaptive`/`fusion*` move to the end.
 */
export function toOpenCodeModels(catalog: Catalog, ids: string[], images: Set<string>): Record<string, Model> {
  const byId = new Map(catalog.models.map((m) => [m.modelID, m]))
  const list = (ids.length > 0 ? ids : catalog.models.map((m) => m.modelID))
    .map((id, i) => ({ id, i }))
    .sort((a, b) => rank(a.id) - rank(b.id) || a.i - b.i)
    .map((e) => e.id)
  const out: Record<string, Model> = {}
  for (const id of list) {
    const info = byId.get(id)
    out[id] = model(id, info ? { name: info.name, family: info.family, limit: info.limit, cost: info.cost } : {}, images.has(id))
  }
  return out
}

/**
 * Spawn a throwaway `devin acp` session to read the account's selectable
 * model list from `session/new`'s `model` config option. The child and its
 * process group are always killed, on success, failure or timeout.
 */
export async function probeSessionModels(cfg: {
  binary: string
  stateDir: string
  timeoutMs?: number
  sandbox?: boolean
}): Promise<{ ids: string[]; images: Set<string> }> {
  const timeoutMs = cfg.timeoutMs ?? PROBE_TIMEOUT_MS
  const wsRoot = join(cfg.stateDir, "ws")
  await mkdir(wsRoot, { recursive: true })
  const cwd = await mkdtemp(join(wsRoot, "probe-"))
  let child: ChildProcessWithoutNullStreams | null = null
  const argv = [...(cfg.sandbox === false ? [] : ["--sandbox"]), "acp", "--process-model", "in-process"]
  const rpc = new AcpRpc({
    spawn: () => {
      child = spawn(cfg.binary, argv, { detached: true, stdio: ["pipe", "pipe", "pipe"] })
      return child
    },
    requestTimeoutMs: timeoutMs,
  })
  let timer: NodeJS.Timeout | undefined
  try {
    const work = (async () => {
      rpc.start()
      const client = new AcpClient(rpc, { cwd })
      await client.init()
      const { configOptions } = await client.newSession()
      const opt = (configOptions as Array<Record<string, any>>).find(
        (o) => o?.id === "model" || o?.configId === "model",
      )
      const options: Array<Record<string, any>> = Array.isArray(opt?.options) ? opt.options : []
      const valid = options.filter((o) => typeof o?.value === "string" && o.value !== "")
      return {
        ids: valid.map((o) => o.value as string),
        images: new Set(valid.filter((o) => o._meta?.["cognition.ai/supportsImages"] !== false).map((o) => o.value as string)),
      }
    })()
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`devin model probe timed out after ${timeoutMs}ms`)), timeoutMs)
      timer.unref()
    })
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
    const pid = (child as ChildProcessWithoutNullStreams | null)?.pid
    if (typeof pid === "number") {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        try {
          ;(child as ChildProcessWithoutNullStreams | null)?.kill("SIGKILL")
        } catch {}
      }
    }
    await rpc.close().catch(() => {})
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

type CacheEntry = { fetchedAt: number; ids: string[]; images: string[]; catalog: Catalog }

async function readCache(path: string): Promise<CacheEntry | undefined> {
  try {
    const raw: any = JSON.parse(await readFile(path, "utf8"))
    if (typeof raw?.fetchedAt !== "number" || !Array.isArray(raw.ids)) return undefined
    const catalog: Catalog =
      raw.catalog && Array.isArray(raw.catalog.models) ? raw.catalog : { models: [], families: [] }
    return {
      fetchedAt: raw.fetchedAt,
      ids: raw.ids.filter((x: unknown) => typeof x === "string"),
      images: Array.isArray(raw.images) ? raw.images.filter((x: unknown) => typeof x === "string") : [],
      catalog,
    }
  } catch {
    return undefined
  }
}

async function writeCache(dir: string, entry: CacheEntry): Promise<void> {
  await mkdir(dir, { recursive: true })
  const path = join(dir, CACHE_FILE)
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(entry), "utf8")
  await rename(tmp, path)
}

function fromCache(entry: CacheEntry): Record<string, Model> {
  return toOpenCodeModels(entry.catalog, entry.ids, new Set(entry.images))
}

function settingsOf(input: PluginInput, options: PluginOptions | undefined): Settings {
  const out = { ...DEFAULTS }
  for (const { key, field } of OPTIONS) {
    const explicit = options?.[field]
    if (typeof explicit === "boolean") {
      out[field] = explicit
      continue
    }
    const host = input.magpie?.option?.(PROVIDER_ID, key)
    if (typeof host === "boolean") out[field] = host
  }
  return out
}

/** Never the host's directory/worktree: magpie passes the user's project root there. */
export function resolveStateDir(): string {
  return (
    process.env.DEVIN_ACP_STATE_DIR ??
    join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "magpie", "devin-acp")
  )
}

function notReadyFetch(_url: string, _init: RequestInit): Promise<Response> {
  return Promise.resolve(errorResponse(503, "api_error", "devin-acp is not wired yet"))
}

export async function buildHooks(input: PluginInput, options?: PluginOptions, deps: HooksDeps = {}) {
  const settings = settingsOf(input ?? {}, options)
  const stateDir = deps.stateDir ?? resolveStateDir()
  const now = deps.now ?? Date.now
  const authStatus = deps.readAuthStatus ?? readAuthStatus
  const listJson = deps.listModelsJson ?? listModelsJson
  const probe = deps.probeSessionModels ?? probeSessionModels
  const fetchImpl = deps.fetchImpl ?? notReadyFetch

  async function loadModels(): Promise<Record<string, Model>> {
    const cached = await readCache(join(stateDir, CACHE_FILE))
    const t = now()
    if (cached && t - cached.fetchedAt < CACHE_TTL_MS) return fromCache(cached)

    let timer: NodeJS.Timeout | undefined
    const cap = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), PROBE_TIMEOUT_MS)
      timer.unref()
    })
    const settled = await Promise.race([
      Promise.allSettled([
        probe({ binary: cliPath(), stateDir, timeoutMs: PROBE_TIMEOUT_MS, sandbox: settings.sandbox }),
        listJson({ timeoutMs: PROBE_TIMEOUT_MS }),
      ]),
      cap,
    ])
    if (timer) clearTimeout(timer)

    const probed = settled !== "timeout" && settled[0].status === "fulfilled" ? settled[0].value : undefined
    if (!probed || probed.ids.length === 0) {
      const reason =
        settled === "timeout"
          ? `timed out after ${PROBE_TIMEOUT_MS}ms`
          : settled[0].status === "rejected"
            ? String((settled[0].reason as { message?: unknown } | null)?.message ?? settled[0].reason)
            : "no models offered"
      process.stderr.write(`[devin-acp] model probe failed: ${reason}; serving ${cached ? "cached" : "static"} fallback\n`)
    }
    if (settled !== "timeout" && probed && probed.ids.length > 0) {
      const listed = settled[1].status === "fulfilled" ? parseCatalog(settled[1].value) : undefined
      const catalog = listed && listed.models.length > 0 ? listed : (cached?.catalog ?? { models: [], families: [] })
      const entry: CacheEntry = { fetchedAt: t, ids: probed.ids, images: [...probed.images], catalog }
      await writeCache(stateDir, entry).catch(() => {})
      return fromCache(entry)
    }
    return cached ? fromCache(cached) : fallbackModels()
  }

  return {
    async config(cfg: { provider: Record<string, unknown> }) {
      cfg.provider[PROVIDER_ID] ??= {
        name: "Devin (ACP)",
        npm: NPM,
        api: BASE_URL,
        models: STATIC_MODELS,
      }
    },
    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api" as const,
          label: "Devin CLI",
          keyless: true,
          placeholder: "无需填写；先在终端运行 devin auth login",
          async authorize() {
            const st = await authStatus({ force: true })
            if (!st.signedIn) {
              return { type: "failed" as const, error: "未登录。先在终端运行 `devin auth login`，然后重试。" }
            }
            const metadata: Record<string, string> = {}
            if (st.email !== undefined) metadata.email = st.email
            if (st.plan !== undefined) metadata.plan = st.plan
            if (st.userId !== undefined) metadata.userId = st.userId
            return { type: "success" as const, key: API_KEY, metadata }
          },
        },
      ],
      loader(_getAuth: unknown, _provider: unknown) {
        return { baseURL: BASE_URL, apiKey: API_KEY, headers: {}, fetch: fetchImpl }
      },
      options: OPTIONS.map(({ key, field, label }) => ({ key, label, default: DEFAULTS[field] })),
      usage: () => buildUsage({ readAuthStatus: () => authStatus() }),
    },
    provider: {
      id: PROVIDER_ID,
      async models(_provider: unknown, _ctx: { auth?: unknown }): Promise<Record<string, Model>> {
        try {
          return await loadModels()
        } catch {
          return fallbackModels()
        }
      },
    },
    "chat.headers": async (hin: { sessionID?: unknown } | undefined, output: { headers: Record<string, string> }) => {
      if (hin?.sessionID) output.headers["x-devin-acp-session"] = String(hin.sessionID)
    },
  }
}

export const _internal = { STATIC_MODELS, settingsOf, resolveStateDir, notReadyFetch, CACHE_TTL_MS, PROBE_TIMEOUT_MS }
