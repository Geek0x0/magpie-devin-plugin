// local addition: alive getter
import type { ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * JSON-RPC error returned by the ACP server (or raised by the transport
 * itself for timeouts / closed connections / child exits).
 *
 * `transport` marks errors that mean the child/stdio itself failed, as opposed
 * to a well-formed error response from a healthy server (or a request
 * timeout). Callers must classify crashes on this flag, never on the numeric
 * code: a server may legitimately use any code in its own responses.
 */
export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly transport: boolean;

  constructor(message: string, code: number, data?: unknown, transport = false) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
    this.transport = transport;
  }
}

/** Builds an `AcpRpcError` that the pool classifies as a transport death. */
function transportError(message: string, code: number, data?: unknown): AcpRpcError {
  return new AcpRpcError(message, code, data, true);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STDERR_RING_BYTES = 8_192;
const EXIT_STDERR_CHARS = 200;
const CLOSE_GRACE_MS = 2_000;
const EXIT_FALLBACK_MS = 1_000;

type Pending = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  timer?: NodeJS.Timeout;
  readonly cleanup: () => void;
};

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Newline-delimited JSON-RPC 2.0 transport over a child process's stdio.
 *
 * The ACP server writes one JSON object per line on stdout and expects the
 * same on stdin (no `Content-Length` framing). Requests are correlated by a
 * monotonic numeric id; server-initiated requests and notifications are
 * dispatched to the handlers registered via `onRequest` / `onNotification`.
 */
export class AcpRpc {
  private readonly spawnFn: () => ChildProcessWithoutNullStreams;
  private readonly requestTimeoutMs: number;

  private child: ChildProcessWithoutNullStreams | null = null;
  private started = false;
  private closed = false;
  private exitError: Error | null = null;
  private exited = false;
  private exitFinalized = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private exitFallback: NodeJS.Timeout | null = null;
  private closePromise: Promise<void> | null = null;

  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  private stdoutBuffer = "";
  private stderrRing = "";

  private notificationHandler: ((method: string, params: unknown) => void) | null = null;
  private requestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;

  constructor(opts: { spawn: () => ChildProcessWithoutNullStreams; requestTimeoutMs?: number }) {
    this.spawnFn = opts.spawn;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** Bounded window: a SIGKILL is only visible once node reports the exit; a request in that gap still fails once. */
  get alive(): boolean {
    const child = this.child;
    return (
      !this.closed &&
      !this.exitError &&
      child !== null &&
      child.exitCode === null &&
      child.signalCode === null
    );
  }

  start(): void {
    if (this.started) throw new Error("AcpRpc already started");
    if (this.closed) throw new Error("AcpRpc is closed");
    this.started = true;

    const child = this.spawnFn();
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => this.appendStderr(chunk));
    // EPIPE surfaces here when the child dies mid-write; the `exit` handler
    // rejects pending requests, so the error only needs to be absorbed.
    child.stdin.on("error", () => {});
    child.on("exit", (code, signal) => this.onExit(code, signal));
    // `close` fires after stdout/stderr have drained, so it is the event that
    // carries the complete stderr tail used in the exit rejection message.
    child.on("close", () => this.finishExit());
    child.on("error", (err) => this.onChildError(err));
  }

  request<T>(
    method: string,
    params: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const signal = opts?.signal;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.closed) return Promise.reject(transportError("ACP transport is closed", -32002));
    if (this.exitError) return Promise.reject(this.exitError);
    if (!this.child) return Promise.reject(transportError("ACP transport is not started", -32002));

