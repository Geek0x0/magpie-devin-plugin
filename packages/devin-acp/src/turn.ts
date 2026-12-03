import type { AcpUsage } from "./acp/client.ts";
import type { BridgeCall } from "./bridge.ts";
import type { Session } from "./pool.ts";
import type { AcpStopReason } from "./types.ts";

/** Locked time constants (design §7.6). */
export const TURN_TIMEOUT = 300_000;
export const TOOL_TIMEOUT = 1_800_000;
export const TOOL_BATCH_MS = 60;

/** Bridge reply for any tool call that can no longer reach a client. */
export const TURN_ENDED = "turn ended";
/** Text of the response to a partial tool-result request while the turn stays parked. */
export const AWAITING_RESULTS = "(waiting for the remaining tool results)";

export type TurnUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  used: number;
  size: number;
};

export type TurnEvents = {
  text(d: string): void;
  thought(d: string): void;
  internalTool(line: string): void;
  usage(u: TurnUsage): void;
  toolUse(c: BridgeCall): void;
  end(r: AcpStopReason): void;
  error(e: unknown): void;
};

export type Turn = {
  readonly parked: boolean;
  pending: Map<string, BridgeCall>;
  resolveToolResult(id: string, text: string, isError: boolean, ev?: TurnEvents): boolean;
  /**
   * Resolve several results, then un-park/flush once. Returns how many ids
   * were pending. When delivered calls are still unanswered afterwards the
   * turn stays parked and `ev` receives a complete, immediate response.
   */
  resolveToolResults(results: Array<{ id: string; text: string; isError: boolean }>, ev?: TurnEvents): number;
  cancel(): void;
  done: Promise<void>;
  /** Resolves once the ACP `session/prompt` has actually returned (or failed). */
  finished: Promise<void>;
};

export type TurnOpts = {
  turnTimeoutMs?: number;
  toolTimeoutMs?: number;
  batchMs?: number;
  signal?: AbortSignal;
};

type UsageCounters = {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
};

type UsageUpdateMeta = UsageCounters & { used: number; size: number };

function metaOf(update: Record<string, unknown>): Record<string, unknown> {
  const meta = update._meta;
  return typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : {};
}

function numberAt(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Counters carried inside `usage_update._meta` as flat cognition.ai keys.
 * `inputTokens` is the full context of that model call and `outputTokens`
 * that call's output — not a running session total — so they are reported
 * as-is.
 */
function countersOf(update: Record<string, unknown>): UsageUpdateMeta {
  const meta = metaOf(update);
  return {
    inputTokens: numberAt(meta, "cognition.ai/inputTokens"),
    outputTokens: numberAt(meta, "cognition.ai/outputTokens"),
    cachedReadTokens: numberAt(meta, "cognition.ai/cachedReadTokens"),
    cachedWriteTokens: numberAt(meta, "cognition.ai/cachedWriteTokens"),
    used: numberAt(update, "used") || numberAt(meta, "used"),
    size: numberAt(update, "size") || numberAt(meta, "size"),
  };
}

/** Format one internal (non-bridged) tool call as a single display line, capped at 500 chars. */
function internalToolLine(update: Record<string, unknown>): string {
  const meta = metaOf(update);
  const metaName = meta["cognition.ai/toolName"];
  const name =
    typeof metaName === "string" && metaName.length > 0
      ? metaName
      : typeof update.title === "string" && update.title.length > 0
        ? update.title
        : typeof update.kind === "string"
          ? update.kind
          : "tool";
  const line = `${name} ${JSON.stringify(update.rawInput ?? {})}`;
  return line.length > 500 ? line.slice(0, 500) : line;
}

// ---- active-turn registry and per-session serialization ----

const activeTurns = new WeakMap<Session, Turn>();

/** The turn currently holding a session, if any. */
export function activeTurn(session: Session): Turn | undefined {
  return activeTurns.get(session);
}

const chains = new WeakMap<Session, Promise<unknown>>();

/**
 * Serialize concurrent requests on one session as a promise chain. Each call
 * appends to the chain and returns its own result; a rejection never breaks
 * the chain for later callers.
 */
export function queueFor<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(session) ?? Promise.resolve();
  const run: Promise<T> = prev.catch(() => {}).then(() => fn());
  chains.set(session, run);
  return run;
}

