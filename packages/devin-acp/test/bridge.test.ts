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
async function connectProxy(b: McpBridge): Promise<ProxyClient> {
  const proxyPath = fileURLToPath(new URL("../mcp-stdio-proxy.cjs", import.meta.url));
  const child = spawn(process.execPath, [proxyPath, String(b.port), b.token], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);

  let buf = "";
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  child.stdout!.on("data", (d) => {
    buf += d.toString("utf8");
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
