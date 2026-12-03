import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpClient, type AcpUsage } from "../../src/acp/client.ts";
import { AcpRpc } from "../../src/acp/rpc.ts";
import type { AcpUpdate, PermissionRequest } from "../../src/types.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/fake-acp.ts", import.meta.url));
const CWD = "/tmp/acp-client-cwd";

const openRpcs: AcpRpc[] = [];

type RequestRecord = { method: string; params: any };

function createClient(opts: { requestTimeoutMs?: number } = {}): { rpc: AcpRpc; client: AcpClient } {
  const rpc = new AcpRpc({
    requestTimeoutMs: opts.requestTimeoutMs ?? 5_000,
    spawn: () => {
      const child = spawn(process.execPath, ["--experimental-strip-types", FIXTURE], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      return child as ChildProcessWithoutNullStreams;
    },
  });
  openRpcs.push(rpc);
  const client = new AcpClient(rpc, { cwd: CWD });
  rpc.start();
  return { rpc, client };
}

async function requestsOf(rpc: AcpRpc): Promise<RequestRecord[]> {
  const result = await rpc.request<{ requests: RequestRecord[] }>("getRequests", {});
  return result.requests;
}

function methodParams(requests: RequestRecord[], method: string): any[] {
  return requests.filter((entry) => entry.method === method).map((entry) => entry.params);
}

afterEach(async () => {
  await Promise.all(openRpcs.map((rpc) => rpc.close()));
  openRpcs.length = 0;
});

describe("AcpClient.initialize", () => {
  it("sends initialize with no fs read/write capabilities and no terminal capability", async () => {
    const { rpc, client } = createClient();

    await client.init();

    const [params] = methodParams(await requestsOf(rpc), "initialize");
    expect(params.protocolVersion).toBe(1);
    expect(params.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false });
    expect(params.clientCapabilities.terminal).toBeFalsy();
  });
});

describe("AcpClient.newSession", () => {
  it("sends session/new with the configured cwd and no MCP servers", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", { sessionId: "sess-42" });

    const result = await client.newSession();

    expect(result.sessionId).toBe("sess-42");
    expect(methodParams(await requestsOf(rpc), "session/new")).toEqual([{ cwd: CWD, mcpServers: [] }]);
  });

  it("passes opts.mcpServers through to session/new", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", { sessionId: "sess-42" });
    const mcpServers = [
      { name: "fs", command: "mcp-fs", args: [], env: [] },
    ];

    await client.newSession({ mcpServers });

    expect(methodParams(await requestsOf(rpc), "session/new")).toEqual([{ cwd: CWD, mcpServers }]);
  });

  it("returns the configOptions from session/new", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", { sessionId: "sess-42" });

    const result = await client.newSession();

    // The fake server's session/new always answers an empty configOptions
    // array; this asserts the client surfaces session/new's configOptions
    // field on the returned object rather than dropping it.
    expect(result.configOptions).toEqual([]);
  });

  it("sends session/set_config_option after session/new for a non-default mode", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", { sessionId: "sess-42" });

    const result = await client.newSession({ mode: "smart" });

    const requests = await requestsOf(rpc);
    const methods = requests.map((entry) => entry.method);
    const newIndex = methods.indexOf("session/new");
    const setIndex = methods.indexOf("session/set_config_option");
    expect(newIndex).toBeGreaterThanOrEqual(0);
    expect(setIndex).toBeGreaterThan(newIndex);
    expect(requests[setIndex]?.params).toEqual({ sessionId: result.sessionId, configId: "mode", value: "smart" });
  });

  it("does not send set_config_option when mode is omitted or accept-edits", async () => {
    const { rpc, client } = createClient();

    await client.newSession();
    await client.newSession({ mode: "accept-edits" });

    const requests = await requestsOf(rpc);
    expect(methodParams(requests, "session/new")).toHaveLength(2);
    expect(methodParams(requests, "session/set_config_option")).toHaveLength(0);
  });
});

