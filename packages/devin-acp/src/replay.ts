import { createHash } from "node:crypto";
import type { ContentBlock, Message } from "./types.ts";

/** Options for {@link buildPreamble}. */
export type BuildPreambleOptions = {
  /** Total preamble byte budget (UTF-8). Default 64 KiB. */
  maxBytes?: number;
  /** Per tool-result byte cap (UTF-8), applied before the total budget. Default 2 KiB. */
  toolResultBytes?: number;
};

const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_TOOL_RESULT_BYTES = 2 * 1024;
const DEFAULT_SPLIT_MAX_BYTES = 128 * 1024;

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Truncates `text` to at most `maxBytes` UTF-8 bytes, appending "…" when cut, without splitting a surrogate pair. */
function truncateToBytes(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const marker = "…";
  const markerBytes = utf8ByteLength(marker);
  const budget = Math.max(0, maxBytes - markerBytes);
  let end = 0;
  let bytes = 0;
  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > budget) break;
    bytes += chBytes;
    end += ch.length;
  }
  return text.slice(0, end) + marker;
}

/** Returns true if `content` is a pure tool_result message (array of only tool_result blocks). */
function isToolResultMessage(content: string | ContentBlock[]): boolean {
  if (typeof content === "string") return false;
  if (content.length === 0) return false;
  return content.every((block) => block.type === "tool_result");
}

/** Joins the text blocks found in `content`, or returns the string content as-is. */
function textOf(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/**
 * sha256 hex of `{system, users}`, where `users` is, in order, the text of
 * every `role === "user"` message that is not a tool_result message.
 * Assistant messages, tool_result blocks, thinking, and images do not
 * contribute.
 */
export function historyHashOf(messages: Message[], system: string): string {
  const users = messages
    .filter((message) => message.role === "user" && !isToolResultMessage(message.content))
    .map((message) => textOf(message.content));
  const payload = JSON.stringify({ system, users });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/** Renders the string form of a tool_result's content (joining text blocks if it is a block array). */
function toolResultContentText(content: string | Array<ContentBlock>): string {
  if (typeof content === "string") return content;
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

type PreambleLine = {
  text: string;
  /** True for tool_result lines, which are candidates for per-result truncation. */
  isToolResult: boolean;
  /** Index of the owning message in the original messages array. */
  messageIndex: number;
};

function linesForMessage(message: Message, messageIndex: number, toolResultBytes: number): PreambleLine[] {
  const lines: PreambleLine[] = [];
  const roleTag = message.role === "user" ? "[user]" : "[assistant]";

  if (typeof message.content === "string") {
    if (message.content.length > 0) {
      lines.push({ text: `${roleTag} ${message.content}`, isToolResult: false, messageIndex });
    }
    return lines;
  }

  let textBuffer: string[] = [];
  const flushText = () => {
    if (textBuffer.length > 0) {
      lines.push({ text: `${roleTag} ${textBuffer.join("\n")}`, isToolResult: false, messageIndex });
      textBuffer = [];
    }
  };

  for (const block of message.content) {
    switch (block.type) {
      case "text":
        textBuffer.push(block.text);
        break;
      case "tool_use":
        flushText();
        lines.push({
          text: `[tool_use ${block.name}] ${JSON.stringify(block.input)}`,
          isToolResult: false,
          messageIndex,
        });
        break;
      case "tool_result": {
        flushText();
        const raw = toolResultContentText(block.content);
        const truncated = truncateToBytes(raw, toolResultBytes);
        lines.push({ text: `[tool_result] ${truncated}`, isToolResult: true, messageIndex });
        break;
      }
      case "image":
        flushText();
        lines.push({ text: "[image]", isToolResult: false, messageIndex });
        break;
      case "thinking":
        // thinking blocks are ignored
        break;
      default:
        break;
    }
  }
  flushText();
  return lines;
}

/**
 * Builds a replay preamble: one line per content item, in order, following
 * design §7.3's format. Tool results are truncated to `toolResultBytes`
 * first; then, if the joined preamble still exceeds `maxBytes`, the oldest
 * remaining messages (after the first user message, which is never dropped
 * or truncated) are progressively removed.
 */
export function buildPreamble(messages: Message[], opts: BuildPreambleOptions = {}): string {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const toolResultBytes = opts.toolResultBytes ?? DEFAULT_TOOL_RESULT_BYTES;

  if (messages.length === 0) return "";

  // Step 1: truncate every tool result to toolResultBytes first (applies regardless of total budget).
  const allLines: PreambleLine[] = [];
  messages.forEach((message, index) => {
    allLines.push(...linesForMessage(message, index, toolResultBytes));
  });

  const render = (lines: PreambleLine[]): string => lines.map((line) => line.text).join("\n");

  let rendered = render(allLines);
  if (utf8ByteLength(rendered) <= maxBytes) return rendered;

  // Step 2: the joined preamble exceeds maxBytes. Keep the first user message's
  // lines (never dropped/truncated) plus a shrinking tail of the remaining messages.
  const firstMessageIndex = 0;
  const firstLines = allLines.filter((line) => line.messageIndex === firstMessageIndex);
  const remainingIndices = messages.map((_, i) => i).filter((i) => i !== firstMessageIndex);

  // Start with the most recent half of the remaining messages, then keep
  // dropping the oldest remaining message until it fits (or nothing is left).
  let keepCount = Math.ceil(remainingIndices.length / 2);

  while (keepCount >= 0) {
    const keptIndices = new Set(remainingIndices.slice(remainingIndices.length - keepCount));
    const keptLines = allLines.filter((line) => line.messageIndex === firstMessageIndex || keptIndices.has(line.messageIndex));
    // keptLines from allLines preserves original order since messageIndex is monotonic in source order.
    const ordered = [...firstLines, ...keptLines.filter((line) => line.messageIndex !== firstMessageIndex)];
    rendered = render(ordered);
    if (utf8ByteLength(rendered) <= maxBytes || keepCount === 0) {
      return rendered;
    }
    keepCount -= 1;
  }

  return render(firstLines);
}

/**
 * Splits `text` into chunks whose UTF-8 byte length is each at most
 * `maxBytes`, splitting only on code-point boundaries (never inside a
 * surrogate pair). `""` returns `[""]`.
 */
export function splitBlocks(text: string, maxBytes: number = DEFAULT_SPLIT_MAX_BYTES): string[] {
  if (text.length === 0) return [""];

  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += ch;
    currentBytes += chBytes;
  }
  if (current.length > 0) chunks.push(current);

  return chunks;
}
