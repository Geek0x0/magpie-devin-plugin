import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpRpc, AcpRpcError } from "../../src/acp/rpc.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/fake-acp.ts", import.meta.url));

const openRpcs: AcpRpc[] = [];

type CreateOptions = {
  requestTimeoutMs?: number;
  onChild?: (child: ChildProcessWithoutNullStreams) => void;
};

function createRpc(opts: CreateOptions = {}): AcpRpc {
  const rpc = new AcpRpc({
    requestTimeoutMs: opts.requestTimeoutMs,
    spawn: () => {
      const child = spawn(process.execPath, ["--experimental-strip-types", FIXTURE], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const typed = child as ChildProcessWithoutNullStreams;
      opts.onChild?.(typed);
      return typed;
    },
  });
  openRpcs.push(rpc);
  return rpc;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected promise to reject");
    },
    (err: unknown) => err,
  );
}

afterEach(async () => {
  await Promise.all(openRpcs.map((rpc) => rpc.close()));
  openRpcs.length = 0;
});

describe("AcpRpc transport", () => {
  it("resolves a request from a matching result line", async () => {
    const rpc = createRpc();
    rpc.start();

    const result = await rpc.request<{ protocolVersion: number; agentInfo: { name: string } }>("initialize", {
      protocolVersion: 1,
    });

    expect(result.protocolVersion).toBe(1);
    expect(result.agentInfo.name).toBe("fake-acp");
  });

  it("dispatches unmatched method lines to onNotification", async () => {
    const rpc = createRpc();
    const received: Array<{ method: string; params: unknown }> = [];
    let resolveNotification: (value: { method: string; params: unknown }) => void = () => {};
    const notification = new Promise<{ method: string; params: unknown }>((resolve) => {
      resolveNotification = resolve;
    });
    rpc.onNotification((method, params) => {
      const entry = { method, params };
      received.push(entry);
      resolveNotification(entry);
    });
    rpc.start();

    const result = await rpc.request("notifyThenReply", { text: "streamed" });

    expect(result).toEqual({ ok: true });
    expect(await notification).toEqual({
      method: "session/update",
      params: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "streamed" },
      },
    });
    expect(received).toHaveLength(1);
  });

  it("routes an inbound request to onRequest and writes back the result", async () => {
    const rpc = createRpc();
    const calls: Array<{ method: string; params: unknown }> = [];
    rpc.onRequest(async (method, params) => {
      calls.push({ method, params });
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    });
    rpc.start();

    const result = await rpc.request("askClient", {
      sessionId: "s1",
      toolCall: { toolCallId: "tool-1" },
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    });

    expect(result).toEqual({
      answer: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("session/request_permission");
    expect(calls[0]?.params).toMatchObject({ sessionId: "s1", toolCall: { toolCallId: "tool-1" } });
  });

  it("rejects with AcpRpcError carrying the server error code and message", async () => {
    const rpc = createRpc();
    rpc.start();

    const err = await rejectionOf(rpc.request("fail", {}));

    expect(err).toBeInstanceOf(AcpRpcError);
    expect(err).toMatchObject({ code: -32000, message: "fake failure", data: { reason: "test" } });
    // A server-originated error response must not be mistaken for a dead child.
    expect(err).toMatchObject({ transport: false });
  });

  it("rejects every pending request on child exit with the last 200 chars of stderr", async () => {
    const rpc = createRpc();
    rpc.start();
    const marker = "fatal: fake-acp exploded: disk on fire";

    const hanging = rejectionOf(rpc.request("hang", {}));
    await delay(25);
    const crashing = rejectionOf(rpc.request("crash", { message: marker, code: 3 }));

    const hangingErr = await hanging;
    expect(hangingErr).toBeInstanceOf(AcpRpcError);
    expect(hangingErr).toMatchObject({ transport: true });
    expect((hangingErr as Error).message).toContain(marker);
    expect((hangingErr as Error).message).toContain("code=3");

    const crashingErr = await crashing;
    expect(crashingErr).toBeInstanceOf(AcpRpcError);
    expect((crashingErr as Error).message).toContain(marker);
  });

  it("rejects an already-aborted request without writing to the child", async () => {
    const writes: string[] = [];
    const rpc = createRpc({
      onChild: (child) => {
        const original = child.stdin.write.bind(child.stdin);
        child.stdin.write = ((chunk: any, ...rest: any[]) => {
          writes.push(String(chunk));
          return (original as any)(chunk, ...rest);
        }) as typeof child.stdin.write;
      },
    });
    rpc.start();

    const controller = new AbortController();
    controller.abort();

    await expect(rpc.request("initialize", {}, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    await delay(25);

    expect(writes).toEqual([]);
  });

  it("times out a request that never gets a response", async () => {
    const rpc = createRpc({ requestTimeoutMs: 100 });
    rpc.start();

    const err = await rejectionOf(rpc.request("hang", {}));

    expect(err).toBeInstanceOf(AcpRpcError);
    expect(err).toMatchObject({ code: -32001 });
    expect((err as Error).message).toContain('"hang"');
    expect((err as Error).message).toContain("timed out after 100ms");
  });

  it("rejects pending requests with stderr written immediately before exit even beyond the ring buffer", async () => {
    const rpc = createRpc();
    rpc.start();
    const marker = "END-OF-STDERR-MARKER";

    const hanging = rejectionOf(rpc.request("hang", {}));
    await delay(25);
    const crashing = rejectionOf(rpc.request("crashLarge", { size: 20_000, marker }));

    const hangingErr = await hanging;
    expect(hangingErr).toBeInstanceOf(AcpRpcError);
    expect((hangingErr as Error).message).toContain(marker);
    expect((hangingErr as Error).message).toContain("code=7");

    const crashingErr = await crashing;
    expect(crashingErr).toBeInstanceOf(AcpRpcError);
    expect((crashingErr as Error).message).toContain(marker);
  });

  it("normalizes an inbound handler returning undefined to a null result", async () => {
    const rpc = createRpc();
    rpc.onRequest(async () => undefined);
    rpc.start();

    const result = await rpc.request("askClientNoop", {});

    expect(result).toEqual({ answer: null });
  });

  it("records inbound client notifications and resolves a waiting case", async () => {
    const rpc = createRpc();
    rpc.start();

    const waiting = rpc.request("waitForNotification", { method: "session/cancel" });
    await delay(25);
    rpc.notify("session/cancel", { sessionId: "s1" });

    expect(await waiting).toEqual({ method: "session/cancel", params: { sessionId: "s1" } });

    const listed = await rpc.request<{ notifications: Array<{ method: string; params: unknown }> }>(
      "getNotifications",
      {},
    );
    expect(listed.notifications).toContainEqual({ method: "session/cancel", params: { sessionId: "s1" } });
  });

  it("notify never throws when the transport is not started or already closed", async () => {
    const rpc = createRpc();

    expect(() => rpc.notify("session/cancel", { sessionId: "s1" })).not.toThrow();

    rpc.start();
    await rpc.close();

    expect(() => rpc.notify("session/cancel", { sessionId: "s1" })).not.toThrow();
  });

  it("close rejects pending requests and leaves no live child process", async () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    const rpc = createRpc({ onChild: (spawned) => { child = spawned; } });
    rpc.start();

    const pending = rejectionOf(rpc.request("hang", {}));
    await delay(25);

    await rpc.close();

    const closeErr = await pending;
    expect(closeErr).toBeInstanceOf(AcpRpcError);
    expect((closeErr as Error).message).toMatch(/closed/i);
    expect(child).toBeDefined();
    expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);

    await expect(rpc.request("initialize", {})).rejects.toThrow(/closed/i);
  });
});
