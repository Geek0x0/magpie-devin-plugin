import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { McpBridge, type BridgeTool } from "../src/bridge.ts";
import { runFakeDevin } from "./helpers/fake.ts";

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

const proxyPath = fileURLToPath(new URL("../mcp-stdio-proxy.cjs", import.meta.url));

describe("fake-devin", () => {
  it("answers initialize and session/new with model configOptions", async () => {
    const r = runFakeDevin({ models: ["adaptive", "swe-2-1-medium"], steps: [{ type: "text", text: "hi" }] });
    try {
      const init = await r.request("initialize", { protocolVersion: 1 });
      expect(init.agentCapabilities.loadSession).toBe(true);
      const s = await r.request("session/new", { cwd: "/tmp", mcpServers: [] });
      expect(
        s.configOptions.find((o: any) => o.category === "model").options.map((o: any) => o.value),
      ).toEqual(["adaptive", "swe-2-1-medium"]);
    } finally {
      await r.stop();
    }
  });

  it("spawns the mcp server and calls the scripted tool", async () => {
    // real bridge, otherwise the proxy connects to an empty port
    const b = await McpBridge.start({ tools: [tool("read_file")] });
    b.setOnCall((c) => b.resolve(c.bridgeCallId, "DATA", false));
    const r = runFakeDevin({
      steps: [
        { type: "toolCall", name: "read_file", input: { path: "a" } },
        { type: "text", text: "done" },
      ],
    });
    try {
      const s = await r.request("session/new", {
        cwd: "/tmp",
        mcpServers: [{ name: b.serverName, command: process.execPath, args: [proxyPath, String(b.port), b.token] }],
      });
      await r.request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] });
      expect(r.trace().toolCalls[0]).toMatchObject({ name: "read_file", input: { path: "a" } });
    } finally {
      await r.stop();
      await b.stop();
    }
  });

  it("records session/cancel", async () => {
    const r = runFakeDevin({ steps: [{ type: "text", text: "slow" }] });
    try {
      const s = await r.request("session/new", { cwd: "/tmp", mcpServers: [] });
      r.notify("session/cancel", { sessionId: s.sessionId });
      await waitFor(() => r.trace().cancels.length === 1);
    } finally {
      await r.stop();
    }
  });
});
