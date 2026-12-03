// devin-acp: magpie entry. All logic lives in ./src/contract.ts.
import { _internal as contract, BASE_URL, buildHooks, PROVIDER_ID, type PluginInput, type PluginOptions } from "./src/contract.ts"

// magpie's host only calls default.server; setup exists so check.mjs's
// OpenCode 2.x shape check passes (default export of {id, setup}).
async function setup(): Promise<void> {}

async function server(input: PluginInput, options?: PluginOptions) {
  return buildHooks(input, options)
}

export default { id: PROVIDER_ID, setup, server }
export const _internal = { ...contract, BASE: BASE_URL, PROVIDER_ID, buildHooks }
