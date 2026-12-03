import { mkdtemp, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliTimeoutError, listModelsJson, readAuthStatus } from "../src/cli.ts";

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

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

it("parses a signed-in status", async () => {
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
  await expect(listModelsJson({ binary: await fakeBin("", 5000), timeoutMs: 50 })).rejects.toBeInstanceOf(CliTimeoutError);
});
