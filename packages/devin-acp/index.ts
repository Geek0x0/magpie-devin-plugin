// devin-acp: magpie entry. All logic lives in ./src/contract.ts.
import { cliPath, readAuthStatus } from "./src/cli.ts"
import { _internal as contract, BASE_URL, buildHooks, PROVIDER_ID, type PluginInput, type PluginOptions } from "./src/contract.ts"
import { buildFetch } from "./src/dispatch.ts"
import { IDLE_MS, MAX_LIVE, Pool } from "./src/pool.ts"

// magpie's host only calls default.server; setup exists so check.mjs's
// OpenCode 2.x shape check passes (default export of {id, setup}).
async function setup(): Promise<void> {}

function maxLive(): number {
  const n = Number.parseInt(process.env.DEVIN_ACP_MAX_SESSIONS ?? "", 10)
  return Number.isFinite(n) && n > 0 ? n : MAX_LIVE
}

// One live pool per module: a repeated server() call (e.g. new settings)
// replaces it and shuts the old one down instead of leaking its processes.
let current: Pool | undefined

async function server(input: PluginInput, options?: PluginOptions) {
  const settings = contract.settingsOf(input ?? {}, options)
  const previous = current
  const pool = new Pool({
    binary: cliPath(),
    stateDir: contract.resolveStateDir(),
    sandbox: settings.sandbox,
    sessionMode: settings.bypass ? "bypass" : "accept-edits",
    maxLive: maxLive(),
    idleMs: IDLE_MS,
  })
  current = pool
  if (previous) await previous.shutdown().catch(() => {})
  const fetchImpl = buildFetch({ pool, options: settings, readAuthStatus: () => readAuthStatus() })
  return buildHooks(input, options, { fetchImpl })
}

export default { id: PROVIDER_ID, setup, server }
export const _internal = { ...contract, BASE: BASE_URL, PROVIDER_ID, buildHooks, currentPool: () => current }
