import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step =
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | { type: "toolCall"; name: string; input: unknown }
  | { type: "cancel" };

type AcpStopReason = "end_turn" | "max_tokens" | "cancelled" | "refusal";

export type Scenario = {
  models?: string[];
  images?: string[];
  steps: Step[];
  stopReason?: AcpStopReason;
  hold?: number;
};

export type Trace = {
  argv: string[];
  notifications: Array<{ method: string; params: unknown }>;
  toolCalls: Array<{ name: string; input: unknown }>;
  cancels: Array<{ sessionId: string }>;
  configOptions: unknown[];
  prompts: unknown[];
};

export type FakeDevinHandle = {
  request(method: string, params: unknown): Promise<any>;
  notify(method: string, params: unknown): void;
  trace(): Trace;
  stop(): Promise<void>;
};

const WRAPPER_PATH = fileURLToPath(new URL("../fixtures/fake-devin", import.meta.url));

function emptyTrace(): Trace {
  return { argv: [], notifications: [], toolCalls: [], cancels: [], configOptions: [], prompts: [] };
}

/**
 * Spawns `test/fixtures/fake-devin` with a temp `DEVIN_ACP_SCENARIO` /
 * `DEVIN_ACP_TRACE`, and speaks newline-delimited ACP JSON-RPC over its
 * stdio. This is the only helper later runtime tests use to drive the fixture.
 */
export function runFakeDevin(scenario: Scenario, args: string[] = []): FakeDevinHandle {
  const dir = mkdtempSync(join(tmpdir(), "fake-devin-"));
  const tracePath = join(dir, "trace.json");

  const child: ChildProcessWithoutNullStreams = spawn(WRAPPER_PATH, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      DEVIN_ACP_SCENARIO: JSON.stringify(scenario),
      DEVIN_ACP_TRACE: tracePath,
    },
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
          const hasId = msg.id !== undefined && msg.id !== null;
          if (hasId && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) {
            const p = pending.get(Number(msg.id));
            if (p) {
              pending.delete(Number(msg.id));
              if (msg.error) {
                const err = new Error(String(msg.error.message ?? "fake-devin error")) as Error & { code?: number; data?: unknown };
                err.code = msg.error.code;
                err.data = msg.error.data;
                p.reject(err);
              } else {
                p.resolve(msg.result);
              }
            }
          }
          // server->client requests/notifications are not consumed by this
          // helper; tests that need them can extend this later.
        } catch {
          // ignore malformed line
        }
      }
      idx = buf.indexOf("\n");
    }
  });

  child.on("exit", () => {
    for (const p of pending.values()) p.reject(new Error("fake-devin exited"));
    pending.clear();
  });
  child.stderr.on("data", () => {});

  function request(method: string, params: unknown): Promise<any> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function notify(method: string, params: unknown): void {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  function trace(): Trace {
    try {
      const text = readFileSync(tracePath, "utf8");
      return text.trim().length > 0 ? (JSON.parse(text) as Trace) : emptyTrace();
    } catch {
      return emptyTrace();
    }
  }

  function stop(): Promise<void> {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
      try {
        child.kill("SIGKILL");
      } catch {
        resolve();
      }
    });
  }

  return { request, notify, trace, stop };
}
