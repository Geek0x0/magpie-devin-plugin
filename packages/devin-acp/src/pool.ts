import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient } from "./acp/client.ts";
import { AcpRpc } from "./acp/rpc.ts";
import { McpBridge, toolHashOf, type BridgeCall, type BridgeTool } from "./bridge.ts";
import type { PermissionOutcome, SessionMode } from "./types.ts";
import { activeTurn } from "./turn.ts";
import { forgetUsage } from "./usage.ts";

/** Locked constants: pool sizing, idle TTL, and the sweep cadence. */
export const IDLE_MS = 600_000;
export const MAX_LIVE = 8;
const SWEEP_INTERVAL_MS = 30_000;
/** Workspace dirs older than this are leftovers of a crashed host. */
export const STALE_WS_MS = 24 * 60 * 60 * 1000;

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
  /** Set while a turn is running on this session; busy sessions are never evicted for capacity or idleness. */
  busy?: boolean;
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

/** Synchronously SIGKILL every live session's process group across all pools. */
export function killAllSync(): void {
  for (const pool of registeredPools) pool.killAllSync();
}

/**
 * Signal handler factory: kill every process group synchronously, drop this
 * listener, then re-raise the signal so the default termination still
 * happens — unless the host installed its own handler, which then decides.
 */
export function signalHandler(sig: NodeJS.Signals): () => void {
  const handler = (): void => {
    killAllSync();
    process.removeListener(sig, handler);
    if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
  };
  return handler;
}

function ensureModuleCleanup(): void {
  if (!sweepTimer) {
    sweepTimer = setInterval(() => {
      for (const pool of registeredPools) pool.sweep();
    }, SWEEP_INTERVAL_MS);
    sweepTimer.unref();
  }
  if (!signalsInstalled) {
    signalsInstalled = true;
    // `exit` listeners must be synchronous: anything awaited never runs.
    process.on("exit", killAllSync);
    process.on("SIGINT", signalHandler("SIGINT"));
    process.on("SIGTERM", signalHandler("SIGTERM"));
  }
}

/**
 * SIGKILL a detached devin child's whole process group, then the child
 * itself if it is somehow still alive. Never throws.
 */
function killGroup(child: ChildProcess | null | undefined): void {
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
 * Remove `ws/` entries older than `maxAgeMs` (by mtime), skipping `keep`.
 * Best effort: never throws.
 */
export async function sweepStaleWorkspaces(
  wsDir: string,
  opts: { now?: number; maxAgeMs?: number; keep?: Set<string> } = {},
): Promise<string[]> {
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? STALE_WS_MS;
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(wsDir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const path = join(wsDir, name);
    if (opts.keep?.has(path)) continue;
    try {
      const st = await stat(path);
      if (now - st.mtimeMs <= maxAge) continue;
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    } catch {
      // vanished or unreadable; skip
    }
  }
  return removed;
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
 * Teardown order on eviction: SIGKILL the whole detached process group
 * synchronously, then stop the MCP bridge (closing pending tool-call
 * transports), then remove the session's private cwd workspace.
 */
export class Pool {
  private readonly cfg: PoolConfig;
  private readonly sessions = new Map<string, Session>();
  private shutdownPromise: Promise<void> | null = null;
  private staleSweep: Promise<unknown> | null = null;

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
    }

    const wsDir = join(this.cfg.stateDir, "ws");
    await mkdir(wsDir, { recursive: true });
    if (!this.staleSweep) {
      // One sweep at a time; the field is cleared when it finishes so a
      // long-lived pool sweeps again on a later acquire.
      const sweep: Promise<unknown> = sweepStaleWorkspaces(wsDir, {
        keep: new Set([...this.sessions.values()].map((s) => s.cwd)),
      }).finally(() => {
        if (this.staleSweep === sweep) this.staleSweep = null;
      });
      this.staleSweep = sweep;
    }
    await this.staleSweep;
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
            // The token rides in env, never argv: argv is world-readable
            // through /proc/<pid>/cmdline.
            args: [PROXY, String(bridge.port)],
            env: [{ name: "MAGPIE_BRIDGE_TOKEN", value: bridge.token }],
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
      // Group-kill first: close() alone only SIGTERMs the direct child and
      // would leave its team-MCP grandchildren running.
      killGroup((rpc as unknown as { child: ChildProcess | null }).child);
      await bridge.stop().catch(() => {});
      await client.close().catch(() => {});
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Evict one session: the whole detached process group first (synchronously),
   * then the bridge (pending tools/call transports close here), then the
   * workspace cwd.
   * Never throws — teardown continues past individual failures.
   */
  async evict(key: string, expected?: Session): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    if (expected && session !== expected) return;
    this.sessions.delete(key);
    forgetUsage(key);
    // Settle the turn first so its timers, pending bridge calls and parked
    // marker go away before the process does.
    activeTurn(session)?.cancel();

    // Kill first and synchronously: a caller that never awaits (exit path,
    // fire-and-forget eviction) must still not leak the process group.
    // No `client.close()` here: the group SIGKILL is the teardown, and the
    // transport's exit handler rejects its own pending requests when the
    // child dies. close() would also null the child reference, which the
    // lifecycle contract needs intact for liveness inspection.
    this.killProcessGroup(session);
    await session.bridge.stop().catch(() => {});
    await rm(session.cwd, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Idle eviction plus maxLive enforcement. `now` is injectable so tests can
   * advance the clock deterministically; parked sessions are never evicted
   * for idleness (a parked session holds an in-flight turn's state).
   */
  sweep(now: number = Date.now()): void {
    for (const [key, session] of [...this.sessions]) {
      if (session.parkedAt === null && !session.busy && now - session.lastUsedAt > this.cfg.idleMs) {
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

  /** SIGKILL every session's process group without awaiting anything. */
  killAllSync(): void {
    for (const session of this.sessions.values()) this.killProcessGroup(session);
  }

  private killProcessGroup(session: Session): void {
    killGroup((session.client as unknown as { rpc: { child: ChildProcess | null } }).rpc.child);
  }

  /**
   * Enforce maxLive immediately (not just in the 30s sweep). Eviction order:
   * non-parked sessions by least-recently-used first; only when everything
   * left is parked, the earliest-parked session goes. The just-acquired
   * session and busy sessions (a live turn) are never candidates; when
   * nothing else is left the cap is exceeded until the next sweep.
   */
  private enforceMaxLive(protectedSession: Session | null): void {
    while (this.sessions.size > this.cfg.maxLive) {
      const candidates = [...this.sessions.values()].filter((s) => s !== protectedSession && !s.busy);
      if (candidates.length === 0) return;
      const unParked = candidates.filter((s) => s.parkedAt === null);
      let victim: Session;
      if (unParked.length > 0) {
        victim = unParked.reduce((a, b) => (a.lastUsedAt <= b.lastUsedAt ? a : b));
      } else {
        victim = candidates.reduce((a, b) => ((a.parkedAt ?? Infinity) <= (b.parkedAt ?? Infinity) ? a : b));
      }
      // Fire-and-forget inside the size loop is safe only because evict()
      // deletes the key from the map synchronously, before its first await:
      // the next iteration (and any concurrent acquire's enforceMaxLive)
      // already sees the smaller map, so no victim is picked twice. Keep
      // that delete synchronous if evict() ever changes.
      void this.evict(victim.key);
    }
  }
}
