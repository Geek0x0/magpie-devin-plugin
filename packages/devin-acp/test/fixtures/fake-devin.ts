#!/usr/bin/env bun
/**
 * Scriptable test double for `devin acp`.
 *
 * Reads a JSON `Scenario` from `DEVIN_ACP_SCENARIO`, speaks newline-delimited
 * JSON-RPC 2.0 over stdio (no `Content-Length` framing), and appends one
 * trace event per occurrence to the file named by `DEVIN_ACP_TRACE` --
 * open/append/write/close per event, never buffered in memory until exit, so
 * a concurrently running test process can poll the trace file while this
 * fixture is still alive.
 *
 * Not a module used in-process: tests spawn the `test/fixtures/fake-devin`
 * shell wrapper, which execs this file with `bun`.
 *
 * Scenario `crashOnInit: true`: on `initialize`, spawn a long-lived
 * grandchild in this process group (its pid is written to the trace as
 * `grandchildPid`, like a team-MCP child), then exit with code 1 without
 * replying — a devin that dies during startup and leaves children behind.
 */
import { appendFileSync, closeSync, openSync, writeSync } from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

type Step =
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | { type: "toolCall"; name: string; input: unknown }
  | {
      type: "usage";
      used?: number;
      size?: number;
      input?: number;
      output?: number;
      cachedRead?: number;
      cachedWrite?: number;
    }
  | { type: "parallelToolCalls"; calls: Array<{ name: string; input: unknown; delayMs?: number }> }
  | { type: "cancel" };

type AcpStopReason = "end_turn" | "max_tokens" | "cancelled" | "refusal";

type Scenario = {
  models?: string[];
  images?: string[];
  steps: Step[];
  stopReason?: AcpStopReason;
  hold?: number;
  /** Optional `usage` object returned in the `session/prompt` result. */
  promptUsage?: Record<string, number>;
  /** Extra delay (ms) before replying to a prompt that was cancelled. */
  cancelHold?: number;
  /** Spawn a grandchild, record its pid, and exit(1) on `initialize`. */
  crashOnInit?: boolean;
};

type McpServerSpec = { name: string; command: string; args: string[] } & Record<string, unknown>;

const TRACE_PATH: string = process.env.DEVIN_ACP_TRACE ?? "";
if (!TRACE_PATH) {
  process.stderr.write("fake-devin: DEVIN_ACP_TRACE is required\n");
  process.exit(1);
}

const SCENARIO_RAW = process.env.DEVIN_ACP_SCENARIO;
if (!SCENARIO_RAW) {
  process.stderr.write("fake-devin: DEVIN_ACP_SCENARIO is required\n");
  process.exit(1);
}

let scenario: Scenario;
try {
  scenario = JSON.parse(SCENARIO_RAW) as Scenario;
} catch (err) {
  process.stderr.write(`fake-devin: invalid DEVIN_ACP_SCENARIO JSON: ${String(err)}\n`);
  process.exit(1);
}

// ---- trace: append-and-flush per event, never buffered in memory ----

type Trace = {
  argv: string[];
  notifications: Array<{ method: string; params: unknown }>;
  toolCalls: Array<{ name: string; input: unknown }>;
  cancels: Array<{ sessionId: string }>;
  configOptions: unknown[];
  prompts: unknown[];
};

function emptyTrace(): Trace {
  return { argv: process.argv.slice(2), notifications: [], toolCalls: [], cancels: [], configOptions: [], prompts: [] };
}

// Initialize the trace file synchronously before anything else runs, so a
// racing reader never sees a missing/empty file as a parse error.
{
  const fd = openSync(TRACE_PATH, "w");
  writeSync(fd, JSON.stringify(emptyTrace()));
  closeSync(fd);
}

function readTrace(): Trace {
  try {
    const fd = openSync(TRACE_PATH, "r");
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = require("node:fs").readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    closeSync(fd);
    const text = Buffer.concat(chunks).toString("utf8");
    return text.trim().length > 0 ? (JSON.parse(text) as Trace) : emptyTrace();
  } catch {
    return emptyTrace();
  }
}

function writeTraceEvent(mutate: (t: Trace) => void): void {
  const t = readTrace();
  mutate(t);
  const fd = openSync(TRACE_PATH, "w");
  try {
    writeSync(fd, JSON.stringify(t));
  } finally {
    closeSync(fd);
  }
}

// ---- stdio JSON-RPC ----

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id: unknown, result: unknown): void {
  write({ jsonrpc: "2.0", id, result: result ?? null });
}

function replyError(id: unknown, code: number, message: string, data?: unknown): void {
  write({ jsonrpc: "2.0", id, error: { code, message, data } });
}

function notify(method: string, params: unknown): void {
  write({ jsonrpc: "2.0", method, params });
  writeTraceEvent((t) => t.notifications.push({ method, params }));
}

