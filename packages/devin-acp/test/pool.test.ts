import { existsSync, mkdtempSync, mkdirSync, readFileSync, utimesSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeCall } from "../src/bridge.ts";
import { Pool, type PoolConfig, signalHandler, spawnDevin, sweepStaleWorkspaces } from "../src/pool.ts";
import { activeTurn, startTurn } from "../src/turn.ts";
import type { SessionMode } from "../src/types.ts";
import { buildUsage, recordUsage } from "../src/usage.ts";

// ---- helpers ----

const BINARY = fileURLToPath(new URL("./fixtures/fake-devin", import.meta.url));

function cfg(): PoolConfig {
  const stateDir = mkdtempSync(join(tmpdir(), "devin-acp-pool-"));
  mkdirSync(join(stateDir, "ws"), { recursive: true });
  return {
    binary: BINARY,
    stateDir,
    sandbox: true,
    sessionMode: "accept-edits" as SessionMode,
    maxLive: 2,
    idleMs: 600_000,
  };
}

/** Shared recorder: every acquire's onToolCall pushes here; reset per test. */
const toolCalls: BridgeCall[] = [];

function opts(_key?: string) {
  return {
    model: "adaptive",
    tools: [{ name: "echo", description: "", inputSchema: { type: "object" } }],
    onToolCall(c: BridgeCall): void {
      toolCalls.push(c);
    },
  };
}

const pools: Pool[] = [];

function poolWith(overrides: Partial<PoolConfig>): Pool {
  const p = new Pool({ ...cfg(), ...overrides });
  pools.push(p);
  return p;
}

let pool: Pool;

beforeAll(() => {
  // The pool spawns fake-devin inheriting our env; the fixture exits
  // immediately unless both variables are present.
  process.env.DEVIN_ACP_SCENARIO ??= JSON.stringify({ steps: [] });
  process.env.DEVIN_ACP_TRACE ??= join(mkdtempSync(join(tmpdir(), "devin-acp-trace-")), "trace.json");
});

beforeEach(() => {
  toolCalls.length = 0;
  pool = poolWith({});
});

afterEach(async () => {
  for (const p of pools.splice(0)) {
    await p.shutdown().catch(() => {});
  }
});

function isRunning(s: { client: unknown }): boolean {
  const child = (s.client as any).rpc.child;
  return child.exitCode === null && child.signalCode === null;
}

