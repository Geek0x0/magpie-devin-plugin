import type { Message } from "./types.ts";

export const IMAGE_TIMEOUT_MS = 15_000;
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export type ResolvedImage = { mimeType: string; data: string };

/** A URL image source that cannot be turned into an ACP image block; answered as 400. */
export class ImageFetchError extends Error {
  readonly url: string;
  readonly reason: string;

  constructor(url: string, reason: string) {
    super(`image ${url} could not be used: ${reason}`);
    this.name = "ImageFetchError";
    this.url = url;
    this.reason = reason;
  }
}

/** Every distinct `{type:"url"}` image source in `message`, in order. */
export function imageUrlsOf(message: Message | undefined): string[] {
  if (!message || !Array.isArray(message.content)) return [];
  const urls: string[] = [];
  for (const block of message.content) {
    if (block?.type === "image" && block.source?.type === "url" && !urls.includes(block.source.url)) {
      urls.push(block.source.url);
    }
  }
  return urls;
}

/**
 * Download one http(s) image (15s timeout, 10 MiB cap, png/jpeg/gif/webp
 * only) and return it base64-encoded. Any failure throws `ImageFetchError`.
 */
export async function fetchImage(
  url: string,
  opts: { timeoutMs?: number; maxBytes?: number; fetchImpl?: typeof fetch } = {},
): Promise<ResolvedImage> {
  const timeoutMs = opts.timeoutMs ?? IMAGE_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? IMAGE_MAX_BYTES;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ImageFetchError(url, "not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ImageFetchError(url, `unsupported scheme ${parsed.protocol.replace(/:$/, "")}`);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    let response: Response;
    try {
      response = await fetchImpl(parsed.href, { signal: ac.signal, redirect: "follow" });
    } catch (err) {
      throw new ImageFetchError(url, ac.signal.aborted ? `timed out after ${timeoutMs}ms` : String((err as Error)?.message ?? err));
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ImageFetchError(url, `HTTP ${response.status}`);
    }
    const mimeType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!IMAGE_TYPES.has(mimeType)) {
      await response.body?.cancel().catch(() => {});
      throw new ImageFetchError(url, `unsupported content type ${mimeType || "(none)"}`);
    }
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new ImageFetchError(url, `larger than ${maxBytes} bytes`);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (reader) {
      for (;;) {
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await reader.read();
        } catch (err) {
          throw new ImageFetchError(url, ac.signal.aborted ? `timed out after ${timeoutMs}ms` : String((err as Error)?.message ?? err));
        }
        if (step.done) break;
        total += step.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ImageFetchError(url, `larger than ${maxBytes} bytes`);
        }
        chunks.push(step.value);
      }
    }
    if (total === 0) throw new ImageFetchError(url, "empty body");
    return { mimeType, data: Buffer.concat(chunks).toString("base64") };
  } finally {
    clearTimeout(timer);
  }
}

/** Download every URL image of `message`; the first failure rejects with `ImageFetchError`. */
export async function resolveImages(
  message: Message | undefined,
  opts: Parameters<typeof fetchImage>[1] = {},
): Promise<Map<string, ResolvedImage>> {
  const urls = imageUrlsOf(message);
  const out = new Map<string, ResolvedImage>();
  const results = await Promise.all(urls.map((u) => fetchImage(u, opts)));
  urls.forEach((u, i) => out.set(u, results[i]));
  return out;
}
