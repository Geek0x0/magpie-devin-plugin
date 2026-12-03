import { mkdtemp, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CliMissingError,
  CliTimeoutError,
  __resetAuthStatusCacheForTests,
  listModelsJson,
  readAuthStatus,
} from "../src/cli.ts";

const tempDirs: string[] = [];

async function fakeBin(content: string, sleepMs = 0): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "devin-cli-"));
  tempDirs.push(dir);
  const path = join(dir, "fake-devin");
  const lines = content.split("\n").map((line) => `printf '%s\\n' '${line.replace(/'/g, "'\\''")}'`);
  const body = ["#!/bin/sh", ...lines, ...(sleepMs > 0 ? ["sleep 5"] : []), ""].join("\n");
  await writeFile(path, body, "utf8");
  await chmod(path, 0o755);
  return path;
}

/** A fake binary that counts how many times it has been invoked, via a counter file. */
async function countingBin(content: string): Promise<{ path: string; counterFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), "devin-cli-count-"));
  tempDirs.push(dir);
  const path = join(dir, "fake-devin");
  const counterFile = join(dir, "count");
  await writeFile(counterFile, "0", "utf8");
  const lines = content.split("\n").map((line) => `printf '%s\\n' '${line.replace(/'/g, "'\\''")}'`);
  const body = [
    "#!/bin/sh",
    `n=$(cat '${counterFile}')`,
    `n=$((n + 1))`,
    `printf '%s' "$n" > '${counterFile}'`,
    ...lines,
    "",
  ].join("\n");
  await writeFile(path, body, "utf8");
  await chmod(path, 0o755);
  return { path, counterFile };
}

async function readCount(counterFile: string): Promise<number> {
  const { readFile } = await import("node:fs/promises");
  return Number((await readFile(counterFile, "utf8")).trim());
}

beforeEach(() => {
  __resetAuthStatusCacheForTests();
});

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

const REAL_AUTH_STATUS_OUTPUT = [
  "Logged in (via Devin).",
  "",
  "Credentials:",
  "  File:              /home/kshi/.local/share/devin/credentials.toml",
  "  API server:        https://server.codeium.com",
  "",
  "User:",
  "  Name:              KAIDI SHI",
  "  Email:             kaidi.shi.1121@gmail.com",
  "  User ID:           user-60039ecfb7f4420b85af52979300b5eb",
  "",
  "Account:",
  "  Tier:              Devin Max",
  "  Plan:              Max",
  "  Team ID:           devin-team$account-4881bade42c94ab2bc11d6ba7ad4b4e6",
  "  Team membership:   Approved",
].join("\n");

it("parses the real devin auth status output", async () => {
  const st = await readAuthStatus({
    binary: await fakeBin(REAL_AUTH_STATUS_OUTPUT),
    force: true,
  });
  expect(st.signedIn).toBe(true);
  expect(st.name).toBe("KAIDI SHI");
  expect(st.email).toBe("kaidi.shi.1121@gmail.com");
  expect(st.plan).toBe("Max");
  expect(st.tier).toBe("Devin Max");
  expect(st.userId).toBe("user-60039ecfb7f4420b85af52979300b5eb");
});

it("parses a signed-in status (colon-less fixture form still tolerated)", async () => {
  const st = await readAuthStatus({
    binary: await fakeBin("Logged in (via Devin).\nPlan  Max\nName  Ada\nEmail a@b.c\nUser ID  u-1"),
    force: true,
  });
  expect(st).toEqual({ signedIn: true, name: "Ada", email: "a@b.c", plan: "Max", userId: "u-1" });
});

it("treats other output as signed out", async () => {
  expect((await readAuthStatus({ binary: await fakeBin("Not logged in"), force: true })).signedIn).toBe(false);
});

it("times out a hanging models list", async () => {
  await expect(listModelsJson({ binary: await fakeBin("", 5000), timeoutMs: 50 })).rejects.toBeInstanceOf(
    CliTimeoutError,
  );
});

it("rejects with CliMissingError for a nonexistent binary (ENOENT)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devin-cli-missing-"));
  tempDirs.push(dir);
  const missingPath = join(dir, "does-not-exist");
  await expect(readAuthStatus({ binary: missingPath, force: true })).rejects.toBeInstanceOf(CliMissingError);
});

it("wraps non-JSON stdout from listModelsJson in an error naming the command", async () => {
  await expect(listModelsJson({ binary: await fakeBin("not json at all") })).rejects.toThrow(
    /models list --format json/,
  );
});

describe("readAuthStatus 60s cache", () => {
  it("does not re-run the binary on a second call within the TTL without force", async () => {
    const { path, counterFile } = await countingBin("Logged in (via Devin).\nName:  Ada");
    const t0 = 1_000_000;
    await readAuthStatus({ binary: path, force: true, now: t0 });
    expect(await readCount(counterFile)).toBe(1);

    // Still inside the 60s TTL, no force: should be served from cache.
    const st = await readAuthStatus({ binary: path, now: t0 + 1000 });
    expect(await readCount(counterFile)).toBe(1);
    expect(st.name).toBe("Ada");
  });

  it("re-runs the binary when force is true", async () => {
    const { path, counterFile } = await countingBin("Logged in (via Devin).\nName:  Ada");
    const t0 = 1_000_000;
    await readAuthStatus({ binary: path, force: true, now: t0 });
    expect(await readCount(counterFile)).toBe(1);

    await readAuthStatus({ binary: path, force: true, now: t0 + 1000 });
    expect(await readCount(counterFile)).toBe(2);
  });

  it("re-runs the binary once the TTL has elapsed", async () => {
    const { path, counterFile } = await countingBin("Logged in (via Devin).\nName:  Ada");
    const t0 = 1_000_000;
    await readAuthStatus({ binary: path, force: true, now: t0 });
    expect(await readCount(counterFile)).toBe(1);

    await readAuthStatus({ binary: path, now: t0 + 60_001 });
    expect(await readCount(counterFile)).toBe(2);
  });

  it("keys the cache by resolved binary path, not a single global slot", async () => {
    const binA = await countingBin("Logged in (via Devin).\nName:  Ada");
    const binB = await countingBin("Logged in (via Devin).\nName:  Bea");
    const t0 = 2_000_000;

    const stA = await readAuthStatus({ binary: binA.path, force: true, now: t0 });
    const stB = await readAuthStatus({ binary: binB.path, force: true, now: t0 });
    expect(stA.name).toBe("Ada");
    expect(stB.name).toBe("Bea");

    // Second call to each (no force, still within TTL) must hit its own cache
    // entry, not the other binary's — so neither re-runs, and the values stay distinct.
    const stA2 = await readAuthStatus({ binary: binA.path, now: t0 + 1000 });
    const stB2 = await readAuthStatus({ binary: binB.path, now: t0 + 1000 });
    expect(await readCount(binA.counterFile)).toBe(1);
    expect(await readCount(binB.counterFile)).toBe(1);
    expect(stA2.name).toBe("Ada");
    expect(stB2.name).toBe("Bea");
  });
});
