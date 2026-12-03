# @magpie-community/opencode-devin-acp

Use the local Devin CLI through ACP (Agent Client Protocol). The plugin runs the real `devin acp` process; the agent loop, tool use and model routing all happen inside Devin's own CLI. Provider id: `devin-acp`.

[magpie](https://usemagpie.ai) only; there is no OpenCode 2.x entry.

## Prerequisites

- The `devin` CLI installed and on `PATH` (or set `DEVIN_ACP_CLI_PATH`).
- Run `devin auth login` first. The plugin only detects login state; when signed out or expired it returns 401 with `X-Magpie-Sign-In: expired`.
- Sandbox prerequisites are determined by the `devin` CLI itself (usually `bwrap` on Linux, seatbelt on macOS); the plugin only passes `--sandbox`.

## How it runs

- In-process only (`--process-model in-process`). No daemon, no `session/load`.
- `--sandbox` is on by default. If the sandbox fails to start the plugin returns 503 `api_error` with a hint to install bubblewrap or disable `sandbox` (detected from the error text `devin` returns); it does not automatically retry without the sandbox.
- State lives in `$XDG_CACHE_HOME/magpie/devin-acp` (default `~/.cache/magpie/devin-acp`), never in the project directory. Leftover per-session workspaces under `ws/` older than 24 hours are removed when the first session starts.

## Options

Keys are lowercase.

| Option | Default | Description |
| --- | --- | --- |
| `bypass` | `true` | Selects Devin's session mode: `bypass` when on, `accept-edits` when off. It does not control approval: the plugin always auto-approves permission requests (picking the first allow option), so turning it off does not stop auto-approval |
| `thinking` | `true` | Emit thinking content |
| `internal-tools` | `true` | Show Devin's internal tools (exec/read/write) in thinking |
| `sandbox` | `true` | Launch Devin with `--sandbox` |

Internal Devin tools (exec/read/write) are never sent as `tool_use`; they appear only as thinking lines when both `thinking` and `internal-tools` are on. With thinking off you cannot see internal tools.

## Environment variables

- `DEVIN_ACP_CLI_PATH`: path to the `devin` executable.
- `DEVIN_ACP_MAX_SESSIONS`: maximum number of sessions kept alive.
- `DEVIN_ACP_STATE_DIR`: override the state directory.

## Behaviour notes

- A tool call parks the turn for up to 30 minutes; parallel calls with identical arguments are safe.
- The usage card shows plan/user plus the most recent session's context window. Devin exposes no account-level quota, so none is shown.
- Team-level MCP servers auto-load inside `devin acp` and cannot be disabled by the plugin.

## Known limitations

- The model catalog is the live session's selectable set, not the full 791-row catalog.
- No account-level quota.
- Images: inline base64, or an http(s) URL the plugin downloads (png/jpeg/gif/webp, up to 10 MiB, 15s timeout); a URL that fails returns 400.

## License

MIT. The ACP transport and model catalog modules are ported from `opencode-devin-plugin`; see `NOTICE`.