// ---- session state ----

type Session = { sessionId: string; cwd: string; mcpServers: McpServerSpec[]; cancelled: boolean; inFlight?: number };
const sessions = new Map<string, Session>();
let nextSessionId = 1;

const modelOptions = scenario.models && scenario.models.length > 0 ? scenario.models : ["adaptive"];
const imageCapableModels = new Set(scenario.images ?? []);

function buildConfigOptions(currentModel: string): unknown[] {
  return [
    {
      id: "mode",
      category: "mode",
      name: "Mode",
      type: "select",
      currentValue: "accept-edits",
      options: [
        { value: "accept-edits", name: "Code" },
        { value: "smart", name: "Smart" },
      ],
    },
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: currentModel,
      options: modelOptions.map((value) => ({
        value,
        name: value,
        _meta: { "cognition.ai/supportsImages": imageCapableModels.has(value) },
      })),
    },
    {
      id: "thought_level",
      category: "thought_level",
      name: "Thought Level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

// ---- MCP client (speaks to the mcpServers[0]-spawned child over stdio) ----

type McpClient = {
  call(name: string, args: unknown): Promise<{ text: string; isError: boolean }>;
  close(): void;
};

function spawnMcpClient(spec: McpServerSpec): McpClient {
  // ACP passes stdio MCP env as [{name, value}] pairs on top of the agent's env.
  const extra = Object.fromEntries(
    (Array.isArray(spec.env) ? (spec.env as Array<{ name: string; value: string }>) : []).map((e) => [e.name, e.value]),
  );
  const child: ChildProcessWithoutNullStreams = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extra },
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (line.trim().length > 0) {
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(String(msg.error.message ?? "mcp error")));
            else p.resolve(msg.result);
          }
        } catch {
          // ignore malformed line
        }
      }
      idx = buf.indexOf("\n");
    }
  });
  child.on("exit", () => {
    for (const p of pending.values()) p.reject(new Error("mcp child exited"));
    pending.clear();
  });
  child.stderr.on("data", () => {});

  function send(method: string, params: unknown): Promise<any> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  return {
    async call(name, args) {
      await send("initialize", { protocolVersion: "2024-11-05" });
      await send("tools/list", {});
      const result = await send("tools/call", { name, arguments: args });
      const text = result?.content?.[0]?.text ?? "";
      return { text, isError: Boolean(result?.isError) };
    },
    close() {
      try {
        child.kill();
      } catch {
        // already gone
      }
    },
  };
}

// ---- request handlers ----

