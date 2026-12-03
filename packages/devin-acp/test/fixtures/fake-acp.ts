/**
 * Test-only stand-in for `devin acp`.
 *
 * Speaks newline-delimited JSON-RPC 2.0: one JSON object per stdin line, one
 * JSON object per stdout line, no `Content-Length` framing. This file is a
 * script, not a module used in-process; tests spawn it with
 * `node --experimental-strip-types`.
 *
 * Extensibility: add a method to `cases` to teach the fake server a new
 * scenario (Task 3+ adds initialize/session/prompt cases here).
 */
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

type Params = Record<string, any> | undefined;

type Ctx = {
  /** Reply to the current client request with a successful result. */
  reply(result: unknown): void;
  /** Reply to the current client request with a JSON-RPC error. */
  replyError(code: number, message: string, data?: unknown): void;
  /** Send a server -> client notification (no id). */
  notify(method: string, params?: unknown): void;
  /** Send a server -> client request and resolve with the client's result. */
  request(method: string, params: unknown): Promise<unknown>;
  /** Write raw text to stderr (used for exit-message assertions). */
  stderr(text: string): void;
  /** Exit the fake server immediately with the given code. */
  exit(code: number): void;
};

type CaseHandler = (params: Params, ctx: Ctx) => void | Promise<void>;

type PromptStep =
  | { type: "update"; update: Record<string, unknown> }
  | { type: "notify"; method?: string; params?: unknown }
  | { type: "permission"; params: Record<string, unknown> }
  | { type: "delay"; ms: number };

/**
 * Scripted `session/prompt` behaviour for the ACP client tests: the test
 * configures the steps up front, then the fake replays them while the client's
 * `session/prompt` request is in flight.
 */
let promptScript: PromptStep[] = [];
let promptStopReason = "end_turn";
let promptUsage: unknown;
let nextSessionId = "session-1";

const cases: Record<string, CaseHandler> = {
  initialize: (params, ctx) => {
    ctx.reply({
      protocolVersion: params?.protocolVersion ?? 1,
      agentCapabilities: {},
      agentInfo: { name: "fake-acp", version: "0.0.0" },
    });
  },

  echo: (params, ctx) => {
    ctx.reply(params ?? null);
  },

  fail: (_params, ctx) => {
    ctx.replyError(-32000, "fake failure", { reason: "test" });
  },

  /** Emits one notification before replying, to exercise notification routing. */
  notifyThenReply: (params, ctx) => {
    ctx.notify("session/update", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: params?.text ?? "hello" },
    });
    ctx.reply({ ok: true });
  },

  /** Asks the client a question and echoes its answer back in the result. */
  askClient: async (params, ctx) => {
    const answer = await ctx.request("session/request_permission", params ?? {});
    ctx.reply({ answer });
  },

  /** Like `askClient`, but the client handler is expected to return undefined. */
  askClientNoop: async (_params, ctx) => {
    const answer = await ctx.request("test/noop", {});
    ctx.reply({ answer });
  },

  /** Never replies; used for timeout / pending-request tests. */
  hang: () => {},

  /** Writes to stderr then exits, to exercise exit rejection. */
  crash: (params, ctx) => {
    ctx.stderr(String(params?.message ?? "fake-acp: simulated crash"));
    ctx.exit(typeof params?.code === "number" ? params.code : 3);
  },

  /**
   * Writes a large stderr buffer immediately before exiting, so the tail can
   * only be observed after stdio drains (`close`, not `exit`).
   */
  crashLarge: (params, ctx) => {
    const size = typeof params?.size === "number" ? params.size : 20_000;
    const marker = String(params?.marker ?? "END-OF-STDERR");
    ctx.stderr(`${"x".repeat(size)}${marker}`);
    ctx.exit(typeof params?.code === "number" ? params.code : 7);
  },

  /** Writes to stderr but still replies, to exercise the stderr ring buffer. */
  stderrOnly: (params, ctx) => {
    ctx.stderr(String(params?.text ?? ""));
    ctx.reply({ ok: true });
  },

  /** Returns every client notification received so far. */
  getNotifications: (_params, ctx) => {
    ctx.reply({ notifications: receivedNotifications });
  },

  /** Returns every client request received so far. */
  getRequests: (_params, ctx) => {
    ctx.reply({ requests: receivedRequests });
  },

  /** Configures the scripted `session/prompt` response used by ACP client tests. */
  configure: (params, ctx) => {
    if (Array.isArray(params?.script)) promptScript = params.script as PromptStep[];
    if (typeof params?.stopReason === "string") promptStopReason = params.stopReason;
    if (params?.usage !== undefined) promptUsage = params.usage;
    if (typeof params?.sessionId === "string") nextSessionId = params.sessionId;
    ctx.reply({ ok: true });
  },

  /** `session/new` for the ACP client tests. */
  "session/new": (_params, ctx) => {
    ctx.reply({
      sessionId: nextSessionId,
      modes: {
        currentModeId: "accept-edits",
        availableModes: [
          { id: "accept-edits", name: "Code" },
          { id: "smart", name: "Smart" },
        ],
      },
      configOptions: [],
    });
  },

  /** `session/set_config_option` for the ACP client tests. */
  "session/set_config_option": (_params, ctx) => {
    ctx.reply({ configOptions: [] });
  },

  /** Replays the configured script, then returns the configured stopReason. */
  "session/prompt": async (params, ctx) => {
    const sessionId = String(params?.sessionId ?? "");
    for (const step of promptScript) {
      if (step.type === "update") {
        ctx.notify("session/update", { sessionId, update: step.update });
      } else if (step.type === "notify") {
        ctx.notify(step.method ?? "session/update", step.params);
      } else if (step.type === "delay") {
        await new Promise((resolve) => setTimeout(resolve, step.ms));
      } else {
        await ctx.request("session/request_permission", step.params);
      }
    }
    ctx.reply({
      stopReason: promptStopReason,
      ...(promptUsage !== undefined ? { usage: promptUsage } : {}),
    });
  },

  /** Asks the client to read a file and echoes its answer. */
  askReadFile: async (params, ctx) => {
    const method = typeof params?.method === "string" ? params.method : "fs/readTextFile";
    const { method: _ignored, ...readParams } = params ?? {};
    try {
      const answer = await ctx.request(method, readParams);
      ctx.reply({ answer });
    } catch (err) {
      ctx.reply({ code: (err as Error & { code?: number }).code });
    }
  },

  /** Asks the client to write a file; the client is expected to answer -32601. */
  askWriteFile: async (params, ctx) => {
    try {
      const answer = await ctx.request("fs/writeTextFile", params ?? {});
      ctx.reply({ answer });
    } catch (err) {
      ctx.reply({ code: (err as Error & { code?: number }).code });
    }
  },

  /** Asks the client an unsupported method; the client is expected to answer -32601. */
  askUnknown: async (_params, ctx) => {
    try {
      const answer = await ctx.request("session/unknown_method", {});
      ctx.reply({ answer });
    } catch (err) {
      ctx.reply({ code: (err as Error & { code?: number }).code });
    }
  },

  /** Resolves when a client notification with `params.method` arrives. */
  waitForNotification: async (params, ctx) => {
    const method = String(params?.method ?? "");
    const existing = receivedNotifications.find((entry) => entry.method === method);
    if (existing) {
      ctx.reply(existing);
      return;
    }
    const entry = await new Promise<Notification>((resolve) => {
      notificationWaiters.add({ method, resolve });
    });
    ctx.reply(entry);
  },
};

