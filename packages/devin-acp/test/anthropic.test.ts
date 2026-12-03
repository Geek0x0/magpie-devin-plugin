import { describe, expect, it } from "vitest";
import { createStreamEncoder, errorResponse, parseRequest, toAcpBlocks, toolResultsOf } from "../src/anthropic.ts";

function rawEvents(raw: string): any[] {
  return raw
    .split("\n\n")
    .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
    .filter((l): l is string => !!l)
    .map((l) => JSON.parse(l.slice(6)));
}

function rawEventsMessageStart(raw: string): { data: string } {
  const f = raw.split("\n\n").find((x) => x.startsWith("event: message_start"))!;
  return { data: f.split("\n")[1].slice(6) };
}

describe("anthropic encoder", () => {
  it("never emits tool_result in the assistant message", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: true, internalTools: true, stream: true });
    events.internalTool("▸ exec ls");
    events.text("done");
    events.end("end_turn");
    const raw = await response().text();
    expect(raw).not.toContain("tool_result");
    expect(raw).toContain('"text_delta"');
  });
  it("opens and closes thinking blocks without overlap", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: true, internalTools: true, stream: true });
    events.thought("a");
    events.text("b");
    events.thought("c");
    events.internalTool("▸ t");
    events.end("end_turn");
    const idx = rawEvents(await response().text())
      .filter((e) => e.type === "content_block_start")
      .map((e) => e.index);
    expect(idx).toEqual([...idx].sort((x, y) => x - y));
    expect(new Set(idx).size).toBe(idx.length);
  });
  it("emits tool_use with the bridge id and input json delta", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true });
    events.toolUse({ bridgeCallId: "u1", name: "read_file", input: { path: "a" } });
    events.end("end_turn");
    const evs = rawEvents(await response().text());
    expect(evs.find((e) => e.content_block?.type === "tool_use").content_block).toMatchObject({ id: "u1", name: "read_file" });
    expect(evs.find((e) => e.delta?.type === "input_json_delta").delta.partial_json).toBe('{"path":"a"}');
  });
  it("forces stop_reason tool_use when a tool_use was emitted", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true });
    events.toolUse({ bridgeCallId: "u1", name: "read_file", input: {} });
    events.end("end_turn");
    const evs = rawEvents(await response().text());
    expect(evs.at(-2).delta).toMatchObject({ stop_reason: "tool_use" });
    expect(evs.at(-1).type).toBe("message_stop");
  });
  it("reports per-turn usage, not the session total", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true });
    events.usage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 0, used: 1000, size: 262144 });
    events.end("end_turn");
    const delta = rawEvents(await response().text()).find((e) => e.type === "message_delta");
    expect(delta.usage).toEqual({ input_tokens: 70, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 0 });
  });
  it("survives a cancelled body and reports the cancel", async () => {
    let cancelled = 0;
    const { events, response } = createStreamEncoder({
      model: "m", thinking: false, internalTools: true, stream: true, onCancel: () => cancelled++,
    });
    const reader = response().body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(cancelled).toBe(1);
    expect(() => events.text("late")).not.toThrow();
    expect(() => events.end("end_turn")).not.toThrow();
    expect(() => events.error(new Error("x"))).not.toThrow();
  });
  it("parses tool_result blocks", () => {
    expect(toolResultsOf([{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x", is_error: true }] }])).toEqual([
      { id: "t1", text: "x", isError: true },
    ]);
  });
  it("returns a non-stream body with the same blocks", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: false });
    events.text("hi");
    events.toolUse({ bridgeCallId: "u1", name: "n", input: { a: 1 } });
    events.end("end_turn");
    const res = response();
    expect(res.headers.get("content-type")).toContain("application/json");
    const body: any = await res.json();
    expect(body).toMatchObject({ type: "message", role: "assistant", model: "m", stop_reason: "tool_use" });
    expect(body.content).toEqual([
      { type: "text", text: "hi" },
      { type: "tool_use", id: "u1", name: "n", input: { a: 1 } },
    ]);
  });
  it("builds anthropic error bodies", async () => {
    expect(await errorResponse(401, "authentication_error", "x").json()).toMatchObject({ type: "error", error: { type: "authentication_error" } });
  });
  it("parses requests and prompt blocks defensively", () => {
    const r = parseRequest({ model: "m", system: [{ type: "text", text: "a" }, { type: "text", text: "b" }], max_completion_tokens: 5, stream: true });
    expect(r).toMatchObject({ model: "m", messages: [], tools: [], stream: true, maxTokens: 5 });
    expect(
      toAcpBlocks({ role: "user", content: [{ type: "text", text: "t" }, { type: "tool_result", tool_use_id: "x", content: "y" }] }),
    ).toEqual([{ type: "text", text: "t" }]);
    expect(toAcpBlocks({ role: "user", content: [] })).toEqual([{ type: "text", text: "" }]);
  });
  it("drops thought chunks when thinking is off", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true });
    events.thought("secret");
    events.text("hi");
    events.end("end_turn");
    const raw = await response().text();
    expect(raw).not.toContain("thinking");
    expect(raw).not.toContain("secret");
    expect(raw).toContain('"text_delta"');
  });
  it("uses the exact event names and order for a plain text turn", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true });
    events.text("hi");
    events.end("end_turn");
    const raw = await response().text();
    const frames = raw.split("\n\n").filter(Boolean);
    expect(frames.every((f) => f.startsWith("event: "))).toBe(true);
    expect(frames.map((f) => f.split("\n")[0].slice(7))).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(JSON.parse(rawEventsMessageStart(raw).data).message.usage).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
  });
  it("emits a single error frame on stream error", async () => {
    const { events, response } = createStreamEncoder({ model: "m", thinking: false, internalTools: true, stream: true });
    events.text("x");
    events.error(new Error("boom"));
    const raw = await response().text();
    const frames = raw.split("\n\n").filter(Boolean);
    const errs = frames.filter((f) => f.startsWith("event: error\n"));
    expect(errs).toHaveLength(1);
    expect(JSON.parse(errs[0].split("\n")[1].slice(6))).toEqual({ type: "error", error: { type: "api_error", message: "boom" } });
    expect(frames.at(-1)).toBe(errs[0]);
    expect(raw).not.toContain("message_delta");
    expect(raw).not.toContain("message_stop");
  });
  it("copies a string metadata.session_id and nothing else", () => {
    expect(parseRequest({ metadata: { session_id: "abc", user_id: "u" } }).metadata).toEqual({ session_id: "abc" });
    expect(parseRequest({ metadata: { session_id: 5 } }).metadata).toBeUndefined();
    expect(parseRequest({ metadata: "x" }).metadata).toBeUndefined();
  });
  it("refuses a URL image that was not downloaded instead of dropping it", () => {
    const msg = { role: "user" as const, content: [{ type: "image" as const, source: { type: "url" as const, url: "http://x/a.png" } }] };
    expect(() => toAcpBlocks(msg)).toThrow(/http:\/\/x\/a\.png/);
    expect(toAcpBlocks(msg, new Map([["http://x/a.png", { mimeType: "image/png", data: "QQ==" }]]))).toEqual([
      { type: "image", mimeType: "image/png", data: "QQ==" },
    ]);
  });
});
