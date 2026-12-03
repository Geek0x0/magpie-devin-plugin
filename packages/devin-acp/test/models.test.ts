import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { defaultCacheDir, loadCatalog, parseCatalog } from "../src/models.ts";
import type { Catalog, DevinSettings } from "../src/types.ts";

const FIXTURES = new URL("./fixtures/", import.meta.url);

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL(name, FIXTURES)), "utf8"));
}

function realPayload(): any {
  return JSON.parse(readFileSync(fileURLToPath(new URL("devin-models-real.json", FIXTURES)), "utf8"));
}

function modelByID(catalog: Catalog, modelID: string) {
  const model = catalog.models.find((entry) => entry.modelID === modelID);
  expect(model, `model ${modelID} missing from catalog`).toBeDefined();
  return model!;
}

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "devin-models-"));
  tempDirs.push(dir);
  return dir;
}

function settings(overrides: Partial<DevinSettings> = {}): DevinSettings {
  return {
    binary: "devin",
    permissionMode: "normal",
    sessionMode: "accept-edits",
    sandbox: false,
    processModel: "in-process",
    modelsTTLms: 86_400_000,
    maxProcesses: 2,
    idleTTLms: 60_000,
    extraArgs: [],
    cloud: false,
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describe("parseCatalog cost", () => {
  it("maps a free variant with no cost_summary to zero cost and keeps its limits", () => {
    const catalog = parseCatalog(fixture("devin-models-free.json"));
    const model = modelByID(catalog, "swe-2-1-medium");

    expect(model).toMatchObject({
      modelID: "swe-2-1-medium",
      name: "SWE-2.1 Medium",
      family: "swe-2-1",
      limit: { context: 262144, output: 65536 },
      cost: { input: 0, output: 0, cache: { read: 0 } },
    });
  });

  it("defaults a non-free variant with no cost_summary to zero cost without throwing", () => {
    const catalog = parseCatalog(fixture("devin-models-free.json"));
    const model = modelByID(catalog, "swe-2-1-low-lightning");

    expect(model.cost).toEqual({ input: 0, output: 0, cache: { read: 0 } });
  });

  it("parses a paid cost_summary into USD per 1M tokens", () => {
    const catalog = parseCatalog(fixture("devin-models-paid.json"));
    const model = modelByID(catalog, "claude-opus-5-medium");

    expect(model.cost).toEqual({ input: 5, output: 25, cache: { read: 0.5 } });
    expect(model.limit).toEqual({ context: 1000000, output: 128000 });
  });

  it("ignores a trailing Sidekick segment instead of parsing it as a price", () => {
    const catalog = parseCatalog(fixture("devin-models-paid.json"));
    const model = modelByID(catalog, "fusion-claude-opus-5-5-medium-fast-sidekick-swe-2-medium");

    expect(model.cost).toEqual({ input: 8, output: 40, cache: { read: 0.4 } });
  });
});

describe("parseCatalog families and aliases", () => {
  it("records the family slug and alias without creating duplicate models", () => {
    const payload = fixture("devin-models-aliases.json") as any;
    const variantCount = payload.families.reduce((sum: number, family: any) => sum + family.variants.length, 0);
    const catalog = parseCatalog(payload);

    expect(catalog.models).toHaveLength(variantCount);
    expect(new Set(catalog.models.map((model) => model.modelID)).size).toBe(variantCount);
    expect(catalog.families).toContain("swe-2");
    expect(catalog.families).toContain("swe");
  });
});

describe("parseCatalog limits", () => {
  it("defaults missing limits without dropping the variant", () => {
    const catalog = parseCatalog(realPayload());

    const adaptive = modelByID(catalog, "adaptive");
    expect(adaptive.limit).toEqual({ context: 262144, output: 32768 });

    const fusion = modelByID(catalog, "fusion-claude-opus-5-5-medium-sidekick-swe-2-medium");
    expect(fusion.limit).toEqual({ context: 1000000, output: 32768 });
  });
});

describe("parseCatalog against the captured payload", () => {
  it("emits one model per captured variant", () => {
    const payload = realPayload();
    const captured = payload.families.reduce((sum: number, family: any) => sum + family.variants.length, 0);

    expect(parseCatalog(payload).models).toHaveLength(captured);
  });

  it("produces finite, non-negative costs and positive integer limits for every variant", () => {
    const catalog = parseCatalog(realPayload());

    expect(catalog.models.length).toBeGreaterThan(0);
    for (const model of catalog.models) {
      expect(Number.isInteger(model.limit.context) && model.limit.context > 0, model.modelID).toBe(true);
      expect(Number.isInteger(model.limit.output) && model.limit.output > 0, model.modelID).toBe(true);
      for (const value of [model.cost.input, model.cost.output, model.cost.cache.read]) {
        expect(Number.isFinite(value) && value >= 0, model.modelID).toBe(true);
      }
    }
    expect(new Set(catalog.models.map((model) => model.modelID)).size).toBe(catalog.models.length);
    expect(new Set(catalog.families).size).toBe(catalog.families.length);
  });

  it("returns an empty catalog instead of throwing when the payload is not shaped as expected", () => {
    for (const payload of [null, undefined, [], "nope", 42, {}, { families: "nope" }, { families: [null, 42, {}] }]) {
      expect(() => parseCatalog(payload)).not.toThrow();
      expect(parseCatalog(payload)).toEqual({ models: [], families: [] });
    }
  });
});

describe("loadCatalog", () => {
  it("uses a fresh cache without running the devin binary", async () => {
    const cacheDir = await tempDir();
    const now = 1_700_000_000_000;
    const payload = fixture("devin-models-paid.json");
    await writeFile(join(cacheDir, "models.json"), JSON.stringify({ fetchedAt: now, payload }), "utf8");

    const catalog = await loadCatalog(settings(), {
      cacheDir,
      now: () => now,
      run: async () => {
        throw new Error("devin must not run while the cache is fresh");
      },
    });

    expect(catalog.models.map((model) => model.modelID)).toEqual(["claude-opus-5-medium", "fusion-claude-opus-5-5-medium-fast-sidekick-swe-2-medium"]);
  });

  it("refreshes an expired cache and writes the new payload", async () => {
    const cacheDir = await tempDir();
    const now = 1_700_000_000_000;
    await writeFile(join(cacheDir, "models.json"), JSON.stringify({ fetchedAt: now - 86_400_001, payload: { families: [] } }), "utf8");
    const calls: string[][] = [];

    const catalog = await loadCatalog(settings(), {
      cacheDir,
      now: () => now,
      run: async (_binary, args) => {
        calls.push(args);
        return JSON.stringify(fixture("devin-models-free.json"));
      },
    });

    expect(calls).toEqual([["models", "list", "--format", "json"]]);
    expect(catalog.models.map((model) => model.modelID)).toEqual(["swe-2-1-medium", "swe-2-1-low-lightning"]);

    const cached = JSON.parse(await readFile(join(cacheDir, "models.json"), "utf8"));
    expect(cached).toEqual({ fetchedAt: now, payload: fixture("devin-models-free.json") });
  });

  it("falls back to the stale cache when the binary fails, and to an empty catalog when nothing is cached", async () => {
    const cacheDir = await tempDir();
    const now = 1_700_000_000_000;
    await writeFile(join(cacheDir, "models.json"), JSON.stringify({ fetchedAt: now - 2 * 86_400_000, payload: fixture("devin-models-aliases.json") }), "utf8");
    const failing = async () => {
      throw new Error("devin: command not found");
    };

    const stale = await loadCatalog(settings(), { cacheDir, now: () => now, run: failing });
    expect(stale.models).toHaveLength(2);

    const emptyDir = join(cacheDir, "empty");
    await mkdir(emptyDir, { recursive: true });
    const empty = await loadCatalog(settings(), { cacheDir: emptyDir, now: () => now, run: failing });
    expect(empty).toEqual({ models: [], families: [] });
  });

  it("returns an empty catalog when the binary prints malformed JSON", async () => {
    const cacheDir = await tempDir();
    const catalog = await loadCatalog(settings(), {
      cacheDir,
      now: () => 1_700_000_000_000,
      run: async () => "not json",
    });

    expect(catalog).toEqual({ models: [], families: [] });
  });

  it("caches under $XDG_CACHE_HOME/opencode-devin, never the working directory", async () => {
    const xdg = await tempDir();
    const now = 1_700_000_000_000;

    await loadCatalog(settings(), {
      env: { XDG_CACHE_HOME: xdg },
      now: () => now,
      run: async () => JSON.stringify(fixture("devin-models-free.json")),
    });

    const cached = JSON.parse(await readFile(join(xdg, "opencode-devin", "models.json"), "utf8"));
    expect(cached.fetchedAt).toBe(now);
    expect(defaultCacheDir({ XDG_CACHE_HOME: xdg })).toBe(join(xdg, "opencode-devin"));
  });

  it("falls back to ~/.cache/opencode-devin without (or with a relative) XDG_CACHE_HOME", () => {
    expect(defaultCacheDir({})).toBe(join(homedir(), ".cache", "opencode-devin"));
    expect(defaultCacheDir({ XDG_CACHE_HOME: "relative" })).toBe(join(homedir(), ".cache", "opencode-devin"));
  });
});