async function handlePrompt(id: unknown, params: any): Promise<void> {
  const sessionId = String(params?.sessionId ?? "");
  const session = sessions.get(sessionId);
  // Like real devin, a cancel only applies to the prompt in flight.
  if (session) session.cancelled = false;
  const overlapping = (session?.inFlight ?? 0) > 0;
  if (session) session.inFlight = (session.inFlight ?? 0) + 1;
  writeTraceEvent((t) => {
    t.prompts.push(params);
    // A prompt sent while an earlier one on the same session has not yet
    // replied: real devin would interleave the two turns.
    if (overlapping) (t as Trace & { overlaps?: number }).overlaps = ((t as Trace & { overlaps?: number }).overlaps ?? 0) + 1;
  });

  let mcpClient = null as McpClient | null;
  const getMcpClient = (): McpClient | null => {
    if (mcpClient) return mcpClient;
    const spec = session?.mcpServers?.[0];
    if (!spec) return null;
    mcpClient = spawnMcpClient(spec);
    return mcpClient;
  };

  let mcpErrored = false;
  try {
    for (const step of scenario.steps) {
      if (session?.cancelled) break;
      if (step.type === "text") {
        notify("session/update", {
          sessionId,
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: step.text },
        });
      } else if (step.type === "thought") {
        notify("session/update", {
          sessionId,
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: step.text },
        });
      } else if (step.type === "toolCall") {
        const toolCallId = `tool-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        writeTraceEvent((t) => t.toolCalls.push({ name: step.name, input: step.input }));
        notify("session/update", {
          sessionId,
          sessionUpdate: "tool_call",
          toolCallId,
          title: step.name,
          kind: "other",
          rawInput: step.input,
        });
        const client = getMcpClient();
        let contentText = "";
        if (client) {
          // A rejection here (MCP JSON-RPC error, or the child dying) must
          // answer the pending session/prompt with a JSON-RPC error instead
          // of letting it escape as an unhandled rejection or hanging the
          // client forever. A deliberately unresponsive bridge (no message
          // at all) is a different case -- that await simply never resolves
          // and this step, and the whole prompt, correctly keeps waiting.
          let result: { text: string; isError: boolean };
          try {
            result = await client.call(step.name, step.input);
          } catch (err) {
            mcpErrored = true;
            replyError(id, -32603, `mcp tool call failed: ${String((err as Error)?.message ?? err)}`);
            return;
          }
          contentText = result.text;
        }
        notify("session/update", {
          sessionId,
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: contentText } }],
        });
      } else if (step.type === "parallelToolCalls") {
        // Issue every call concurrently (each after its own delay) and wait
        // for all of them, like an agent that runs tools in parallel.
        const client = getMcpClient();
        if (client) {
          try {
            await Promise.all(
              step.calls.map(async (c) => {
                if (c.delayMs) await new Promise((r) => setTimeout(r, c.delayMs));
                writeTraceEvent((t) => t.toolCalls.push({ name: c.name, input: c.input }));
                return client.call(c.name, c.input);
              }),
            );
          } catch (err) {
            mcpErrored = true;
            replyError(id, -32603, `mcp tool call failed: ${String((err as Error)?.message ?? err)}`);
            return;
          }
        }
      } else if (step.type === "usage") {
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: step.used ?? 0,
            size: step.size ?? 200000,
            _meta: {
              "cognition.ai/inputTokens": step.input ?? 0,
              "cognition.ai/outputTokens": step.output ?? 0,
              "cognition.ai/cachedReadTokens": step.cachedRead ?? 0,
              "cognition.ai/cachedWriteTokens": step.cachedWrite ?? 0,
            },
          },
        });
      } else if (step.type === "cancel") {
        if (session) session.cancelled = true;
        break;
      }
    }

    if (scenario.hold && scenario.hold > 0) {
      await new Promise((resolve) => setTimeout(resolve, scenario.hold));
    }

    if (mcpErrored) return;
    if (session?.cancelled && scenario.cancelHold && scenario.cancelHold > 0) {
      await new Promise((resolve) => setTimeout(resolve, scenario.cancelHold));
    }
    const stopReason: AcpStopReason = session?.cancelled ? "cancelled" : scenario.stopReason ?? "end_turn";
    reply(id, scenario.promptUsage ? { stopReason, usage: scenario.promptUsage } : { stopReason });
  } finally {
    if (session) session.inFlight = Math.max(0, (session.inFlight ?? 1) - 1);
    mcpClient?.close();
  }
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
  const method = message.method;

  if (!hasId) {
    // notification from the client
    if (method === "session/cancel") {
      const sessionId = String(message.params?.sessionId ?? "");
      const session = sessions.get(sessionId);
      if (session) session.cancelled = true;
      writeTraceEvent((t) => t.cancels.push({ sessionId }));
    }
    return;
  }

  if (method === "initialize") {
    if (scenario.crashOnInit) {
      const grandchild = spawn("sleep", ["60"], { stdio: "ignore" });
      writeTraceEvent((t) => {
        (t as Trace & { grandchildPid?: number }).grandchildPid = grandchild.pid;
      });
      process.exit(1);
    }
    reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? 1,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: "fake-devin", version: "0.0.0" },
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = `session-${nextSessionId++}`;
    const mcpServers = Array.isArray(message.params?.mcpServers) ? message.params.mcpServers : [];
    sessions.set(sessionId, { sessionId, cwd: String(message.params?.cwd ?? ""), mcpServers, cancelled: false });
    writeTraceEvent((t) => {
      (t as Trace & { mcpServers?: unknown[] }).mcpServers = mcpServers;
    });
    const configOptions = buildConfigOptions(modelOptions[0]);
    writeTraceEvent((t) => t.configOptions.push(configOptions));
    reply(message.id, {
      sessionId,
      modes: {
        currentModeId: "accept-edits",
        availableModes: [
          { id: "accept-edits", name: "Code" },
          { id: "smart", name: "Smart" },
        ],
      },
      configOptions,
    });
    return;
  }

  if (method === "session/set_config_option") {
    const value = message.params?.value;
    const configId = message.params?.configId;
    if (configId === "model" && !modelOptions.includes(value)) {
      replyError(message.id, -32602, `unknown model: ${String(value)}`);
      return;
    }
    const configOptions = buildConfigOptions(configId === "model" ? value : modelOptions[0]);
    writeTraceEvent((t) => t.configOptions.push(configOptions));
    reply(message.id, { configOptions });
    return;
  }

  if (method === "session/prompt") {
    await handlePrompt(message.id, message.params);
    return;
  }

  replyError(message.id, -32601, `method not found: ${method}`);
}

// ---- stdin line reader ----

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  stdinBuf += chunk;
  let idx = stdinBuf.indexOf("\n");
  while (idx !== -1) {
    const line = stdinBuf.slice(0, idx).replace(/\r$/, "");
    stdinBuf = stdinBuf.slice(idx + 1);
    void handleLine(line);
    idx = stdinBuf.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
