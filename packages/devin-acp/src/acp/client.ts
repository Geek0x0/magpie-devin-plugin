import { AcpRpcError, type AcpRpc } from "./rpc.ts";
import type {
  AcpStopReason,
  AcpUpdate,
  ConfigOption,
  McpServerSpec,
  PermissionOutcome,
  PermissionRequest,
  SessionMode,
} from "../types.ts";

/**
 * Per-turn token usage reported by an optional `session/prompt` result field.
 * Not part of the Task 1 locked `types.ts` surface; defined locally and
 * re-exported here for the test file to import.
 */
export type AcpUsage = {
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
} & Record<string, unknown>;

/** ACP sessions always start in `accept-edits`; only other modes need a setter call. */
const DEFAULT_SESSION_MODE: SessionMode = "accept-edits";

/**
 * `session/update` variants this provider consumes. Devin also emits
 * `session_info_update`, `usage_update`, `config_option_update`,
 * `current_mode_update`, and `available_commands_update`; those carry no
 * stream content and are dropped here.
 */
const CONSUMED_UPDATES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** Bound the toolCallId map for long-lived pooled sessions. */
const MAX_TRACKED_TOOL_CALLS_PER_SESSION = 512;

type ToolCallInfo = { title?: string; kind?: string; rawInput?: unknown };

type UpdateListener = (update: AcpUpdate) => void;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function asConfigOptions(value: unknown): ConfigOption[] {
  return Array.isArray(value) ? (value as ConfigOption[]) : [];
}

/**
 * Maps an ACP `stopReason` onto the locked `AcpStopReason` union. ACP also
 * defines `max_turn_requests`, which is a length-style stop; anything
 * unrecognised is treated as a normal turn end so a future server addition
 * cannot break the stream.
 */
function toStopReason(value: unknown): AcpStopReason {
  switch (value) {
    case "end_turn":
    case "max_tokens":
    case "cancelled":
    case "refusal":
      return value;
    case "max_turn_requests":
      return "max_tokens";
    default:
      return "end_turn";
  }
}

/**
 * ACP semantics on top of `AcpRpc`: initialize, session lifecycle, prompt
 * streaming, cancellation, and the server-initiated `session/request_permission`
 * request. This client declares no `fs` read/write capability: `fs/readTextFile`
 * and `fs/writeTextFile` (and their snake_case wire spellings) always answer
 * JSON-RPC -32601.
 *
 * The client owns the transport's notification/request handlers, so one
 * `AcpRpc` must not be shared with another `AcpClient`.
 */
export class AcpClient {
  private readonly rpc: AcpRpc;
  private readonly cwd: string;
  /** Mode applied to every session this client creates; explicit `newSession({mode})` wins. */
  private readonly sessionMode: SessionMode | undefined;

  private permissionHandler: ((request: PermissionRequest) => Promise<PermissionOutcome>) | null = null;

  /** Active `session/prompt` listeners, keyed by ACP sessionId. */
  private readonly promptListeners = new Map<string, Set<UpdateListener>>();
  /** `sessionId -> toolCallId -> tool_call` enrichment data. */
  private readonly toolCalls = new Map<string, Map<string, ToolCallInfo>>();

  constructor(rpc: AcpRpc, cfg: { cwd: string; sessionMode?: SessionMode }) {
    this.rpc = rpc;
    this.cwd = cfg.cwd;
    this.sessionMode = cfg.sessionMode;
    rpc.onNotification((method, params) => this.handleNotification(method, params));
    rpc.onRequest((method, params) => this.handleInboundRequest(method, params));
  }

