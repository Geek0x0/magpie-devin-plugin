import { type ChildProcess, spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BridgeCall,
  type BridgeTool,
  McpBridge,
  anthropicToolsToBridgeTools,
  toolHashOf,
} from "../src/bridge.ts";

// ---- helpers ----

function tool(name: string): BridgeTool {
  return { name, description: `the ${name} tool`, inputSchema: { type: "object" } };
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const bridges: McpBridge[] = [];
const children: ChildProcess[] = [];

async function startBridge(tools: BridgeTool[]): Promise<McpBridge> {
  const b = await McpBridge.start({ tools });
  bridges.push(b);
  return b;
}

afterEach(async () => {
  for (const c of children.splice(0)) {
    try {
      c.kill("SIGKILL");
    } catch {}
  }
  for (const b of bridges.splice(0)) {
    await b.stop().catch(() => {});
  }
});

type ProxyClient = {
  call: (name: string, input: unknown) => Promise<any>;
  listTools: () => Promise<string[]>;
};

/** Spawn the stdio proxy and speak newline-delimited JSON-RPC over its stdio. */
async function connectProxy(b: McpBridge, opts: { legacyArgv?: boolean } = {}): Promise<ProxyClient> {
  const proxyPath = fileURLToPath(new URL("../mcp-stdio-proxy.cjs", import.meta.url));
  const args = opts.legacyArgv ? [proxyPath, String(b.port), b.token] : [proxyPath, String(b.port)];
  const env = { ...process.env };
  if (opts.legacyArgv) delete env.MAGPIE_BRIDGE_TOKEN;
  else env.MAGPIE_BRIDGE_TOKEN = b.token;
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"], env });
  if (!opts.legacyArgv) expect(child.spawnargs.join(" ")).not.toContain(b.token);
  children.push(child);

  let buf = "";
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  // stateful UTF-8 decoding across chunks — no U+FFFD on split multi-byte chars
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (d) => {
    buf += d;
    for (;;) {
      const idx = buf.indexOf("\n");
      if (idx < 0) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? "rpc error"));
        else p.resolve(msg.result);
      }
    }
  });
  child.on("exit", (code) => {
    for (const p of pending.values()) p.reject(new Error(`proxy exited (${code})`));
    pending.clear();
  });

  let nextId = 1;
  function send(method: string, params: unknown): Promise<any> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  return {
    call: (name, input) => send("tools/call", { name, arguments: input }),
    listTools: async () => {
      const result = await send("tools/list", {});
      return (result.tools ?? []).map((t: any) => t.name);
    },
  };
}

/** Raw TCP client that writes one JSON handshake line; rejects when the socket closes. */
function connectRaw(port: number, handshake: Record<string, unknown>): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    sock.on("connect", () => {
      sock.write(JSON.stringify(handshake) + "\n");
    });
    sock.on("close", () => reject(new Error("socket closed")));
    sock.on("error", () => {});
    // resolve only if the socket survives a moment after handshake
    setTimeout(() => {
      if (!sock.destroyed) {
        sock.removeAllListeners("close");
        resolve(sock);
      }
    }, 150);
  });
}

/** Raw TCP client that performs the correct handshake; exposes write/close. */
function connectAuthedRaw(port: number, token: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    sock.on("connect", () => {
      sock.write(JSON.stringify({ magpie_bridge_token: token }) + "\n");
      setTimeout(() => {
        if (!sock.destroyed) resolve(sock);
      }, 50);
    });
    sock.on("error", reject);
  });
}

// ---- tests ----

