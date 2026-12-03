import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BridgeCall, BridgeTool } from "../src/bridge.ts";
import { Pool, type Session } from "../src/pool.ts";
import { queueFor, startTurn, type TurnOpts, type TurnUsage } from "../src/turn.ts";

// ---- helpers ----

const BINARY = fileURLToPath(new URL("./fixtures/fake-devin", import.meta.url));

const echoTool: BridgeTool = { name: "echo", description: "", inputSchema: { type: "object" } };

function recorder() {
  const rec = {
    texts: [] as string[],
    thoughts: [] as string[],
    internalTools: [] as string[],
    usages: [] as TurnUsage[],
    toolUses: [] as BridgeCall[],
    ends: [] as string[],
    errors: [] as unknown[],
    text(d: string): void {
      rec.texts.push(d);
    },
    thought(d: string): void {
      rec.thoughts.push(d);
    },
    internalTool(line: string): void {
      rec.internalTools.push(line);
    },
    usage(u: TurnUsage): void {
      rec.usages.push(u);
    },
    toolUse(c: BridgeCall): void {
      rec.toolUses.push(c);
    },
    end(r: string): void {
      rec.ends.push(r);
    },
    error(e: unknown): void {
      rec.errors.push(e);
    },
  };
  return rec;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

type Trace = {
  argv: string[];
  notifications: Array<{ method: string; params: unknown }>;
  toolCalls: Array<{ name: string; input: unknown }>;
  cancels: Array<{ sessionId: string }>;
  configOptions: unknown[];
  prompts: unknown[];
};

function emptyTrace(): Trace {
  return { argv: [], notifications: [], toolCalls: [], cancels: [], configOptions: [], prompts: [] };
}

let pool: Pool;
let s: Session;
let ev: ReturnType<typeof recorder>;
let tracePath: string;

function trace(): Trace {
  try {
    return JSON.parse(readFileSync(tracePath, "utf8")) as Trace;
  } catch {
    return emptyTrace();
  }
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "devin-acp-turn-"));
  tracePath = join(dir, "trace.json");
  process.env.DEVIN_ACP_TRACE = tracePath;
  process.env.DEVIN_ACP_SCENARIO = JSON.stringify({ steps: [] });
  pool = new Pool({
    binary: BINARY,
    stateDir: dir,
    sandbox: true,
    sessionMode: "accept-edits",
    maxLive: 8,
    idleMs: 600_000,
  });
});

afterEach(async () => {
  await pool.shutdown().catch(() => {});
});

async function acquireSession(): Promise<Session> {
  s = await pool.acquire("k", {
    model: "adaptive",
    tools: [echoTool],
    onToolCall(): void {},
  });
  return s;
}

/**
 * Starts a turn over a scenario built from `steps`. Includes a test-only
 * auto-resolver: the fake executes scenario toolCall steps serially, so a
 * scenario with more than one toolCall only makes progress when each pending
 * bridge call is answered. Resolving directly at the bridge (bypassing
 * turn.resolveToolResult) leaves the turn parked, which is what the batching
 * test asserts.
 */
async function startWith(steps: unknown[], events: ReturnType<typeof recorder>, opts: TurnOpts = {}) {
  process.env.DEVIN_ACP_SCENARIO = JSON.stringify({ steps });
  ev = events;
  const session = await acquireSession();
  const t = startTurn(session, [{ type: "text", text: "hi" }], events, opts);
  const iv = setInterval(() => {
    for (const id of [...t.pending.keys()]) {
      if (session.bridge.resolve(id, "auto-ok", false)) t.pending.delete(id);
    }
  }, 1);
  if (typeof (iv as { unref?: () => void }).unref === "function") (iv as { unref: () => void }).unref();
  void t.done.then(
    () => clearInterval(iv),
    () => clearInterval(iv),
  );
  return t;
}

