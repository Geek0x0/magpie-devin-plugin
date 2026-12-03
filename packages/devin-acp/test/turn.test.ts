import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeCall, BridgeTool } from "../src/bridge.ts";
import { Pool, type Session } from "../src/pool.ts";
import { activeTurn, queueFor, startTurn, TURN_ENDED, type TurnOpts, type TurnUsage } from "../src/turn.ts";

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
async function startWith(
  steps: unknown[],
  events: ReturnType<typeof recorder>,
  opts: TurnOpts = {},
  extra: Record<string, unknown> = {},
) {
  process.env.DEVIN_ACP_SCENARIO = JSON.stringify({ steps, ...extra });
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
      // Review fix F4: a batch still held when the prompt settles is failed
      // back and never emitted, so the prompt must outlive the batch window.
      { hold: 200 },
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

  it("delivers a tool call that arrives while the turn is parked", async () => {
    process.env.DEVIN_ACP_SCENARIO = JSON.stringify({
      steps: [
        {
          type: "parallelToolCalls",
          calls: [
            { name: "a", input: {} },
            { name: "b", input: {}, delayMs: 150 },
          ],
        },
        { type: "text", text: "after-both" },
      ],
    });
    ev = recorder();
    const session = await acquireSession();
    const t = startTurn(session, [{ type: "text", text: "hi" }], ev, { batchMs: 10 });
    await t.done;
    expect(ev.toolUses.map((c) => c.name)).toEqual(["a"]);
    expect(t.parked).toBe(true);
    await waitFor(() => t.pending.size === 2);
    // Let the late call's batch window pass while still parked.
    await sleep(60);
    expect(ev.toolUses.map((c) => c.name)).toEqual(["a"]);

    const second = recorder();
    const a = ev.toolUses[0].bridgeCallId;
    expect(t.resolveToolResult(a, "A", false, second)).toBe(true);
    await waitFor(() => second.ends.length === 1);
    expect(second.toolUses.map((c) => c.name)).toEqual(["b"]);
    expect(second.ends).toEqual(["end_turn"]);
    expect(t.parked).toBe(true);

    const third = recorder();
    expect(t.resolveToolResult(second.toolUses[0].bridgeCallId, "B", false, third)).toBe(true);
    await waitFor(() => third.ends.length === 1);
    expect(third.texts).toContain("after-both");
    expect(third.ends).toEqual(["end_turn"]);
    expect(ev.ends).toEqual(["end_turn"]);
    expect(t.pending.size).toBe(0);
    expect(trace().cancels).toEqual([]);
  });

  it("resolves a parked batch in one pass when a late call is held", async () => {
    process.env.DEVIN_ACP_SCENARIO = JSON.stringify({
      steps: [
        {
          type: "parallelToolCalls",
          calls: [
            { name: "a", input: {} },
            { name: "b", input: {} },
            { name: "c", input: {}, delayMs: 500 },
          ],
        },
        { type: "text", text: "after-all" },
      ],
    });
    ev = recorder();
    const session = await acquireSession();
    // Wide batch window so a and b always share it; c lands well after it.
    const t = startTurn(session, [{ type: "text", text: "hi" }], ev, { batchMs: 150 });
    await t.done;
    expect(ev.toolUses.map((c) => c.name).sort()).toEqual(["a", "b"]);
    await waitFor(() => t.pending.size === 3);
    await sleep(200);
    expect(ev.toolUses).toHaveLength(2);

    const second = recorder();
    const results = ev.toolUses.map((c) => ({ id: c.bridgeCallId, text: c.name, isError: false }));
    expect(t.resolveToolResults(results, second)).toBe(2);
    await sleep(100);
    expect(second.toolUses.map((c) => c.name)).toEqual(["c"]);
    expect(second.ends).toEqual(["end_turn"]);
    expect(t.parked).toBe(true);
    expect([...t.pending.values()].map((c) => c.name)).toEqual(["c"]);

    // An unknown id must not change park state.
    expect(t.resolveToolResults([{ id: "nope", text: "", isError: false }], recorder())).toBe(0);
    expect(t.parked).toBe(true);

    const third = recorder();
    expect(t.resolveToolResult(second.toolUses[0].bridgeCallId, "C", false, third)).toBe(true);
    await waitFor(() => third.ends.length === 1);
    expect(third.texts).toContain("after-all");
    expect(third.ends).toEqual(["end_turn"]);
    expect(third.toolUses).toEqual([]);
    expect(second.ends).toEqual(["end_turn"]);
    expect(second.toolUses).toHaveLength(1);
    expect(t.pending.size).toBe(0);
    expect(trace().cancels).toEqual([]);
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

  it("reports each usage update's raw values", async () => {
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

  it("does not subtract an earlier turn's usage from a later turn", async () => {
    const first = recorder();
    const t1 = await startWith([{ type: "usage", input: 5000, output: 181, used: 5181, size: 200000 }], first);
    await t1.done;
    await waitFor(() => first.ends.length === 1);
    const second = recorder();
    const t2 = startTurn(s, [{ type: "text", text: "again" }], second);
    await t2.done;
    expect(second.usages.at(-1)).toMatchObject({ inputTokens: 5000, outputTokens: 181, used: 5181 });
  });

  it("emits the prompt-result usage last so it wins over usage updates", async () => {
    const events = recorder();
    const t = await startWith(
      [
        { type: "usage", input: 1000, output: 10, used: 1010, size: 200000 },
        { type: "text", text: "done" },
      ],
      events,
      {},
      { promptUsage: { inputTokens: 1200, outputTokens: 55, cachedReadTokens: 300, cachedWriteTokens: 7 } },
    );
    await t.done;
    await waitFor(() => events.ends.length === 1);
    expect(events.usages).toHaveLength(2);
    expect(events.usages.at(-1)).toEqual({
      inputTokens: 1200,
      outputTokens: 55,
      cachedReadTokens: 300,
      cachedWriteTokens: 7,
      used: 1010,
      size: 200000,
    });
  });

  it("returns false for an unknown tool id", async () => {
    const t = await startWithOneTool();
    await t.done;
    expect(t.resolveToolResult("unknown", "", false)).toBe(false);
  });

  it("cancel with a held batch call clears every timer, fails the call and unparks", async () => {
    process.env.DEVIN_ACP_SCENARIO = JSON.stringify({
      steps: [
        {
          type: "parallelToolCalls",
          calls: [
            { name: "a", input: {} },
            { name: "b", input: {}, delayMs: 150 },
          ],
        },
      ],
    });
    ev = recorder();
    const session = await acquireSession();
    // A distinctive tool timeout identifies the turn's per-call timers.
    const TOOL_MS = 987_654;
    const armed = new Set<unknown>();
    const cleared = new Set<unknown>();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const h = realSet(fn, ms);
      if (ms === TOOL_MS) armed.add(h);
      return h;
    }) as never);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((h: unknown) => {
      cleared.add(h);
      return realClear(h as never);
    }) as never);
    const resolved: Array<[string, string, boolean]> = [];
    const realResolve = session.bridge.resolve.bind(session.bridge);
    session.bridge.resolve = (id, text, isError) => {
      resolved.push([id, text, isError]);
      return realResolve(id, text, isError);
    };
    try {
      const t = startTurn(session, [{ type: "text", text: "hi" }], ev, { batchMs: 10, toolTimeoutMs: TOOL_MS });
      await t.done;
      await waitFor(() => t.pending.size === 2);
      expect(armed.size).toBe(2);
      expect(t.parked).toBe(true);

      t.cancel();
      expect([...armed].every((h) => cleared.has(h))).toBe(true);
      expect(t.pending.size).toBe(0);
      expect(t.parked).toBe(false);
      expect(session.parkedAt).toBeNull();
      expect(resolved.map(([, text, isError]) => [text, isError])).toEqual([
        [TURN_ENDED, true],
        [TURN_ENDED, true],
      ]);
      expect(ev.toolUses.map((c) => c.name)).toEqual(["a"]);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it("answers a tools/call arriving after cancel with an error and never re-parks", async () => {
    const t = await startWithOneTool();
    await t.done;
    t.cancel();
    await t.finished;
    expect(activeTurn(s)).toBeUndefined();

    const sock = net.connect(s.bridge.port, "127.0.0.1");
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (d: string) => (buf += d));
    sock.on("error", () => {});
    await new Promise<void>((resolve) => sock.on("connect", () => resolve()));
    sock.write(JSON.stringify({ magpie_bridge_token: s.bridge.token }) + "\n");
    sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    sock.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } }) + "\n");
    await waitFor(() => buf.split("\n").some((l) => l.includes('"id":2')));
    const reply = JSON.parse(buf.split("\n").find((l) => l.includes('"id":2'))!);
    sock.destroy();
    expect(reply.result).toMatchObject({ isError: true, content: [{ type: "text", text: TURN_ENDED }] });
    expect(t.parked).toBe(false);
    expect(s.parkedAt).toBeNull();
    expect(t.pending.size).toBe(0);
  });

  it("emits no tool_use for a batch still held when the prompt settles", async () => {
    const events = recorder();
    // The auto-resolver answers the call at the bridge at once, so the prompt
    // returns well inside the 500ms batch window.
    const t = await startWith([{ type: "toolCall", name: "a", input: {} }, { type: "text", text: "fin" }], events, {
      batchMs: 500,
    });
    await t.done;
    await t.finished;
    await sleep(550);
    expect(events.toolUses).toEqual([]);
    expect(events.ends).toEqual(["end_turn"]);
    expect(t.parked).toBe(false);
    expect(s.parkedAt).toBeNull();
    expect(t.pending.size).toBe(0);
  });
});
