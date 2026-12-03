import type { BridgeCall } from "./bridge.ts";
import { ImageFetchError, type ResolvedImage } from "./images.ts";
import type { TurnEvents, TurnUsage } from "./turn.ts";
import type { AcpStopReason, ContentBlock, Message, ParsedRequest } from "./types.ts";

const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" };

export function parseRequest(body: unknown): ParsedRequest {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, any>;
  let system: string | undefined;
  if (typeof b.system === "string") system = b.system;
  else if (Array.isArray(b.system)) {
    system = b.system.map((s: any) => (typeof s === "string" ? s : (s?.text ?? ""))).join("\n");
  }
  const t = b.thinking;
  const thinking: ParsedRequest["thinking"] =
    t?.type === "enabled" || (t && typeof t !== "object")
      ? { type: "enabled", budget_tokens: typeof t?.budget_tokens === "number" ? t.budget_tokens : 0 }
      : t
        ? t.type === "disabled"
          ? { type: "disabled" }
          : { type: "enabled", budget_tokens: typeof t.budget_tokens === "number" ? t.budget_tokens : 0 }
        : undefined;
  const metadata: ParsedRequest["metadata"] =
    b.metadata && typeof b.metadata === "object" && typeof b.metadata.session_id === "string"
      ? { session_id: b.metadata.session_id }
      : undefined;
  const maxTokens = typeof b.max_tokens === "number" ? b.max_tokens : typeof b.max_completion_tokens === "number" ? b.max_completion_tokens : undefined;
  return {
    model: typeof b.model === "string" ? b.model : "",
    system,
    messages: Array.isArray(b.messages) ? b.messages : [],
    tools: Array.isArray(b.tools) ? b.tools : [],
    stream: typeof b.stream === "boolean" ? b.stream : undefined,
    thinking,
    maxTokens,
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * ACP prompt blocks for one user message. URL image sources must already be
 * downloaded into `images` (see `resolveImages`); one that is missing there
 * throws `ImageFetchError` instead of being dropped.
 */
export function toAcpBlocks(message: Message, images?: Map<string, ResolvedImage>): unknown[] {
  if (typeof message.content === "string") return [{ type: "text", text: message.content }];
  const out: unknown[] = [];
  for (const blk of message.content ?? []) {
    if (blk?.type === "text") out.push({ type: "text", text: blk.text });
    else if (blk?.type === "image" && blk.source?.type === "base64") {
      out.push({ type: "image", mimeType: blk.source.media_type, data: blk.source.data });
    } else if (blk?.type === "image" && blk.source?.type === "url") {
      const img = images?.get(blk.source.url);
      if (!img) throw new ImageFetchError(blk.source.url, "image was not downloaded");
      out.push({ type: "image", mimeType: img.mimeType, data: img.data });
    }
  }
  return out.length ? out : [{ type: "text", text: "" }];
}

function textOf(content: string | ContentBlock[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c?.type === "text" ? c.text : "")).filter(Boolean).join("\n");
}

export function toolResultsOf(messages: Message[]): { id: string; text: string; isError: boolean }[] {
  const out: { id: string; text: string; isError: boolean }[] = [];
  for (const m of messages) {
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    for (const blk of m.content) {
      if (blk?.type === "tool_result") out.push({ id: blk.tool_use_id, text: textOf(blk.content), isError: !!blk.is_error });
    }
  }
  return out;
}

export function errorResponse(status: number, type: string, message: string, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ type: "error", error: { type, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

type Folded = { type: "text"; text: string } | { type: "thinking"; thinking: string } | { type: "tool_use"; id: string; name: string; input: unknown };

function mapStop(r: AcpStopReason): string {
  return r === "max_tokens" ? "max_tokens" : "end_turn";
}

function errMessage(e: unknown): string {
  return String((e as any)?.message ?? e);
}

function usageBody(u: TurnUsage | undefined) {
  return {
    input_tokens: u ? Math.max(0, u.inputTokens - u.cachedReadTokens) : 0,
    output_tokens: u?.outputTokens ?? 0,
    cache_read_input_tokens: u?.cachedReadTokens ?? 0,
    cache_creation_input_tokens: u?.cachedWriteTokens ?? 0,
  };
}

export function createStreamEncoder(opts: {
  model: string;
  thinking: boolean;
  internalTools: boolean;
  stream: boolean;
  onCancel?: () => void;
}): {
  events: TurnEvents;
  response(): Response;
} {
  const id = `msg_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const enc = new TextEncoder();
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = opts.stream
    ? new ReadableStream<Uint8Array>({
        start: (c) => void (ctrl = c),
        cancel: () => {
          // The client went away: nothing more can be written, and the turn
          // behind this stream must not keep running unobserved.
          ctrl = undefined;
          opts.onCancel?.();
        },
      })
    : undefined;

  const blocks: Folded[] = [];
  let index = -1;
  let open: "text" | "thinking" | undefined;
  let usage: TurnUsage | undefined;
  let sawToolUse = false;
  let done = false;
  let failure: string | undefined;

  const frame = (type: string, data: Record<string, unknown>) => {
    if (!ctrl) return;
    try {
      ctrl.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
    } catch {
      ctrl = undefined;
    }
  };
  const closeStream = () => {
    try {
      ctrl?.close();
    } catch {}
    ctrl = undefined;
  };

  const closeBlock = () => {
    if (!open) return;
    frame("content_block_stop", { index });
    open = undefined;
  };
  const openBlock = (kind: "text" | "thinking") => {
    if (open === kind) return;
    closeBlock();
    index++;
    open = kind;
    if (kind === "text") {
      blocks.push({ type: "text", text: "" });
      frame("content_block_start", { index, content_block: { type: "text", text: "" } });
    } else {
      blocks.push({ type: "thinking", thinking: "" });
      frame("content_block_start", { index, content_block: { type: "thinking", thinking: "" } });
    }
  };
  const writeThinking = (d: string) => {
    openBlock("thinking");
    (blocks[index] as { thinking: string }).thinking += d;
    frame("content_block_delta", { index, delta: { type: "thinking_delta", thinking: d } });
  };

  frame("message_start", {
    message: { id, type: "message", role: "assistant", model: opts.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  });

  const events: TurnEvents = {
    text(d) {
      if (done) return;
      openBlock("text");
      (blocks[index] as { text: string }).text += d;
      frame("content_block_delta", { index, delta: { type: "text_delta", text: d } });
    },
    thought(d) {
      if (done || !opts.thinking) return;
      writeThinking(d);
    },
    internalTool(line) {
      if (done || !opts.internalTools || !opts.thinking) return;
      closeBlock();
      writeThinking(line + "\n");
      closeBlock();
    },
    usage(u) {
      if (!done) usage = u;
    },
    toolUse(c: BridgeCall) {
      if (done) return;
      closeBlock();
      index++;
      sawToolUse = true;
      const json = JSON.stringify(c.input ?? {});
      blocks.push({ type: "tool_use", id: c.bridgeCallId, name: c.name, input: JSON.parse(json) });
      frame("content_block_start", { index, content_block: { type: "tool_use", id: c.bridgeCallId, name: c.name, input: {} } });
      frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json } });
      frame("content_block_stop", { index });
    },
    end(r) {
      if (done) return;
      closeBlock();
      done = true;
      const stop = sawToolUse ? "tool_use" : mapStop(r);
      stopReason = stop;
      frame("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: usageBody(usage) });
      frame("message_stop", {});
      closeStream();
    },
    error(e) {
      if (done) return;
      done = true;
      failure = errMessage(e);
      frame("error", { error: { type: "api_error", message: failure } });
      closeStream();
    },
  };
  let stopReason = "end_turn";

  return {
    events,
    response() {
      if (body) return new Response(body, { headers: SSE_HEADERS });
      if (failure !== undefined) return errorResponse(500, "api_error", failure);
      return Response.json({
        id,
        type: "message",
        role: "assistant",
        model: opts.model,
        content: blocks,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: usageBody(usage),
      });
    },
  };
}
