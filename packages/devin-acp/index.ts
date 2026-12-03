// devin-acp: contract shell (Task 0).
// The module shape only — config/auth/provider/chat.headers with a loader
// that answers 503 "not wired yet". Real logic lands in later tasks.

const PROVIDER = "devin-acp"
const BASE = "http://127.0.0.1:0/devin-acp"

// magpie's host only calls default.server; setup exists so check.mjs's
// OpenCode 2.x shape check passes (default export of {id, setup}).
async function setup(): Promise<void> {}

interface MagpieInput {
  client: unknown
  directory: string
  worktree: string
  project: unknown
  magpie?: { option?: (provider: string, key: string) => boolean | undefined }
}

function notReady(): Promise<Response> {
  return Promise.resolve(
    new Response(
      JSON.stringify({
        type: "error",
        error: { type: "overloaded_error", message: "devin-acp is not wired yet" },
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    ),
  )
}

// Static fallback catalog, design doc section 8.4: four entries with default
// limits. provider.models replaces the whole set once probing succeeds.
function staticModel(id: string) {
  return {
    id,
    name: id,
    family: "",
    api: { id, url: BASE, npm: "@ai-sdk/anthropic" },
    limit: { context: 262144, output: 32768 },
    capabilities: {
      reasoning: true,
      toolcall: true,
      attachment: true,
      temperature: false,
      input: { text: true, image: true },
      output: { text: true },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    free: true,
    variants: {},
    release_date: undefined,
    status: "active" as const,
  }
}

const STATIC_MODELS: Record<string, ReturnType<typeof staticModel>> = Object.fromEntries(
  [
    "adaptive",
    "swe-2-1-medium",
    "fusion-claude-fable-5-2-medium-sidekick-swe-2-1-medium",
    "swe-2-1-high",
  ].map((id) => [id, staticModel(id)]),
)

async function server(input: MagpieInput, _options: unknown) {
  // check.mjs passes no `magpie` field: every option read must tolerate its
  // absence and fall back to defaults.
  void input.magpie?.option?.(PROVIDER, "bypass")

  return {
    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api" as const,
          label: "Devin CLI",
          placeholder: "无需填写；先在终端跑 devin auth login",
          keyless: true,
          authorize: async () => ({
            type: "failed" as const,
            error: "not wired yet",
          }),
        },
      ],
      options: [
        { key: "bypass", label: "Bypass permissions", default: true },
        { key: "thinking", label: "Show thinking", default: true },
        { key: "internal-tools", label: "Show internal tools", default: true },
        { key: "sandbox", label: "Sandbox exec", default: true },
      ],
      loader(_getAuth: unknown, _provider: unknown) {
        return {
          baseURL: BASE,
          apiKey: "devin-cli",
          headers: {},
          fetch: (_url: unknown, _init: unknown) => notReady(),
        }
      },
    },
    async config(cfg: { provider: Record<string, unknown> }) {
      cfg.provider[PROVIDER] ??= {
        name: "Devin (ACP)",
        npm: "@ai-sdk/anthropic",
        api: BASE,
        models: STATIC_MODELS,
      }
    },
    provider: {
      id: PROVIDER,
      async models(provider: { models?: Record<string, unknown> }, _ctx: unknown) {
        // Shell phase: no probing. Return the static set so the shape is right.
        return provider.models ?? STATIC_MODELS
      },
    },
    "chat.headers": async (
      input: { sessionID?: string },
      output: { headers: Record<string, string> },
    ) => {
      if (input.sessionID) output.headers["x-devin-acp-session"] = input.sessionID
    },
  }
}

export default { id: PROVIDER, setup, server }
export const _internal = { STATIC_MODELS, BASE, notReady }