    const id = this.nextId++;
    const timeoutMs = opts?.timeoutMs ?? this.requestTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.settle(id, pending);
        reject(abortReason(signal as AbortSignal));
      };

      const pending: Pending = {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup: () => {
          if (pending.timer) clearTimeout(pending.timer);
          signal?.removeEventListener("abort", onAbort);
        },
      };
      this.pending.set(id, pending);

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          const current = this.pending.get(id);
          if (!current) return;
          this.settle(id, current);
          reject(new AcpRpcError(`ACP request "${method}" timed out after ${timeoutMs}ms`, -32001));
        }, timeoutMs);
        pending.timer.unref();
      }

      signal?.addEventListener("abort", onAbort, { once: true });

      // The signal may have fired between the initial check and the listener
      // registration; never write a request we already rejected.
      if (signal?.aborted) {
        const current = this.pending.get(id);
        if (current) {
          this.settle(id, current);
          reject(abortReason(signal));
        }
        return;
      }

      const written = this.write({ jsonrpc: "2.0", id, method, params });
      if (!written) {
        this.settle(id, pending);
        reject(this.exitError ?? transportError("ACP transport is not writable", -32002));
      }
    });
  }

  /**
   * Fire-and-forget JSON-RPC notification. Never throws: the write is dropped
   * when the transport is closed, not started, or the child is gone, so
   * teardown paths (e.g. `AcpClient.cancel` during close) can call it safely.
   */
  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  onNotification(fn: (method: string, params: unknown) => void): void {
    this.notificationHandler = fn;
  }

  onRequest(fn: (method: string, params: unknown) => Promise<unknown>): void {
    this.requestHandler = fn;
  }

  async close(): Promise<void> {
    this.closePromise ??= this.doClose();
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.rejectAll(transportError("ACP transport closed", -32002));
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
      this.child = null;
      return;
    }

    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });

    child.stdin.end();
    child.kill();
    const killTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, CLOSE_GRACE_MS);
    killTimer.unref();

    await exited;
    clearTimeout(killTimer);
    this.child = null;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim().length > 0) this.dispatchLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private dispatchLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      // A malformed line cannot be correlated with anything; drop it rather
      // than tearing down the transport.
      return;
    }
    if (typeof message !== "object" || message === null) return;

    const hasId = message.id !== undefined && message.id !== null;

    if (hasId && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      this.handleResponse(message);
      return;
    }

    if (hasId && typeof message.method === "string") {
      void this.handleInboundRequest(message);
      return;
    }

    if (typeof message.method === "string") {
      this.notificationHandler?.(message.method, message.params);
    }
  }

  private handleResponse(message: JsonRpcMessage): void {
    const id = typeof message.id === "number" ? message.id : Number(message.id);
    if (!Number.isFinite(id)) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.settle(id, pending);

    if (Object.hasOwn(message, "error") && message.error) {
      const error = message.error;
      pending.reject(
        new AcpRpcError(
          String(error.message ?? "ACP request failed"),
          typeof error.code === "number" ? error.code : -32603,
          error.data,
        ),
      );
      return;
    }
    pending.resolve(message.result);
  }

  private async handleInboundRequest(message: JsonRpcMessage): Promise<void> {
    const id = message.id;
    const method = message.method as string;

    if (!this.requestHandler) {
      this.write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `No handler registered for "${method}"` },
      });
      return;
    }

    try {
      const result = await this.requestHandler(method, message.params);
      // JSON.stringify drops `undefined` object values, which would emit a
      // response with neither `result` nor `error`; normalize to null.
      this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      // A handler can raise an `AcpRpcError` to choose the JSON-RPC code
      // (e.g. the ACP client answers unsupported methods with -32601).
      const code = err instanceof AcpRpcError ? err.code : -32603;
      const data = err instanceof AcpRpcError ? err.data : undefined;
      this.write({
        jsonrpc: "2.0",
        id,
        error: {
          code,
          message: err instanceof Error ? err.message : String(err),
          ...(data !== undefined ? { data } : {}),
        },
      });
    }
  }

  private write(message: JsonRpcMessage): boolean {
    const child = this.child;
    if (!child || this.closed || this.exitError) return false;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private settle(id: number, pending: Pending): void {
    if (this.pending.get(id) === pending) this.pending.delete(id);
    pending.cleanup();
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of [...this.pending]) {
      this.settle(id, pending);
      pending.reject(error);
    }
  }

  private appendStderr(chunk: string): void {
    this.stderrRing += chunk;
    if (this.stderrRing.length > STDERR_RING_BYTES) {
      this.stderrRing = this.stderrRing.slice(-STDERR_RING_BYTES);
    }
  }

  private stderrTail(): string {
    return this.stderrRing.slice(-EXIT_STDERR_CHARS).trim();
  }

  private buildExitError(): AcpRpcError {
    const tail = this.stderrTail();
    const detail = tail.length > 0 ? `: ${tail}` : "";
    return transportError(
      `ACP child exited (code=${this.exitCode ?? "null"}, signal=${this.exitSignal ?? "null"})${detail}`,
      -32003,
    );
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.stdoutBuffer = "";
    this.exited = true;
    this.exitCode = code;
    this.exitSignal = signal;
    // Provisional error so requests issued between `exit` and `close` fail
    // fast; pending requests are rejected in `finishExit` once stdio drained.
    this.exitError ??= this.buildExitError();
    this.exitFallback ??= setTimeout(() => this.finishExit(), EXIT_FALLBACK_MS);
    this.exitFallback.unref();
  }

  /**
   * Finalizes the exit exactly once, after the child's stdio has drained
   * (`close`) or after a fallback delay. Recomputes the message from the full
   * stderr ring so the last 200 chars are not truncated by the `exit` event.
   */
  private finishExit(): void {
    if (this.exitFinalized) return;
    this.exitFinalized = true;
    if (this.exitFallback) {
      clearTimeout(this.exitFallback);
      this.exitFallback = null;
    }
    if (this.exited) this.exitError = this.buildExitError();
    else this.exitError ??= transportError("ACP child closed", -32003);
    this.rejectAll(this.exitError);
  }

  private onChildError(err: Error): void {
    this.exitError ??= transportError(`ACP child failed: ${err.message}`, -32003, err);
    // After `exit`, wait for `close` (or the fallback timer) so pending
    // requests get the complete stderr tail; before exit, reject immediately.
    if (!this.exited) this.rejectAll(this.exitError);
  }
}
