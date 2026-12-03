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

  it("rejects session/set_config_option with -32602 for an unknown model value (configId, not id)", async () => {
    const r = runFakeDevin({ models: ["adaptive", "swe-2-1-medium"], steps: [{ type: "text", text: "hi" }] });
    try {
      await r.request("session/new", { cwd: "/tmp", mcpServers: [] });
      await expect(
        r.request("session/set_config_option", { sessionId: "session-1", configId: "model", value: "not-a-real-model" }),
      ).rejects.toMatchObject({ code: -32602 });
      // a known model value still succeeds and reflects the new current value
      const ok = await r.request("session/set_config_option", {
        sessionId: "session-1",
        configId: "model",
        value: "swe-2-1-medium",
      });
      expect(ok.configOptions.find((o: any) => o.category === "model").currentValue).toBe("swe-2-1-medium");
    } finally {
      await r.stop();
    }
  });

  it("puts supportsImages on each model option's _meta, not on the top-level session/new result", async () => {
    const r = runFakeDevin({
      models: ["adaptive", "vision-model"],
      images: ["vision-model"],
      steps: [{ type: "text", text: "hi" }],
    });
    try {
      const s = await r.request("session/new", { cwd: "/tmp", mcpServers: [] });
      expect(s._meta).toBeUndefined();
      const modelOption = s.configOptions.find((o: any) => o.category === "model");
      const adaptive = modelOption.options.find((o: any) => o.value === "adaptive");
      const vision = modelOption.options.find((o: any) => o.value === "vision-model");
      expect(adaptive._meta["cognition.ai/supportsImages"]).toBe(false);
      expect(vision._meta["cognition.ai/supportsImages"]).toBe(true);
    } finally {
      await r.stop();
    }
  });

  it("answers session/prompt with a JSON-RPC error when the MCP tool call itself errors, instead of hanging", async () => {
    const b = await McpBridge.start({ tools: [tool("read_file")] });
    // an empty params.name makes the real McpBridge reply tools/call with a
    // genuine JSON-RPC error (-32602), without any timing tricks.
    const r = runFakeDevin({ steps: [{ type: "toolCall", name: "", input: {} }, { type: "text", text: "done" }] });
    try {
      const s = await r.request("session/new", {
        cwd: "/tmp",
        mcpServers: [{ name: b.serverName, command: process.execPath, args: [proxyPath, String(b.port), b.token] }],
      });
      await expect(
        r.request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] }),
      ).rejects.toMatchObject({ code: -32603 });
    } finally {
      await r.stop();
      await b.stop();
    }
  });
});