  async init(): Promise<void> {
    await this.rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        // Declared explicitly so the agent never expects a terminal we do not provide.
        terminal: false,
      },
      clientInfo: { name: "opencode-devin", version: "0.0.0" },
    });
  }

  async newSession(opts?: {
    mcpServers?: McpServerSpec[];
    mode?: SessionMode;
  }): Promise<{ sessionId: string; configOptions: ConfigOption[]; modes: unknown }> {
    const result = await this.rpc.request<{ sessionId?: unknown; configOptions?: unknown; modes?: unknown }>(
      "session/new",
      {
        cwd: this.cwd,
        mcpServers: opts?.mcpServers ?? [],
      },
    );
    const sessionId = result?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error("ACP session/new did not return a sessionId");
    }
    let configOptions = asConfigOptions(result?.configOptions);
    const modes = result?.modes;

    const mode = opts?.mode ?? this.sessionMode;
    if (mode !== undefined && mode !== DEFAULT_SESSION_MODE) {
      configOptions = await this.setConfigOption(sessionId, "mode", mode);
    }
    return { sessionId, configOptions, modes };
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<ConfigOption[]> {
    const result = await this.rpc.request<{ configOptions?: unknown }>("session/set_config_option", {
      sessionId,
      configId,
      value,
    });
    return asConfigOptions(result?.configOptions);
  }

  async prompt(
    sessionId: string,
    blocks: unknown[],
    opts: { signal?: AbortSignal; onUpdate(u: AcpUpdate): void; onUsage?(usage: AcpUsage): void },
  ): Promise<AcpStopReason> {
    const listeners = this.listenersFor(sessionId);
    listeners.add(opts.onUpdate);
    try {
      const result = await this.rpc.request<{ stopReason?: unknown; usage?: unknown }>(
        "session/prompt",
        { sessionId, prompt: blocks },
        // A turn is unbounded by nature; cancellation and transport close are
        // the stop mechanisms. Keep the transport's short RPC timeout for the
        // session-management calls only.
        { signal: opts.signal, timeoutMs: 0 },
      );
      // Stage 0: `usage` is optional. `usage_update` notifications are
      // cumulative, so only the prompt result may feed per-turn usage.
      const usage = asRecord(result?.usage);
      if (usage && opts.onUsage) {
        try {
          opts.onUsage(usage as AcpUsage);
        } catch {
          // A throwing consumer must not fail an otherwise successful turn.
        }
      }
      return toStopReason(result?.stopReason);
    } finally {
      listeners.delete(opts.onUpdate);
      if (listeners.size === 0) this.promptListeners.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    this.rpc.notify("session/cancel", { sessionId });
  }

  setPermissionHandler(fn: (request: PermissionRequest) => Promise<PermissionOutcome>): void {
    this.permissionHandler = fn;
  }

  async close(): Promise<void> {
    this.promptListeners.clear();
    this.toolCalls.clear();
    await this.rpc.close();
  }

  private listenersFor(sessionId: string): Set<UpdateListener> {
    let listeners = this.promptListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.promptListeners.set(sessionId, listeners);
    }
    return listeners;
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const record = asRecord(params);
    if (!record) return;

    // ACP wraps the update as `{sessionId, update}`. Accept a flattened
    // `{sessionId, sessionUpdate, ...}` shape too, defensively.
    const update = asRecord(record.update) ?? record;
    const sessionUpdate = update.sessionUpdate;
    if (typeof sessionUpdate !== "string") return;

    const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;

    if (sessionUpdate === "tool_call") this.rememberToolCall(sessionId, update);
    if (!CONSUMED_UPDATES.has(sessionUpdate)) return;

    for (const listener of this.listenersForUpdate(sessionId)) {
      try {
        listener(update as AcpUpdate);
      } catch {
        // A throwing consumer must not tear down the transport's line reader.
      }
    }
  }

  private listenersForUpdate(sessionId: string | undefined): Iterable<UpdateListener> {
    if (sessionId !== undefined) return this.promptListeners.get(sessionId) ?? [];
    // Fallback for servers that omit sessionId: only safe when unambiguous.
    if (this.promptListeners.size === 1) return this.promptListeners.values().next().value ?? [];
    return [];
  }

  private rememberToolCall(sessionId: string | undefined, update: Record<string, unknown>): void {
    if (sessionId === undefined) return;
    const toolCallId = update.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) return;

    let perSession = this.toolCalls.get(sessionId);
    if (!perSession) {
      perSession = new Map();
      this.toolCalls.set(sessionId, perSession);
    }
    const info: ToolCallInfo = {};
    if (typeof update.title === "string") info.title = update.title;
    if (typeof update.kind === "string") info.kind = update.kind;
    if (update.rawInput !== undefined) info.rawInput = update.rawInput;
    perSession.set(toolCallId, info);

    while (perSession.size > MAX_TRACKED_TOOL_CALLS_PER_SESSION) {
      const oldest = perSession.keys().next().value;
      if (oldest === undefined) break;
      perSession.delete(oldest);
    }
  }

  private async handleInboundRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "session/request_permission":
        return this.handlePermissionRequest(params);
      // This client declares no fs capability, so every fs/* request (either
      // casing) is unsupported. ACP names wire methods in snake_case; the
      // camelCase spelling is accepted too because the task brief and
      // capability names use it.
      case "fs/readTextFile":
      case "fs/read_text_file":
      case "fs/writeTextFile":
      case "fs/write_text_file":
        throw new AcpRpcError(`Method not found: ${method}`, -32601);
      default:
        throw new AcpRpcError(`Method not found: ${method}`, -32601);
    }
  }

  /**
   * Always answers: the handler's outcome when it is well-formed, `cancelled`
   * otherwise (missing handler, thrown error, malformed outcome). A permission
   * request must never be left unanswered or silently allowed.
   */
  private async handlePermissionRequest(params: unknown): Promise<{ outcome: PermissionOutcome }> {
    const cancelled: { outcome: PermissionOutcome } = { outcome: { outcome: "cancelled" } };

    const record = asRecord(params);
    const toolCallRaw = asRecord(record?.toolCall);
    const toolCallId = toolCallRaw?.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) return cancelled;

    const sessionId = typeof record?.sessionId === "string" ? record.sessionId : "";
    const toolCall: PermissionRequest["toolCall"] = { toolCallId };

    const known = this.toolCalls.get(sessionId)?.get(toolCallId);
    if (known?.title !== undefined) toolCall.title = known.title;
    if (known?.kind !== undefined) toolCall.kind = known.kind;
    if (known?.rawInput !== undefined) toolCall.rawInput = known.rawInput;

    const meta = asRecord(toolCallRaw?._meta);
    const permissionRule = meta?.["cognition.ai/permissionRule"];
    if (typeof permissionRule === "string") toolCall.permissionRule = permissionRule;

    const rawOptions = Array.isArray(record?.options) ? record.options : [];
    const options: PermissionRequest["options"] = [];
    for (const rawOption of rawOptions) {
      const option = asRecord(rawOption);
      if (!option || typeof option.optionId !== "string") continue;
      options.push({
        optionId: option.optionId,
        name: typeof option.name === "string" ? option.name : option.optionId,
        kind: typeof option.kind === "string" ? option.kind : "",
      });
    }

    const handler = this.permissionHandler;
    if (!handler) return cancelled;

    try {
      const outcome = await handler({ sessionId, toolCall, options });
      if (outcome?.outcome === "selected" && typeof outcome.optionId === "string" && outcome.optionId.length > 0) {
        return { outcome: { outcome: "selected", optionId: outcome.optionId } };
      }
      return cancelled;
    } catch {
      return cancelled;
    }
  }
}
