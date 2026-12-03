import crypto from "node:crypto";
import net from "node:net";

export type BridgeTool = { name: string; description: string; inputSchema: unknown };
export type BridgeCall = { bridgeCallId: string; name: string; input: unknown };

type PendingCall = {
  socket: net.Socket;
  rpcId: number | string;
};

/**
 * Loopback MCP bridge: a newline-delimited JSON-RPC TCP server that exposes a
 * fixed set of MCP tools to the Devin ACP server. `tools/call` requests never
 * get an immediate response — they are handed to the `onCall` callback as a
 * `BridgeCall` and only answered when `resolve()` is invoked, which is how
 * magpie's own tool execution pipeline gets inserted between Devin and the
 * synthetic MCP server.
 *
 * Security: binds 127.0.0.1 only, and the first line on every connection must
 * be the one-time token handshake `{"magpie_bridge_token":"<token>"}` — any
 * other first line destroys the socket before any JSON-RPC is processed.
 */
export class McpBridge {
  readonly serverName = "magpie-devin";

  private server: net.Server;
  private sockets = new Set<net.Socket>();
  private tools: BridgeTool[];
  private onCall: ((call: BridgeCall) => void) | null = null;
  private pending = new Map<string, PendingCall>();
  private stopped = false;

  readonly port: number;
  readonly token: string;

  private constructor(server: net.Server, port: number, token: string, tools: BridgeTool[]) {
    this.server = server;
    this.port = port;
    this.token = token;
    this.tools = tools;
  }

  static start(opts: { tools: BridgeTool[] }): Promise<McpBridge> {
    const token = crypto.randomUUID();
    const server = net.createServer();
    return new Promise((resolvePromise, rejectPromise) => {
      server.on("error", rejectPromise);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          rejectPromise(new Error("bridge: no listening address"));
          return;
        }
        const bridge = new McpBridge(server, addr.port, token, opts.tools);
        server.on("connection", (sock) => bridge.handleConnection(sock));
        resolvePromise(bridge);
      });
    });
  }

  setTools(tools: BridgeTool[]): void {
    this.tools = tools;
  }

  setOnCall(fn: (call: BridgeCall) => void): void {
    this.onCall = fn;
  }

  /**
   * Answer a pending `tools/call`. Returns false for an unknown or already
   * resolved bridgeCallId; never throws.
   */
  resolve(bridgeCallId: string, text: string, isError: boolean): boolean {
    const entry = this.pending.get(bridgeCallId);
    if (!entry) return false;
    this.pending.delete(bridgeCallId);
    try {
      entry.socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: entry.rpcId,
          result: { content: [{ type: "text", text }], isError },
        }) + "\n",
      );
    } catch {
      // socket already gone; the call is resolved either way
    }
    return true;
  }

  /** Close the listener, destroy open sockets, and drop all pending calls. */
  stop(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.stopped = true;
    this.pending.clear();
    for (const sock of this.sockets) {
      try {
        sock.destroy();
      } catch {}
    }
    return new Promise((res) => {
      this.server.close(() => res());
    });
  }

  private handleConnection(sock: net.Socket): void {
    this.sockets.add(sock);
    // stateful UTF-8 decoding: multi-byte characters split across TCP chunks
    // must not become U+FFFD
    sock.setEncoding("utf8");
    sock.on("close", () => {
      this.sockets.delete(sock);
      // drop this socket's pending calls so a later resolve() returns false
      for (const [id, entry] of this.pending) {
        if (entry.socket === sock) this.pending.delete(id);
      }
    });
    sock.on("error", () => {});

    const PRE_AUTH_CAP = 8 * 1024;
    const LINE_CAP = 16 * 1024 * 1024;
    let buf = "";
    let authed = false;
    sock.on("data", (d) => {
      buf += d;
      for (;;) {
        // pre-auth: cap total buffered bytes at 8 KiB; post-auth: cap one line at 16 MiB
        const cap = authed ? LINE_CAP : PRE_AUTH_CAP;
        const idx = buf.indexOf("\n");
        if (idx < 0) {
          if (buf.length > cap) sock.destroy();
          return;
        }
        if (idx > cap) {
          sock.destroy();
          return;
        }
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        if (!authed) {
          // First non-empty line must be the token handshake; anything else
          // destroys the socket before any JSON-RPC is processed.
          let ok = false;
          try {
            const presented = JSON.parse(line)?.magpie_bridge_token;
            if (typeof presented === "string") {
              const a = Buffer.from(presented, "utf8");
              const b = Buffer.from(this.token, "utf8");
              ok = a.length === b.length && crypto.timingSafeEqual(a, b);
            }
          } catch {}
          if (!ok) {
            sock.destroy();
            return;
          }
          authed = true;
          continue;
        }
        this.handleMessage(sock, line);
      }
    });
  }

  private handleMessage(sock: net.Socket, line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg.method !== "string") return;

    if (msg.method === "initialize") {
      this.reply(sock, msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: this.serverName, version: "0.1.0" },
      });
      return;
    }

    if (msg.method === "ping") {
      this.reply(sock, msg.id, {});
      return;
    }

    if (msg.method === "tools/list") {
      this.reply(sock, msg.id, {
        tools: this.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
      return;
    }

    if (msg.method === "tools/call") {
      // a notification-style tools/call can never be answered — reject it
      // instead of leaking a pending entry
      if (msg.id === undefined || msg.id === null) return;
      if (typeof msg.params?.name !== "string" || msg.params.name.length === 0) {
        this.errorReply(sock, msg.id, -32602, "tools/call requires a non-empty string params.name");
        return;
      }
      const bridgeCallId = crypto.randomUUID();
      this.pending.set(bridgeCallId, { socket: sock, rpcId: msg.id });
      const call: BridgeCall = {
        bridgeCallId,
        name: msg.params.name,
        input: msg.params?.arguments,
      };
      try {
        this.onCall?.(call);
      } catch {
        // onCall failures must not kill the bridge; the call stays pending
      }
      // deliberately no response here — resolve() writes it later
      return;
    }

    // notifications carry no id; never answer them
    if (msg.id === undefined || msg.id === null) return;

    this.errorReply(sock, msg.id, -32601, `method not found: ${msg.method}`);
  }

  private reply(sock: net.Socket, id: unknown, result: unknown): void {
    try {
      sock.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    } catch {}
  }

  private errorReply(sock: net.Socket, id: unknown, code: number, message: string): void {
    try {
      sock.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
    } catch {}
  }
}

/** Map Anthropic-shaped tools (`input_schema`) to bridge tools (`inputSchema`). */
export function anthropicToolsToBridgeTools(tools: unknown[]): BridgeTool[] {
  const out: BridgeTool[] = [];
  for (const raw of tools) {
    const t = raw as any;
    if (!t || typeof t.name !== "string") continue;
    out.push({
      name: t.name,
      description: typeof t.description === "string" ? t.description : "",
      inputSchema: t.input_schema ?? t.inputSchema ?? { type: "object" },
    });
  }
  return out;
}

/** Stable 16-hex-char hash of the tool set, insensitive to array order. */
export function toolHashOf(tools: BridgeTool[]): string {
  const parts = tools
    .map((t) => `${t.name}${t.description}${JSON.stringify(t.inputSchema)}`)
    .sort();
  return crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}