describe("AcpClient.prompt", () => {
  it("forwards every agent_message_chunk update before resolving and forwards blocks as given", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", {
      stopReason: "end_turn",
      script: [
        { type: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hel" } } },
        { type: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } } },
      ],
    });

    const blocks = [
      { type: "text", text: "say hello" },
      { type: "resource_link", uri: "file:///tmp/x", mimeType: "text/plain" },
    ];
    const seen: AcpUpdate[] = [];
    let settled = false;

    const reason = await client
      .prompt("sess-42", blocks, {
        onUpdate: (update) => {
          expect(settled).toBe(false);
          seen.push(update);
        },
      })
      .finally(() => {
        settled = true;
      });

    expect(reason).toBe("end_turn");
    expect(seen.map((update) => update.content?.text)).toEqual(["hel", "lo"]);
    const [params] = methodParams(await requestsOf(rpc), "session/prompt");
    expect(params.sessionId).toBe("sess-42");
    expect(params.prompt).toEqual(blocks);
  });

  it.each(["end_turn", "max_tokens", "cancelled"] as const)(
    "resolves %s from the session/prompt stopReason",
    async (stopReason) => {
      const { rpc, client } = createClient();
      await rpc.request("configure", { stopReason });

      await expect(client.prompt("sess-42", [], { onUpdate: () => {} })).resolves.toBe(stopReason);
    },
  );

  it("forwards the optional session/prompt usage to onUsage", async () => {
    const { rpc, client } = createClient();
    const usage = { totalTokens: 10, inputTokens: 8, outputTokens: 2, cachedReadTokens: 3 };
    await rpc.request("configure", { usage });

    const seen: AcpUsage[] = [];
    await client.prompt("sess-42", [], { onUpdate: () => {}, onUsage: (value) => seen.push(value) });

    expect(seen).toEqual([usage]);
  });

  it("does not call onUsage when the prompt result has no usage", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", { stopReason: "end_turn" });

    const seen: AcpUsage[] = [];
    await client.prompt("sess-42", [], { onUpdate: () => {}, onUsage: (value) => seen.push(value) });

    expect(seen).toEqual([]);
  });

  it("does not apply the transport's short request timeout to a prompt", async () => {
    const { rpc, client } = createClient({ requestTimeoutMs: 100 });
    await rpc.request("configure", { script: [{ type: "delay", ms: 300 }] });

    await expect(client.prompt("sess-42", [], { onUpdate: () => {} })).resolves.toBe("end_turn");
  });

  it("ignores sessionUpdate types the provider does not consume", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", {
      stopReason: "end_turn",
      script: [
        { type: "update", update: { sessionUpdate: "session_info_update", title: "hello" } },
        { type: "update", update: { sessionUpdate: "usage_update", used: 1, size: 2 } },
        { type: "update", update: { sessionUpdate: "config_option_update", configOptions: [] } },
        { type: "update", update: { sessionUpdate: "current_mode_update", currentModeId: "smart" } },
        { type: "update", update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
        { type: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
      ],
    });

    const seen: AcpUpdate[] = [];
    await client.prompt("sess-42", [], { onUpdate: (update) => seen.push(update) });

    // usage_update is consumed: turn.ts computes per-update usage deltas from
    // its cumulative counters. session_info/config_option/current_mode/
    // available_commands updates remain dropped.
    expect(seen.map((update) => update.sessionUpdate)).toEqual(["usage_update", "agent_message_chunk"]);
  });

  it("routes updates to the listener of the matching session", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", {
      stopReason: "end_turn",
      script: [
        { type: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "same" } } },
      ],
    });

    const a: AcpUpdate[] = [];
    const b: AcpUpdate[] = [];
    await Promise.all([
      client.prompt("sess-a", [], { onUpdate: (update) => a.push(update) }),
      client.prompt("sess-b", [], { onUpdate: (update) => b.push(update) }),
    ]);

    expect(a.map((update) => update.content.text)).toEqual(["same"]);
    expect(b.map((update) => update.content.text)).toEqual(["same"]);
  });
});

describe("AcpClient.cancel", () => {
  it("writes session/cancel for the requested sessionId", async () => {
    const { rpc, client } = createClient();

    await client.cancel("sess-cancel");

    const { notifications } = await rpc.request<{ notifications: Array<{ method: string; params: unknown }> }>(
      "getNotifications",
      {},
    );
    expect(notifications).toContainEqual({ method: "session/cancel", params: { sessionId: "sess-cancel" } });
  });
});