describe("McpBridge", () => {
  it("lists tools and blocks until resolve", async () => {
    const b = await startBridge([tool("read_file")]);
    let got: BridgeCall | undefined;
    b.setOnCall((c) => {
      got = c;
    });
    const c = await connectProxy(b);
    expect(await c.listTools()).toContain("read_file");
    const pending = c.call("read_file", { path: "a" });
    await waitFor(() => got !== undefined);
    expect(got!.name).toBe("read_file");
    expect(got!.input).toEqual({ path: "a" });
    expect(b.resolve(got!.bridgeCallId, "ok", false)).toBe(true);
    expect(await pending).toMatchObject({ content: [{ type: "text", text: "ok" }] });
  });

  it("destroys the socket on a wrong handshake token", async () => {
    const b = await startBridge([]);
    await expect(connectRaw(b.port, { magpie_bridge_token: "wrong" })).rejects.toThrow(/closed/);
  });

  it("gives two identical parallel calls distinct ids and results", async () => {
    const b = await startBridge([tool("read_file")]);
    const seen: BridgeCall[] = [];
    b.setOnCall((c) => seen.push(c));
    const c = await connectProxy(b);
    const a = c.call("read_file", { path: "same" });
    const z = c.call("read_file", { path: "same" });
    await waitFor(() => seen.length === 2);
    expect(seen[0].bridgeCallId).not.toBe(seen[1].bridgeCallId);
    b.resolve(seen[1].bridgeCallId, "second", false);
    b.resolve(seen[0].bridgeCallId, "first", false);
    expect(await a).toMatchObject({ content: [{ text: "first" }] });
    expect(await z).toMatchObject({ content: [{ text: "second" }] });
  });

  it("returns false for an unknown bridgeCallId", async () => {
    const b = await startBridge([]);
    expect(b.resolve("nope", "", false)).toBe(false);
  });

  it("proxy sends the token handshake itself", async () => {
    const b = await startBridge([]);
    const c = await connectProxy(b);
    expect(await c.listTools()).toEqual([]);
  });

  it("proxy still accepts the token as a legacy argv argument", async () => {
    const b = await startBridge([]);
    const c = await connectProxy(b, { legacyArgv: true });
    expect(await c.listTools()).toEqual([]);
  });

  it("rejects a missing handshake and malformed first lines", async () => {
    const b = await startBridge([]);
    await expect(connectRaw(b.port, { unrelated: true })).rejects.toThrow(/closed/);
    // malformed JSON as first line — write it manually
    await expect(
      new Promise((resolve, reject) => {
        const sock = net.connect(b.port, "127.0.0.1");
        sock.on("connect", () => sock.write("not json at all\n"));
        sock.on("close", () => reject(new Error("socket closed")));
        sock.on("error", () => {});
        setTimeout(() => resolve(sock), 150);
      }),
    ).rejects.toThrow(/closed/);
  });

  it("destroys the socket when the pre-auth buffer exceeds 8 KiB", async () => {
    const b = await startBridge([]);
    await expect(
      new Promise((resolve, reject) => {
        const sock = net.connect(b.port, "127.0.0.1");
        sock.on("connect", () => sock.write("x".repeat(9000))); // no newline
        sock.on("close", () => reject(new Error("socket closed")));
        sock.on("error", () => {});
        setTimeout(() => resolve(sock), 150);
      }),
    ).rejects.toThrow(/closed/);
  });

  it("a socket closing mid-call makes a later resolve() return false", async () => {
    const b = await startBridge([tool("read_file")]);
    let got: BridgeCall | undefined;
    b.setOnCall((c) => {
      got = c;
    });
    const sock = await connectAuthedRaw(b.port, b.token);
    sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: {} } }) + "\n");
    await waitFor(() => got !== undefined);
    sock.destroy();
    await new Promise((r) => setTimeout(r, 100)); // let the close event land
    expect(b.resolve(got!.bridgeCallId, "late", false)).toBe(false);
  });

  it("setTools changes the tools/list result", async () => {
    const b = await startBridge([tool("first")]);
    const c = await connectProxy(b);
    expect(await c.listTools()).toEqual(["first"]);
    b.setTools([tool("second"), tool("third")]);
    expect(await c.listTools()).toEqual(["second", "third"]);
  });

  it("two concurrent connections each get their own correct tool result", async () => {
    const b = await startBridge([tool("read_file")]);
    const seen: BridgeCall[] = [];
    b.setOnCall((c) => seen.push(c));
    const c1 = await connectProxy(b);
    const c2 = await connectProxy(b);
    const p1 = c1.call("read_file", { path: "one" });
    const p2 = c2.call("read_file", { path: "two" });
    await waitFor(() => seen.length === 2);
    const byInput = (path: string) => seen.find((c) => (c.input as any).path === path)!;
    b.resolve(byInput("two").bridgeCallId, "result-two", false);
    b.resolve(byInput("one").bridgeCallId, "result-one", false);
    expect(await p1).toMatchObject({ content: [{ text: "result-one" }] });
    expect(await p2).toMatchObject({ content: [{ text: "result-two" }] });
  });

  it("preserves multi-byte UTF-8 characters across chunk boundaries", async () => {
    const b = await startBridge([tool("read_file")]);
    let got: BridgeCall | undefined;
    b.setOnCall((c) => {
      got = c;
    });
    const sock = await connectAuthedRaw(b.port, b.token);
    sock.setEncoding("utf8");
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "中文路径/文件.txt" } },
    }) + "\n";
    // write byte-by-byte in small chunks to force split multi-byte chars
    const bytes = Buffer.from(line, "utf8");
    for (let i = 0; i < bytes.length; i += 3) {
      sock.write(bytes.subarray(i, i + 3));
    }
    await waitFor(() => got !== undefined);
    expect(got!.input).toEqual({ path: "中文路径/文件.txt" });
    sock.destroy();
  });

  it("anthropicToolsToBridgeTools maps anthropic tool shape", () => {
    const out = anthropicToolsToBridgeTools([
      { name: "x", description: "d", input_schema: { type: "object", properties: {} } },
    ]);
    expect(out).toEqual([
      { name: "x", description: "d", inputSchema: { type: "object", properties: {} } },
    ]);
  });

  it("toolHashOf is stable, order-insensitive, and changes with schema", () => {
    const t1 = tool("a");
    const t2 = tool("b");
    expect(toolHashOf([t1, t2])).toBe(toolHashOf([t2, t1]));
    expect(toolHashOf([t1])).not.toBe(toolHashOf([{ ...t1, inputSchema: { type: "string" } }]));
    expect(toolHashOf([t1, t2])).toMatch(/^[0-9a-f]{16}$/);
  });
});