/** One tool call followed by trailing text; never auto-resolved, so the turn parks. */
async function startWithOneTool(opts: TurnOpts = {}) {
  process.env.DEVIN_ACP_SCENARIO = JSON.stringify({
    steps: [
      { type: "toolCall", name: "a", input: {} },
      { type: "text", text: "after-tool" },
    ],
  });
  ev = recorder();
  const session = await acquireSession();
  // batchMs defaults small so a short turnTimeoutMs cannot fire before parking.
  return startTurn(session, [{ type: "text", text: "hi" }], ev, { batchMs: 10, ...opts });
}

// ---- tests ----

describe("turn state machine", () => {
  it("emits tool_use after the batch window and ends the turn", async () => {
    const events = recorder();
    const t = await startWith(
      [
        { type: "toolCall", name: "a", input: {} },
        { type: "toolCall", name: "b", input: {} },
      ],
      events,
      { batchMs: 20 },
    );
    await t.done;
    expect(events.toolUses.map((x) => x.name)).toEqual(["a", "b"]);
    expect(events.ends).toEqual(["end_turn"]);
  });

  it("keeps the ACP turn alive while parked", async () => {
    const t = await startWithOneTool();
    await t.done;
    expect(t.parked).toBe(true);
    expect(trace().cancels).toEqual([]);
  });

  it("resumes the same turn when the tool result arrives", async () => {
    const t = await startWithOneTool();
    await t.done;
    expect(t.resolveToolResult([...t.pending.keys()][0], "ok", false)).toBe(true);
    await waitFor(() => ev.texts.includes("after-tool"));
    expect(ev.toolUses).toHaveLength(1);
    // Exactly one end per segment: "end_turn" at park time, then the prompt's
    // final stop reason on resume — no duplicate end for either segment.
    await waitFor(() => ev.ends.length === 2);
    expect(ev.ends).toEqual(["end_turn", "end_turn"]);
  });

  it("does not time out a parked turn", async () => {
    const t = await startWithOneTool({ turnTimeoutMs: 50 });
    await t.done;
    await sleep(200);
    expect(ev.errors).toEqual([]);
    expect(t.parked).toBe(true);
  });

  it("cancels and errors the call on tool timeout", async () => {
    const t = await startWithOneTool({ toolTimeoutMs: 50 });
    await t.done;
    await waitFor(() => trace().cancels.length === 1);
    expect(t.pending.size).toBe(0);
  });

  it("serializes concurrent requests on one session", async () => {
    const session = await acquireSession();
    const order: string[] = [];
    await Promise.all([
      queueFor(session, async () => {
        order.push("a1");
        await sleep(30);
        order.push("a2");
      }),
      queueFor(session, async () => {
        order.push("b");
      }),
    ]);
    expect(order).toEqual(["a1", "a2", "b"]);
  });

  it("aborts on signal", async () => {
    const ac = new AbortController();
    const t = await startWithOneTool({ signal: ac.signal });
    await t.done;
    ac.abort();
    await waitFor(() => trace().cancels.length === 1);
    expect(t.parked).toBe(false);
    expect(t.pending.size).toBe(0);
  });

  it("reports usage updates as cumulative deltas since turn start", async () => {
    const events = recorder();
    const t = await startWith(
      [
        { type: "usage", input: 1000, output: 0, used: 1000, size: 200000 },
        { type: "usage", input: 1300, output: 50, used: 1350, size: 200000 },
        { type: "text", text: "done" },
      ],
      events,
    );
    await t.done;
    await waitFor(() => events.ends.length === 1);
    expect(events.usages).toEqual([
      {
        inputTokens: 1000,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        used: 1000,
        size: 200000,
      },
      {
        inputTokens: 1300,
        outputTokens: 50,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        used: 1350,
        size: 200000,
      },
    ]);
  });

  it("returns false for an unknown tool id", async () => {
    const t = await startWithOneTool();
    await t.done;
    expect(t.resolveToolResult("unknown", "", false)).toBe(false);
  });
});
