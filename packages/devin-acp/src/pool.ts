import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient } from "./acp/client.ts";
import { AcpRpc } from "./acp/rpc.ts";
import { McpBridge, toolHashOf, type BridgeCall, type BridgeTool } from "./bridge.ts";
import type { PermissionOutcome, SessionMode } from "./types.ts";
import { forgetUsage } from "./usage.ts";

/** Locked constants: pool sizing, idle TTL, and the sweep cadence. */
export const IDLE_MS = 600_000;
export const MAX_LIVE = 8;
const SWEEP_INTERVAL_MS = 30_000;

const PROXY = fileURLToPath(new URL("../mcp-stdio-proxy.cjs", import.meta.url));

export type PoolConfig = {
  binary: string;
  stateDir: string;
  sandbox: boolean;
  sessionMode: SessionMode;
  maxLive: number;
  idleMs: number;
};

export type Session = {
  key: string;
  client: AcpClient;
  sessionId: string;
  cwd: string;
  model: string;
  mode: SessionMode;
  toolHash: string;
  historyHash: string;
  bridge: McpBridge;
  lastUsedAt: number;
  parkedAt: number | null;
  needsReplay?: boolean;
};

export type AcquireOpts = {
  model: string;
  tools: BridgeTool[];
  mode?: SessionMode;
  onToolCall: (c: BridgeCall) => void;
};

/**
 * Spawn the devin CLI detached so the whole process group can be SIGKILLed
 * by negative pid on teardown. `--sandbox` is a global flag and must precede
 * the `acp` subcommand; `--process-model in-process` is required so the ACP
 * server stays a direct child of this process instead of re-attaching to a
 * shared daemon.
 */
export function spawnDevin(cfg: PoolConfig, args: string[]): ChildProcess {
  const argv = [cfg.sandbox ? "--sandbox" : null, "acp", "--process-model", "in-process", ...args].filter(
    (a): a is string => a !== null,
  );
  return spawn(cfg.binary, argv, { detached: true, stdio: ["pipe", "pipe", "pipe"] });
}

// ---- module-level signal/cleanup plumbing ----

/**
 * Every live Pool instance registers here. Process signal handlers are
 * installed at most once per module (lazily on the first acquire) so a test
 * process never accumulates listeners; the shared sweep timer is unref'd so
 * it never keeps the process alive.
 */
const registeredPools = new Set<Pool>();

let sweepTimer: NodeJS.Timeout | null = null;
let signalsInstalled = false;

function ensureModuleCleanup(): void {
  if (!sweepTimer) {
    sweepTimer = setInterval(() => {
      for (const pool of registeredPools) pool.sweep();
    }, SWEEP_INTERVAL_MS);
    sweepTimer.unref();
  }
  if (!signalsInstalled) {
    signalsInstalled = true;
    const shutdownAll = (): void => {
      for (const pool of registeredPools) void pool.shutdown().catch(() => {});
    };
    process.on("exit", shutdownAll);
    process.on("SIGINT", shutdownAll);
    process.on("SIGTERM", shutdownAll);
  }
}

/**
 * Permission reply for the pool's sessions: pick the first option whose
 * `kind` starts with `allow` (ACP kinds: allow_once / allow_always), else
 * cancel. A permission request must never be silently allowed.
 */
async function permissionReply(request: {
  options: Array<{ optionId: string; kind: string }>;
}): Promise<PermissionOutcome> {
  for (const option of request.options ?? []) {
    if (typeof option?.kind === "string" && option.kind.startsWith("allow") && typeof option.optionId === "string") {
      return { outcome: "selected", optionId: option.optionId };
    }
  }
  return { outcome: "cancelled" };
}

/**
 * Process pool over `devin acp` sessions. Keyed reuse: `acquire` with a key
 * that already has a live session touches and returns it without comparing
 * model/tool hashes — the language model (T8) decides when to evict and
 * rebuild for a changed model or tool set.
 *
 * Teardown order on eviction: stop the MCP bridge first (closing pending
 * tool-call transports), then SIGKILL the whole detached process group, then
 * remove the session's private cwd workspace.
 */
export class Pool {
  private readonly cfg: PoolConfig;
  private readonly sessions = new Map<string, Session>();
  private shutdownPromise: Promise<void> | null = null;

  constructor(cfg: PoolConfig) {
    this.cfg = cfg;
    registeredPools.add(this);
  }

  /** Number of live sessions. */
  get live(): number {
    return this.sessions.size;
  }

  parkedCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.parkedAt !== null) count++;
    }
    return count;
  }

  touch(s: Session): void {
    s.lastUsedAt = Date.now();
  }

  async has(key: string): Promise<boolean> {
    return this.sessions.has(key);
  }

  async acquire(key: string, opts: AcquireOpts): Promise<Session> {
    if (this.shutdownPromise) throw new Error("pool is shut down");
    ensureModuleCleanup();

    const existing = this.sessions.get(key);
    if (existing) {
      if (existing.client.alive) {
        this.touch(existing);
        return existing;
      }
      await this.evict(key, existing);
      forgetUsage(key);
    }

    const wsDir = join(this.cfg.stateDir, "ws");
    await mkdir(wsDir, { recursive: true });
    const cwd = await mkdtemp(join(wsDir, "s-"));

    const bridge = await McpBridge.start({ tools: opts.tools });
    bridge.setOnCall(opts.onToolCall);

    const mode = opts.mode ?? this.cfg.sessionMode;
    const rpc = new AcpRpc({
      spawn: () =>
        spawnDevin(this.cfg, ["--model", opts.model]) as ChildProcessWithoutNullStreams,
    });
    const client = new AcpClient(rpc, { cwd });

    try {
      rpc.start();
      await client.init();
      client.setPermissionHandler(permissionReply as never);
      const { sessionId } = await client.newSession({
        mcpServers: [
          {
            name: bridge.serverName,
            command: process.execPath,
            args: [PROXY, String(bridge.port), bridge.token],
            env: [],
          },
        ],
        mode,
      });
      await client.setConfigOption(sessionId, "model", opts.model);

      const session: Session = {
        key,
        client,
        sessionId,
        cwd,
        model: opts.model,
        mode,
        toolHash: toolHashOf(opts.tools),
        historyHash: "",
        bridge,
        lastUsedAt: Date.now(),
        parkedAt: null,
      };
      this.sessions.set(key, session);
      this.enforceMaxLive(session);
      return session;
    } catch (err) {
      await bridge.stop().catch(() => {});
      await client.close().catch(() => {});
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Evict one session: bridge first (pending tools/call transports close
   * here), then the whole detached process group, then the workspace cwd.
   * Never throws — teardown continues past individual failures.
   */
  async evict(key: string, expected?: Session): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    if (expected && session !== expected) return;
    this.sessions.delete(key);

await session.bridge.stop().catch(() => {});
    // No `client.close()` here: the group SIGKILL is the teardown, and the
    // transport's exit handler rejects its own pending requests when the
    // child dies. close() would also null the child reference, which the
    // lifecycle contract needs intact for liveness inspection.
    this.killProcessGroup(session);
    await rm(session.cwd, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Idle eviction plus maxLive enforcement. `now` is injectable so tests can
   * advance the clock deterministically; parked sessions are never evicted
   * for idleness (a parked session holds an in-flight turn's state).
   */
  sweep(now: number = Date.now()): void {
    for (const [key, session] of [...this.sessions]) {
      if (session.parkedAt === null && now - session.lastUsedAt > this.cfg.idleMs) {
        void this.evict(key);
      }
    }
    this.enforceMaxLive(null);
  }

  /** Evict every session. Idempotent: concurrent calls share one teardown. */
  shutdown(): Promise<void> {
    this.shutdownPromise ??= (async () => {
      const keys = [...this.sessions.keys()];
      for (const key of keys) {
        await this.evict(key);
      }
      registeredPools.delete(this);
    })();
    return this.shutdownPromise;
  }

  private killProcessGroup(session: Session): void {
    const child = (session.client as unknown as { rpc: { child: ChildProcess | null } }).rpc.child;
    const pid = child?.pid;
    if (typeof pid === "number") {
      try {
        // Negative pid: the devin child was spawned detached, so it is its
        // own process-group leader and the kill reaches any children it
        // spawned (e.g. mcp proxies re-parented inside the group).
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone — or the group is; either way the goal is met
      }
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }

  /**
   * Enforce maxLive immediately (not just in the 30s sweep). Eviction order:
   * non-parked sessions by least-recently-used first; only when everything
   * left is parked, the earliest-parked session goes. The just-acquired
   * session is never a candidate.
   */
  private enforceMaxLive(protectedSession: Session | null): void {
    while (this.sessions.size > this.cfg.maxLive) {
      let candidates = [...this.sessions.values()].filter((s) => s !== protectedSession);
      if (candidates.length === 0) return;
      const unParked = candidates.filter((s) => s.parkedAt === null);
      let victim: Session;
      if (unParked.length > 0) {
        victim = unParked.reduce((a, b) => (a.lastUsedAt <= b.lastUsedAt ? a : b));
      } else {
        victim = candidates.reduce((a, b) => ((a.parkedAt ?? Infinity) <= (b.parkedAt ?? Infinity) ? a : b));
      }
      // Fire-and-forget inside the size loop: the key leaves the map
      // synchronously in evict() before its first await.
      void this.evict(victim.key);
    }
  }
}
