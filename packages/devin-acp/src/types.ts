export type AcpUpdate = { sessionUpdate: string } & Record<string, any>;
export type AcpStopReason = "end_turn" | "max_tokens" | "cancelled" | "refusal";
export type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
export type PermissionRequest = {
  sessionId: string;
  toolCall: { toolCallId: string; title?: string; kind?: string; rawInput?: unknown; permissionRule?: string };
  options: Array<{ optionId: string; name: string; kind: string }>;
};
// Note: the wire request carries only toolCallId + _meta["cognition.ai/permissionRule"].
// The ACP client enriches title/kind/rawInput from its toolCallId -> tool_call map
// before invoking the permission handler.

/** MCP server configuration handed to `session/new`. */
export type McpServerSpec =
  | {
      type?: "stdio";
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }
  | {
      type: "http" | "sse";
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    };

/** One selectable config option as returned by `session/new` / `session/set_config_option`. */
export type ConfigOption = {
  id: string;
  name: string;
  description?: string;
  type: "select";
  currentValue: string;
  options: Array<{ value: string; name: string; description?: string }>;
};

/** Locked session modes exposed by the Devin ACP server. */
export type SessionMode = "accept-edits" | "smart" | "ask" | "plan" | "bypass";

export type DevinSettings = {
  binary: string;
  permissionMode: "normal" | "accept-edits" | "smart" | "dangerous" | "autonomous";
  sessionMode: SessionMode;
  sandbox: boolean;
  processModel: "in-process" | "daemon";
  modelsTTLms: number;
  maxProcesses: number;
  idleTTLms: number;
  extraArgs: string[];
  cloud: boolean;
};

/**
 * Locked catalog-entry type: one normalized model produced by `parseCatalog`
 * and consumed by provider registration and the language model.
 */
export type ModelInfo = {
  modelID: string;
  name: string;
  family: string;
  limit: { context: number; output: number };
  cost: { input: number; output: number; cache: { read: number } };
};

/** Locked catalog shape returned by `parseCatalog` (ledger ruling R1). */
export type Catalog = { models: ModelInfo[]; families: string[] };

/** Anthropic-style content blocks carried inside a `Message`. */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string } }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | Array<ContentBlock>;
      is_error?: boolean;
    }
  | { type: "thinking"; thinking: string; signature?: string };

/** One conversation message in the parsed, provider-agnostic shape. */
export type Message = { role: "user" | "assistant"; content: string | ContentBlock[] };

/**
 * True for a message made only of tool_result blocks (at least one). A mixed
 * message that also carries text or images is a real user turn; dispatch and
 * replay must agree on this, so both use this one definition.
 */
export function isToolResultOnly(message: Message | undefined): boolean {
  if (!message || !Array.isArray(message.content) || message.content.length === 0) return false;
  return message.content.every((block) => block?.type === "tool_result");
}

/**
 * Locked parsed-request shape produced from an incoming prompt and consumed
 * by the Anthropic encoder (Task 2+). `system` and `thinking` are absent when
 * the caller did not supply them; `stream` mirrors the caller's intent, and
 * `maxTokens` defaults are resolved before encoding.
 */
export type ParsedRequest = {
  model: string;
  system?: string | Array<{ type: "text"; text: string }>;
  messages: Message[];
  tools?: unknown[];
  stream?: boolean;
  thinking?: { type: "enabled"; budget_tokens: number } | { type: "disabled" };
  maxTokens?: number;
  /** Anthropic request metadata; only a string `session_id` is kept. */
  metadata?: { session_id?: string };
};
