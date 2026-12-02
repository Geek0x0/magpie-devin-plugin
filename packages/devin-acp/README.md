# @magpie-community/opencode-devin-acp

Devin as an **ACP (Agent Client Protocol) agent** in OpenCode and
[magpie](https://usemagpie.ai), rather than a model called over Windsurf's
API. This runs the real `devin acp` process and speaks ACP's stdio
JSON-RPC to it, so the agentic loop, tool use and model routing all happen
inside Devin's own CLI — the same code path as `devin` and `devin -p`.
Provider id: `devin-acp`.

This is a different integration from
[`@magpie-community/opencode-devin-auth`](../devin): that package calls
Windsurf's `GetChatMessage` RPC directly and exposes Devin's models as
plain chat-completions/Anthropic models with magpie doing the tool-calling
loop. This package instead drives Devin's own CLI as a subprocess and lets
it run its own loop, as `agy-cli` does for the Antigravity CLI (`agy`). The
two packages serve different needs and are meant to coexist.

## Requirements

- The `devin` CLI installed and on `PATH` (or set `DEVIN_ACP_CLI_PATH` to
  its full path), version 3000.16 or newer (the version this was built
  and tested against; `devin acp` support may exist earlier).
- Signed in already: `devin auth login`. `devin acp` reads the CLI's own
  stored credentials (`credentials.toml`) directly — this plugin never
  carries a token itself, so there is nothing to sign in to separately.
  The plugin's `auth.loader` just checks `devin auth status` and reports a
  clear error if nobody is signed in.

## What it does

- **Models**: the list is read live from a throwaway ACP session's
  `session/new` response (`configOptions`'s `model` option), not a
  hardcoded table — so it always matches what the signed-in account can
  actually select, refreshed every 5 minutes.
- **Sessions**: one `devin acp --process-model daemon` session per calling
  conversation (keyed by `x-magpie-session` when the caller sends it, else
  a fresh ACP session every request). `--process-model daemon` means the
  real agent process is Devin's own shared background daemon
  (`devin daemon run --for-client`), not a process this plugin starts and
  stops per call. Each session is pinned to ACP's `bypass` mode so a tool
  call never blocks on a permission prompt this plugin has no way to
  surface yet.
- **Translation**: an incoming Anthropic Messages request becomes one
  `session/prompt` call; the ACP `session/update` notification stream
  (`agent_message_chunk`, `tool_call`, `tool_call_update`, `usage_update`)
  is translated live into Anthropic-shaped `content_block_*` events, then
  assembled into either a full Messages response or a Server-Sent-Events
  stream, matching whichever the caller asked for.

## Current scope (v0)

This first version is **autonomous and display-only**: Devin runs its own
built-in tools (shell, file read/write) against a private temporary
working directory created for the session. Tool activity is narrated back
to the caller as `tool_use`/`tool_result` content blocks so it is visible
in the conversation, but the caller's own tools are never invoked — Devin
never actually touches the files the caller's own client has open, and
the caller never executes anything on Devin's behalf.

This matches what a live test observed: with `session/new`'s `mcpServers`
left empty, Devin's `exec` tool completes entirely inside the ACP server
process — nothing is dispatched back to the client, and no
`session/request_permission` round-trip happens in `bypass` mode.

## Planned next step: a real MCP bridge

ACP's `session/new` (and `session/load`/`session/resume`) accept an
`mcpServers` list of local MCP servers for the agent to connect to — this
is the standard way ACP clients (Zed, Claude Code) hand their own tools to
an agent, and it is not an Antigravity-specific workaround the way
`agy-cli`'s `nc`-based loopback bridge is. The planned follow-up:

1. Start a small stdio MCP server inside this plugin, generated per request
   from the caller's declared Anthropic `tools`.
2. Pass it to Devin via `session/new`'s `mcpServers`.
3. Devin then calls the caller's own tools through MCP instead of (or
   alongside) its built-in ones, and results round-trip through this
   plugin back to the real client — matching how every other magpie
   provider's tool-calling already works.

Once that lands, file edits and shell commands can be the caller's own,
rather than happening in a throwaway directory this plugin owns.

## Not yet implemented

- `fs/read_text_file` / `fs/write_text_file` (ACP's agent → client file
  bridge): declared as unsupported for now. Could be wired up as a
  lighter-weight alternative/complement to the full MCP bridge.
- `--cloud` (relay to Devin Cloud's ACP WebSocket instead of a local
  agent): not exposed yet; a plausible option to add as a second provider
  id or a per-request setting later.
- Hosted web search batching, video/audio/PDF attachments, install/version
  management: skipped deliberately — these solve problems specific to
  `agy-cli`'s situation (installing and updating a large local binary,
  Antigravity's own feature set) that mostly don't apply to a CLI the user
  already has installed and keeps up to date themselves.
- Session persistence across a magpie/OpenCode restart via `session/load`:
  the session pool is in-memory only for now; a restart loses the mapping
  from conversation id to Devin session id (though the underlying daemon
  session itself may still be alive and reachable by `sessionId` if that
  id were persisted).

## Configuration

`magpie.options` in `package.json` (or the plugin's row on magpie's
Plugins page): `processModel` (`"daemon"` or `"in-process"`, default
`"daemon"`) and `sessionMode` (an ACP mode id, default `"bypass"`).
`DEVIN_ACP_CLI_PATH` overrides the CLI binary path directly via the
environment, for both OpenCode and magpie.