describe("AcpClient inbound requests", () => {
  it("answers fs/readTextFile with JSON-RPC -32601", async () => {
    const { rpc } = createClient();

    const result = await rpc.request<{ code: number }>("askReadFile", { path: "/tmp/example.txt" });

    expect(result.code).toBe(-32601);
  });

  it("answers the ACP snake_case fs/read_text_file spelling with JSON-RPC -32601 as well", async () => {
    const { rpc } = createClient();

    const result = await rpc.request<{ code: number }>("askReadFile", {
      method: "fs/read_text_file",
      path: "/tmp/example.txt",
    });

    expect(result.code).toBe(-32601);
  });

  it("answers unknown client methods with JSON-RPC -32601", async () => {
    const { rpc } = createClient();

    const result = await rpc.request<{ code: number }>("askUnknown", {});

    expect(result.code).toBe(-32601);
  });

  it("answers fs/writeTextFile with JSON-RPC -32601", async () => {
    const { rpc } = createClient();

    const result = await rpc.request<{ code: number }>("askWriteFile", { path: "/tmp/x", content: "nope" });

    expect(result.code).toBe(-32601);
  });
});

describe("AcpClient permission requests", () => {
  const permissionParams = (toolCallId: string, sessionId = "sess-42") => ({
    sessionId,
    toolCall: {
      toolCallId,
      _meta: { "cognition.ai/permissionRule": "Write(/tmp/example)" },
    },
    options: [
      { optionId: "allow_once", name: "Allow", kind: "allow_once" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
  });

  it("answers with the nested outcome envelope", async () => {
    const { rpc, client } = createClient();
    client.setPermissionHandler(async () => ({ outcome: "selected", optionId: "allow_once" }));

    const result = await rpc.request<{ answer: unknown }>("askClient", permissionParams("tool-1"));

    expect(result.answer).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
  });

  it("answers cancelled when no permission handler is registered", async () => {
    const { rpc } = createClient();

    const result = await rpc.request<{ answer: unknown }>("askClient", permissionParams("tool-1"));

    expect(result.answer).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("answers cancelled when the permission handler throws", async () => {
    const { rpc, client } = createClient();
    client.setPermissionHandler(async () => {
      throw new Error("permission UI blew up");
    });

    const result = await rpc.request<{ answer: unknown }>("askClient", permissionParams("tool-1"));

    expect(result.answer).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("enriches the request from the prior tool_call with the same toolCallId", async () => {
    const { rpc, client } = createClient();
    const rawInput = { file_path: "/tmp/example", content: "hi" };
    await rpc.request("configure", {
      stopReason: "end_turn",
      script: [
        {
          type: "update",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Wrote /tmp/example",
            kind: "edit",
            rawInput,
          },
        },
        { type: "permission", params: permissionParams("tool-1") },
      ],
    });
    const seen: PermissionRequest[] = [];
    client.setPermissionHandler(async (request) => {
      seen.push(request);
      return { outcome: "selected", optionId: "allow_once" };
    });

    await client.prompt("sess-42", [], { onUpdate: () => {} });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      sessionId: "sess-42",
      toolCall: {
        toolCallId: "tool-1",
        title: "Wrote /tmp/example",
        kind: "edit",
        rawInput,
        permissionRule: "Write(/tmp/example)",
      },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
  });

  it("passes only permissionRule when no tool_call was seen for the id", async () => {
    const { rpc, client } = createClient();
    await rpc.request("configure", {
      stopReason: "end_turn",
      script: [{ type: "permission", params: permissionParams("tool-unknown") }],
    });
    const seen: PermissionRequest[] = [];
    client.setPermissionHandler(async (request) => {
      seen.push(request);
      return { outcome: "selected", optionId: "allow_once" };
    });

    await client.prompt("sess-42", [], { onUpdate: () => {} });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.toolCall).toEqual({
      toolCallId: "tool-unknown",
      permissionRule: "Write(/tmp/example)",
    });
    expect(Object.keys(seen[0]?.toolCall ?? {}).sort()).toEqual(["permissionRule", "toolCallId"]);
  });

  it("answers cancelled when the handler returns a malformed outcome", async () => {
    const { rpc, client } = createClient();
    client.setPermissionHandler(async () => ({ outcome: "selected" }) as any);

    const result = await rpc.request<{ answer: unknown }>("askClient", permissionParams("tool-1"));

    expect(result.answer).toEqual({ outcome: { outcome: "cancelled" } });
  });
});