type Notification = { method: string; params: unknown };
type RequestRecord = { method: string; params: unknown };

let serverRequestId = 9000;
const pendingServerRequests = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
const receivedNotifications: Notification[] = [];
const receivedRequests: RequestRecord[] = [];
const notificationWaiters = new Set<{ method: string; resolve: (entry: Notification) => void }>();

function recordNotification(method: string, params: unknown): void {
  const entry: Notification = { method, params };
  receivedNotifications.push(entry);
  for (const waiter of [...notificationWaiters]) {
    if (waiter.method !== method) continue;
    notificationWaiters.delete(waiter);
    waiter.resolve(entry);
  }
}

function writeStderr(text: string): void {
  const data = Buffer.from(text.endsWith("\n") ? text : `${text}\n`);
  let offset = 0;
  while (offset < data.length) {
    offset += writeSync(2, data, offset);
  }
}

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function makeCtx(id: number | string): Ctx {
  return {
    reply: (result) => write({ jsonrpc: "2.0", id, result }),
    replyError: (code, message, data) => write({ jsonrpc: "2.0", id, error: { code, message, data } }),
    notify: (method, params) => write({ jsonrpc: "2.0", method, params }),
    request: (method, params) =>
      new Promise<unknown>((resolve, reject) => {
        const requestId = serverRequestId++;
        pendingServerRequests.set(requestId, { resolve, reject });
        write({ jsonrpc: "2.0", id: requestId, method, params });
      }),
    stderr: (text) => writeStderr(text),
    exit: (code) => process.exit(code),
  };
}

async function handleLine(line: string): Promise<void> {
  if (line.trim().length === 0) return;

  let message: any;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof message !== "object" || message === null) return;

  const hasId = message.id !== undefined && message.id !== null;

  // Response to a server -> client request. A response is any message with an
  // id and no method; a missing `result` resolves as undefined.
  if (hasId && message.method === undefined) {
    const pending = pendingServerRequests.get(Number(message.id));
    if (!pending) return;
    pendingServerRequests.delete(Number(message.id));
    if (Object.hasOwn(message, "error") && message.error) {
      const err = new Error(String(message.error.message ?? "client error")) as Error & { code?: number };
      err.code = message.error.code;
      pending.reject(err);
    } else {
      pending.resolve(message.result);
    }
    return;
  }

  // Client notification (no id), e.g. `session/cancel`.
  if (typeof message.method === "string" && !hasId) {
    recordNotification(message.method, message.params);
    return;
  }

  if (typeof message.method !== "string" || !hasId) return;

  receivedRequests.push({ method: message.method, params: message.params });

  const handler = cases[message.method];
  const ctx = makeCtx(message.id);
  if (!handler) {
    ctx.replyError(-32601, `Method not found: ${message.method}`);
    return;
  }

  try {
    await handler(message.params, ctx);
  } catch (err) {
    ctx.replyError(-32603, err instanceof Error ? err.message : String(err));
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  void handleLine(line);
});
rl.on("close", () => {
  process.exit(0);
});
