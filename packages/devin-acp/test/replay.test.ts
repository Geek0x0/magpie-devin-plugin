import { describe, expect, it } from "vitest";
import { buildPreamble, historyHashOf, splitBlocks } from "../src/replay.ts";
import type { Message } from "../src/types.ts";

/**
 * 20 rounds after one first user message "ORIGINAL-QUESTION". Each round is an
 * assistant message containing a tool_use block (name: "read_file",
 * input: {path: "a"}) and a user message containing a tool_result block whose
 * content is "DATA" + "x".repeat(1024). The original question stays first.
 */
function manyTools(rounds: number): Message[] {
  const messages: Message[] = [{ role: "user", content: "ORIGINAL-QUESTION" }];
  for (let i = 0; i < rounds; i++) {
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `t${i}`, name: "read_file", input: { path: "a" } }],
    });
    messages.push({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: `t${i}`,
          content: "DATA" + "x".repeat(1024),
        },
      ],
    });
  }
  return messages;
}

describe("replay", () => {
  it("ignores assistant echoes and tool results in the hash", () => {
    const base: Message[] = [{ role: "user", content: "q" }];
    const h = historyHashOf(base, "sys");
    expect(historyHashOf([...base, { role: "assistant", content: "a" }], "sys")).toBe(h);
    expect(
      historyHashOf(
        [...base, { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "x" }] }],
        "sys",
      ),
    ).toBe(h);
    expect(historyHashOf([...base, { role: "user", content: "q2" }], "sys")).not.toBe(h);
  });

  it("keeps tool traces in the preamble", () => {
    const p = buildPreamble([
      { role: "user", content: "q" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "DATA" }] },
    ]);
    expect(p).toContain("[tool_use read_file]");
    expect(p).toContain("[tool_result]");
    expect(p).toContain("DATA");
  });

  it("truncates the oldest tool results first", () => {
    const p = buildPreamble(manyTools(20), { toolResultBytes: 10 });
    expect(p.indexOf("[tool_result]")).toBeGreaterThan(-1);
    expect(p).toContain("…"); // truncation marker
  });

  it("never truncates the original question", () => {
    const p = buildPreamble(manyTools(20), { maxBytes: 200 });
    expect(p).toContain("ORIGINAL-QUESTION");
  });

  it("splits an oversized prompt into blocks", () => {
    expect(splitBlocks("x".repeat(200_000)).length).toBe(2);
  });

  it("hashes a mixed text + tool_result user message by its text", () => {
    const mixed: Message = { role: "user", content: [{ type: "text", text: "MIXED" }, { type: "tool_result", tool_use_id: "x", content: "R" }] };
    const pure: Message = { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "R" }] };
    expect(historyHashOf([mixed], "")).toBe(historyHashOf([{ role: "user", content: "MIXED" }], ""));
    expect(historyHashOf([mixed], "")).not.toBe(historyHashOf([], ""));
    expect(historyHashOf([pure], "")).toBe(historyHashOf([], ""));
    expect(buildPreamble([mixed])).toContain("[user] MIXED");
  });
});