/** True while `pid` exists (signal 0 probes without delivering anything). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---- tests ----

describe("Pool", () => {
  it("spawns detached with sandbox before acp", async () => {
    const p = spawnDevin(cfg(), ["--model", "adaptive"]);
    expect(p.spawnargs.slice(1)).toEqual(["--sandbox", "acp", "--process-model", "in-process", "--model", "adaptive"]);
    expect((p as any).spawnfile).toBe(cfg().binary);
    p.kill("SIGKILL");
  });

  it("reuses the session for the same key", async () => {
    const a = await pool.acquire("k", opts());
    const b = await pool.acquire("k", opts());
    expect(b.sessionId).toBe(a.sessionId);
  });

  it("evicts a session whose child died and returns a fresh one on acquire", async () => {
    const a = await pool.acquire("dead", opts());
    const oldPid = (a.client as any).rpc.child.pid as number;
    process.kill(oldPid, "SIGKILL");
    await waitFor(() => !a.client.alive);
    const b = await pool.acquire("dead", opts());
    const newPid = (b.client as any).rpc.child.pid as number;
    expect(b).not.toBe(a);
    expect(b.cwd).not.toBe(a.cwd);
    expect(newPid).not.toBe(oldPid);
    expect(b.client.alive).toBe(true);
    expect(pool.live).toBe(1);
    expect(existsSync(a.cwd)).toBe(false);
    const refused = await new Promise<boolean>((resolve) => {
      const sock = net.connect(a.bridge.port, "127.0.0.1");
      sock.once("connect", () => {
        sock.destroy();
        resolve(false);
      });
      sock.once("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it("forgets the usage entry when replacing a dead session", async () => {
    const a = await pool.acquire("usage-dead", opts());
    recordUsage("usage-dead", { used: 5, size: 10 });
    process.kill((a.client as any).rpc.child.pid, "SIGKILL");
    await waitFor(() => !a.client.alive);
    await pool.acquire("usage-dead", opts());
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true }) as any });
    expect(u.windows).toEqual([]);
  });

  it("evict with a stale expected session is a no-op", async () => {
    const a = await pool.acquire("stale", opts());
    const other = { ...a } as typeof a;
    await pool.evict("stale", other);
    expect(pool.live).toBe(1);
    expect(a.client.alive).toBe(true);
    expect(await pool.has("stale")).toBe(true);
    await pool.evict("stale", a);
    expect(pool.live).toBe(0);
  });

  it("evicts LRU beyond maxLive", async () => {
    await pool.acquire("a", opts());
    await pool.acquire("b", opts());
    await pool.acquire("c", opts());
    expect(pool.live).toBe(2);
    expect(await pool.has("a")).toBe(false);
  });

  it("never evicts a busy session for maxLive", async () => {
    const a = await pool.acquire("a", opts());
    a.busy = true;
    await pool.acquire("b", opts());
    await pool.acquire("c", opts());
    expect(await pool.has("a")).toBe(true);
    expect(await pool.has("b")).toBe(false);
    expect(pool.live).toBe(2);
  });

  it("lets the cap be exceeded when every other session is busy", async () => {
    const a = await pool.acquire("a", opts());
    const b = await pool.acquire("b", opts());
    a.busy = true;
    b.busy = true;
    await pool.acquire("c", opts());
    expect(pool.live).toBe(3);
    b.busy = false;
    pool.sweep();
    expect(pool.live).toBe(2);
    expect(await pool.has("b")).toBe(false);
  });

  it("does not idle-evict a parked session", async () => {
    const s = await pool.acquire("k", opts());
    s.parkedAt = Date.now();
    pool.sweep(Date.now() + 60_000);
    expect(await pool.has("k")).toBe(true);
  });

  it("evicts an all-parked pool by oldest park and closes its pending MCP call", async () => {
    const p = poolWith({ maxLive: 1 });
    const a = await p.acquire("a", opts());
    a.parkedAt = 1_000;

    // Open a raw MCP socket to a's bridge and leave a tools/call pending, so
    // eviction observably closes the in-flight call's transport.
    const sock = net.connect(a.bridge.port, "127.0.0.1");
    const closed = new Promise<void>((resolve) => {
      sock.on("close", () => resolve());
      sock.on("error", () => {});
      sock.on("data", () => {}); // keep the socket flowing; bun defers destroy of paused sockets
    });
    await new Promise<void>((resolve) => sock.on("connect", () => resolve()));
    sock.write(JSON.stringify({ magpie_bridge_token: a.bridge.token }) + "\n");
    sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    sock.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } }) + "\n",
    );
    await waitFor(() => toolCalls.length === 1);

    // maxLive is 1 and `a` is the only candidate, so acquiring `b` must evict
    // `a` right here inside acquire — the sweep below is then a no-op.
    const b = await p.acquire("b", opts());
    b.parkedAt = 2_000;
    p.sweep(3_000);

    expect(await p.has("a")).toBe(false);
    expect(await p.has("b")).toBe(true);
    await closed;
    expect(sock.destroyed).toBe(true);
  });

  it("kills the whole process group and removes the cwd on evict", async () => {
    const s = await pool.acquire("k", opts());
    const cwd = s.cwd;
    await pool.evict("k");
    expect(existsSync(cwd)).toBe(false);
    await waitFor(() => !isRunning(s));
    expect(isRunning(s)).toBe(false);
  });

  it("kills the process group synchronously before any await in evict", async () => {
    const s = await pool.acquire("sync", opts());
    const pid = (s.client as any).rpc.child.pid as number;
    const order: string[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation(((p: number, sig?: string) => {
      order.push(`kill ${p} ${sig}`);
      return true;
    }) as never);
    const stop = vi.spyOn(s.bridge, "stop").mockImplementation(async () => {
      order.push("bridge.stop");
    });
    try {
      const pending = pool.evict("sync");
      // Nothing awaited yet: the group kill must already have happened.
      expect(order[0]).toBe(`kill ${-pid} SIGKILL`);
      await pending;
      expect(order.indexOf("bridge.stop")).toBeGreaterThan(0);
    } finally {
      kill.mockRestore();
      stop.mockRestore();
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  });

  it("killAllSync kills every live group without awaiting", async () => {
    const s = await pool.acquire("all", opts());
    pool.killAllSync();
    await waitFor(() => !isRunning(s));
  });

  it("signal handler kills groups, removes itself and re-raises the signal", async () => {
    const s = await pool.acquire("sig", opts());
    const pid = (s.client as any).rpc.child.pid as number;
    const calls: Array<[number, unknown]> = [];
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation(((p: number, sig?: string) => {
      calls.push([p, sig]);
      if (p === process.pid) return true;
      return realKill(p, sig as never);
    }) as never);
    const before = process.listenerCount("SIGUSR2");
    const h = signalHandler("SIGUSR2");
    process.on("SIGUSR2", h);
    try {
      h();
      expect(calls[0]).toEqual([-pid, "SIGKILL"]);
      expect(calls.at(-1)).toEqual([process.pid, "SIGUSR2"]);
      expect(process.listenerCount("SIGUSR2")).toBe(before);
    } finally {
      process.removeListener("SIGUSR2", h);
      kill.mockRestore();
    }
    await waitFor(() => !isRunning(s));
  });

  it("removes workspace entries older than 24h at startup", async () => {
    const c = cfg();
    const ws = join(c.stateDir, "ws");
    const old = join(ws, "s-old");
    const fresh = join(ws, "s-fresh");
    mkdirSync(old);
    mkdirSync(fresh);
    const past = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(old, past, past);
    const p = poolWith(c);
    const s = await p.acquire("k", opts());
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(s.cwd)).toBe(true);
  });

  it("sweepStaleWorkspaces keeps protected and young entries", async () => {
    const ws = join(cfg().stateDir, "ws");
    for (const n of ["a", "b", "c"]) mkdirSync(join(ws, n));
    const removed = await sweepStaleWorkspaces(ws, {
      now: Date.now() + 2 * 24 * 60 * 60 * 1000,
      keep: new Set([join(ws, "b")]),
    });
    expect(removed.sort()).toEqual([join(ws, "a"), join(ws, "c")]);
    expect(existsSync(join(ws, "b"))).toBe(true);
    expect(await sweepStaleWorkspaces(join(ws, "missing"))).toEqual([]);
  });

  it("passes the bridge token in the MCP server env, never in argv", async () => {
    const s = await pool.acquire("tok", opts());
    const trace = JSON.parse(readFileSync(process.env.DEVIN_ACP_TRACE!, "utf8"));
    const servers = trace.mcpServers as Array<{ args: string[]; env: Array<{ name: string; value: string }> }>;
    expect(servers).toHaveLength(1);
    expect(servers[0].args.join(" ")).not.toContain(s.bridge.token);
    expect(servers[0].env).toEqual([{ name: "MAGPIE_BRIDGE_TOKEN", value: s.bridge.token }]);
  });

  it("answers permission requests with the first allow option", async () => {
    const s = await pool.acquire("k", opts());
    const handler = s.client["permissionHandler"] as unknown as (req: unknown) => Promise<unknown>;
    const out = await handler({
      sessionId: s.sessionId,
      toolCall: {},
      options: [
        { optionId: "no", kind: "reject_once" },
        { optionId: "yes", kind: "allow_once" },
      ],
    });
    // Flat PermissionOutcome — the AcpClient adds the wire envelope itself.
    expect(out).toEqual({ outcome: "selected", optionId: "yes" });
  });

  it("kills the whole process group when the child dies during init", async () => {
    const dir = mkdtempSync(join(tmpdir(), "devin-acp-crash-"));
    const trace = join(dir, "trace.json");
    const prevScenario = process.env.DEVIN_ACP_SCENARIO;
    const prevTrace = process.env.DEVIN_ACP_TRACE;
    process.env.DEVIN_ACP_SCENARIO = JSON.stringify({ steps: [], crashOnInit: true });
    process.env.DEVIN_ACP_TRACE = trace;
    try {
      await expect(pool.acquire("crash", opts())).rejects.toThrow();
    } finally {
      process.env.DEVIN_ACP_SCENARIO = prevScenario;
      process.env.DEVIN_ACP_TRACE = prevTrace;
    }
    const grandchild = JSON.parse(readFileSync(trace, "utf8")).grandchildPid as number;
    expect(typeof grandchild).toBe("number");
    await waitFor(() => !pidAlive(grandchild));
    expect(pool.live).toBe(0);
  });

  it("settles a parked turn before tearing the session down on evict", async () => {
    const prev = process.env.DEVIN_ACP_SCENARIO;
    process.env.DEVIN_ACP_SCENARIO = JSON.stringify({ steps: [{ type: "toolCall", name: "echo", input: {} }] });
    let s;
    try {
      s = await pool.acquire("evict-parked", opts());
    } finally {
      process.env.DEVIN_ACP_SCENARIO = prev;
    }
    const noop = () => {};
    const t = startTurn(s, [{ type: "text", text: "hi" }], {
      text: noop,
      thought: noop,
      internalTool: noop,
      usage: noop,
      toolUse: noop,
      end: noop,
      error: noop,
    }, { batchMs: 10 });
    await t.done;
    expect(t.parked).toBe(true);
    expect(s.parkedAt).not.toBeNull();
    await pool.evict("evict-parked");
    expect(t.parked).toBe(false);
    expect(s.parkedAt).toBeNull();
    expect(t.pending.size).toBe(0);
    // The killed child rejects the prompt, which releases the session.
    await t.finished;
    expect(activeTurn(s)).toBeUndefined();
  });

  it("forgets the usage entry on evict and on shutdown", async () => {
    await pool.acquire("usage-evict", opts());
    recordUsage("usage-evict", { used: 7, size: 70 });
    await pool.evict("usage-evict");
    const signedIn = { readAuthStatus: async () => ({ signedIn: true }) as any };
    expect((await buildUsage(signedIn)).windows).toEqual([]);

    const p = poolWith({});
    await p.acquire("usage-shutdown", opts());
    recordUsage("usage-shutdown", { used: 8, size: 80 });
    await p.shutdown();
    expect((await buildUsage(signedIn)).windows).toEqual([]);
  });

  it("sweeps stale workspaces again on a later acquire", async () => {
    const c = cfg();
    const ws = join(c.stateDir, "ws");
    const p = poolWith(c);
    await p.acquire("first", opts());
    const later = join(ws, "s-later");
    mkdirSync(later);
    const past = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(later, past, past);
    await p.acquire("second", opts());
    expect(existsSync(later)).toBe(false);
  });
});