/**
 * One ACP `session/prompt` turn over a pooled session. The central trick of
 * the provider: when a bridged tool call arrives, the HTTP response ends with
 * a synthesized `tool_use` stop **while the ACP turn stays alive** — the turn
 * is "parked". The client's next request carrying the `tool_result` resolves
 * the bridge call and re-attaches its own event sink, and the same in-flight
 * turn continues streaming. Parking never sends `session/cancel`.
 *
 * Event wiring per segment:
 * - `end` fires once per segment: at park time (`end_turn`) for the parked
 *   segment, and with the prompt's final stop reason when the prompt returns.
 * - `done` resolves at the first segment end — i.e. the current HTTP response
 *   has everything it needs — not when the turn truly finishes.
 * - Turn timeout runs only while not parked and is reset by activity; a parked
 *   turn by design emits no updates, so timing it there would kill every
 *   long-running tool.
 */
export function startTurn(session: Session, prompt: unknown[], ev: TurnEvents, opts: TurnOpts = {}): Turn {
  const turnTimeoutMs = opts.turnTimeoutMs ?? TURN_TIMEOUT;
  const toolTimeoutMs = opts.toolTimeoutMs ?? TOOL_TIMEOUT;
  const batchMs = opts.batchMs ?? TOOL_BATCH_MS;

  let sink = ev;
  let parked = false;
  let settled = false;
  let segmentEnded = false;
  const pending = new Map<string, BridgeCall>();
  const batch: BridgeCall[] = [];
  const batchIds = new Set<string>();
  const toolTimers = new Map<string, NodeJS.Timeout>();
  let batchTimer: NodeJS.Timeout | null = null;
  let turnTimer: NodeJS.Timeout | null = null;
  let lastUsage: UsageUpdateMeta | null = null;

  let cancelled = false;
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  function endSegment(reason: AcpStopReason): void {
    if (segmentEnded) return;
    segmentEnded = true;
    try {
      sink.end(reason);
    } catch {}
    resolveDone();
  }

  function clearTurnTimer(): void {
    if (turnTimer !== null) {
      clearTimeout(turnTimer);
      turnTimer = null;
    }
  }

  function armTurnTimer(): void {
    clearTurnTimer();
    if (parked || settled) return;
    turnTimer = setTimeout(onTurnTimeout, turnTimeoutMs);
  }

  function unpark(opts?: { resume?: boolean }): void {
    if (!parked) return;
    parked = false;
    session.parkedAt = null;
    if (opts?.resume) {
      // The resumed segment emits its own end() on the then-current sink.
      // A tool-timeout unpark must NOT reset this flag: its segment already
      // ended at park time and must not end a second time when the cancelled
      // prompt finally returns.
      segmentEnded = false;
    }
    armTurnTimer();
  }

  function emitToolUses(calls: BridgeCall[]): void {
    for (const c of calls) {
      try {
        sink.toolUse(c);
      } catch {}
    }
  }

  function park(): void {
    emitToolUses(batch.splice(0));
    endSegment("end_turn");
    parked = true;
    session.parkedAt = Date.now();
    clearTurnTimer();
  }

  function flushBatch(): void {
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    if (batch.length === 0) return;
    if (settled || cancelled) {
      // The prompt already ended (or is being cancelled): no client can
      // answer these calls any more, so fail them back to Devin and emit
      // nothing — a tool_use here would make the client run a tool whose
      // result has nowhere to go.
      for (const c of batch.splice(0)) {
        pending.delete(c.bridgeCallId);
        batchIds.delete(c.bridgeCallId);
        clearToolTimer(c.bridgeCallId);
        session.bridge.resolve(c.bridgeCallId, TURN_ENDED, true);
      }
      return;
    }
    // Parked with the segment already delivered: there is no consumer for
    // these calls until the resume installs the next sink, which flushes them.
    if (parked && segmentEnded) return;
    park();
  }

  function clearToolTimer(id: string): void {
    const timer = toolTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      toolTimers.delete(id);
    }
  }

  /**
   * Leave nothing behind once the turn can no longer deliver tool calls:
   * no tool timers, no unanswered bridge calls, no parked marker on the
   * session, and a bridge handler that fails every later call at once
   * instead of re-parking a dead turn.
   */
  function teardown(): void {
    for (const timer of toolTimers.values()) clearTimeout(timer);
    toolTimers.clear();
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    for (const id of [...pending.keys()]) session.bridge.resolve(id, TURN_ENDED, true);
    pending.clear();
    batchIds.clear();
    batch.length = 0;
    parked = false;
    const owner = activeTurns.get(session);
    if (owner === undefined || owner === turn) {
      session.parkedAt = null;
      session.bridge.setOnCall((call) => {
        session.bridge.resolve(call.bridgeCallId, TURN_ENDED, true);
      });
    }
  }

  function onToolTimeout(id: string): void {
    toolTimers.delete(id);
    // The prompt may have resolved/rejected between the timer arming and
    // firing; sending a cancel and marking replay for an already-settled turn
    // would cancel a live successor turn and corrupt the session state.
    if (settled) return;
    if (!pending.has(id)) return;
    pending.delete(id);
    batchIds.delete(id);
    const held = batch.findIndex((c) => c.bridgeCallId === id);
    if (held >= 0) batch.splice(held, 1);
    session.bridge.resolve(id, "tool timed out", true);
    // The turn must not keep running unwatched: cancel it and force the next
    // request down the replay path instead of trusting the half-finished
    // in-session tool history (design §7.6).
    void session.client.cancel(session.sessionId).catch(() => {});
    session.needsReplay = true;
    unpark();
  }

  function cancel(): void {
    if (cancelled || settled) return;
    cancelled = true;
    teardown();
    void session.client.cancel(session.sessionId).catch(() => {});
    clearTurnTimer();
    if (!segmentEnded) endSegment("cancelled");
  }

  function onTurnTimeout(): void {
    turnTimer = null;
    if (parked || settled) return;
    batch.length = 0;
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    try {
      sink.error(new Error(`turn timed out after ${turnTimeoutMs}ms`));
    } catch {}
    void session.client.cancel(session.sessionId).catch(() => {});
    segmentEnded = true;
    resolveDone();
  }

  function onUsageUpdate(update: Record<string, unknown>): void {
    const c = countersOf(update);
    lastUsage = c;
    try {
      sink.usage(c);
    } catch {}
  }

  function onPromptResultUsage(usage: AcpUsage): void {
    // The prompt result is authoritative and arrives after every update, so
    // it is the last usage event and the encoder keeps it. `used`/`size` are
    // only carried by usage_update; reuse the latest for the usage card.
    try {
      sink.usage({
        inputTokens: numberAt(usage, "inputTokens"),
        outputTokens: numberAt(usage, "outputTokens"),
        cachedReadTokens: numberAt(usage, "cachedReadTokens"),
        cachedWriteTokens: numberAt(usage, "cachedWriteTokens"),
        used: lastUsage?.used ?? 0,
        size: lastUsage?.size ?? 0,
      });
    } catch {}
  }

  function finalize(stopReason: AcpStopReason): void {
    settled = true;
    clearTurnTimer();
    // Calls still held in the batch can never be answered now: flushBatch
    // fails them back to Devin and emits no tool_use.
    flushBatch();
    endSegment(stopReason);
    teardown();
    if (activeTurns.get(session) === turn) activeTurns.delete(session);
  }

  function fail(err: unknown): void {
    settled = true;
    clearTurnTimer();
    try {
      sink.error(err);
    } catch {}
    segmentEnded = true;
    resolveDone();
    teardown();
    if (activeTurns.get(session) === turn) activeTurns.delete(session);
  }

  function onUpdate(update: Record<string, unknown>): void {
    // Nothing may stream after the segment ended: a parked segment's end was
    // already delivered, and post-end dribble has no consumer until a resume
    // resets the flag and installs the continuation's sink.
    if (settled || segmentEnded) return;
    armTurnTimer();
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const content = update.content as { text?: unknown } | undefined;
      if (typeof content?.text === "string") {
        try {
          sink.text(content.text);
        } catch {}
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      const content = update.content as { text?: unknown } | undefined;
      if (typeof content?.text === "string") {
        try {
          sink.thought(content.text);
        } catch {}
      }
      return;
    }
    if (kind === "usage_update") {
      onUsageUpdate(update);
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const meta = metaOf(update);
      const toolName = meta["cognition.ai/toolName"];
      if (typeof toolName === "string" && toolName.startsWith(`mcp__${session.bridge.serverName}__`)) {
        // The mirrored notification for one of our own bridged calls: the
        // tool_use is synthesized from the bridge's tools/call instead, so
        // this update is always discarded (design §7.5).
        return;
      }
      if (kind === "tool_call") {
        try {
          sink.internalTool(internalToolLine(update));
        } catch {}
      }
      return;
    }
    // user_message_chunk is Devin's echo of the input and must be ignored;
    // plan and unknown updates carry no stream content.
  }

  // Bridged tool calls arriving from the MCP bridge. This replaces whatever
  // handler the pool installed at acquire time for the duration of the turn.
  session.bridge.setOnCall((call: BridgeCall) => {
    if (settled || cancelled) {
      session.bridge.resolve(call.bridgeCallId, TURN_ENDED, true);
      return;
    }
    // Every call arriving while parked is held in the batch until resume.
    pending.set(call.bridgeCallId, call);
    batchIds.add(call.bridgeCallId);
    batch.push(call);
    toolTimers.set(
      call.bridgeCallId,
      setTimeout(() => onToolTimeout(call.bridgeCallId), toolTimeoutMs),
    );
    if (batchTimer === null) {
      batchTimer = setTimeout(flushBatch, batchMs);
    }
  });

  const turn: Turn = {
    get parked() {
      return parked;
    },
    pending,
    resolveToolResult(id: string, text: string, isError: boolean, nextEv?: TurnEvents): boolean {
      return turn.resolveToolResults([{ id, text, isError }], nextEv) > 0;
    },
    resolveToolResults(results, nextEv): number {
      let matched = 0;
      for (const { id, text, isError } of results) {
        if (!pending.has(id)) continue;
        matched++;
        pending.delete(id);
        batchIds.delete(id);
        clearToolTimer(id);
        session.bridge.resolve(id, text, isError);
      }
      if (matched > 0 && parked) {
        const held = new Set(batch.map((c) => c.bridgeCallId));
        if ([...pending.keys()].some((id) => !held.has(id))) {
          // Results for calls the client already saw are still missing (e.g.
          // the client posts them one request at a time): Devin is still
          // waiting, so stay parked and answer this request right away —
          // with any held calls as tool_use, else a short text — instead of
          // giving it a segment that only the last result could end.
          if (nextEv) {
            const calls = batch.splice(0);
            for (const c of calls) {
              try {
                nextEv.toolUse(c);
              } catch {}
            }
            try {
              if (calls.length === 0) nextEv.text(AWAITING_RESULTS);
              nextEv.end("end_turn");
            } catch {}
          }
          return matched;
        }
        // One resume per request: un-parking per result would reopen a segment
        // that a held-call flush had just closed again.
        if (nextEv) sink = nextEv;
        unpark({ resume: true });
        // Calls that arrived while parked are delivered on the resumed
        // segment, which parks again for their results.
        if (batch.length > 0) park();
      }
      return matched;
    },
    cancel,
    done,
    finished,
  };

  activeTurns.set(session, turn);
  armTurnTimer();

  if (opts.signal) {
    if (opts.signal.aborted) {
      queueMicrotask(cancel);
    } else {
      opts.signal.addEventListener("abort", cancel, { once: true });
    }
  }

  void session.client
    .prompt(session.sessionId, prompt, { onUpdate, onUsage: onPromptResultUsage })
    .then((stopReason) => finalize(stopReason), fail)
    .catch(() => {})
    .finally(resolveFinished);

  return turn;
}
