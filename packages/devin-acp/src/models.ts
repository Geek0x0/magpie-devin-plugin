import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import type { Catalog, DevinSettings, ModelInfo } from "./types.ts";

/** Stage 0: 1 of 791 variants has no `max_context_tokens`. */
const DEFAULT_CONTEXT_TOKENS = 262_144;
/** Stage 0: 478 of 791 variants have no `max_output_tokens`. */
const DEFAULT_OUTPUT_TOKENS = 32_768;
const DEFAULT_MODELS_TTL_MS = 86_400_000;
const CACHE_FILE = "models.json";
const MODELS_COMMAND_TIMEOUT_MS = 30_000;
const MODELS_COMMAND_MAX_BUFFER = 16 * 1024 * 1024;

type Cost = ModelInfo["cost"];

type CachedCatalog = { fetchedAt: number; payload: unknown };

/** Injected for tests; production callers use the one-argument form. */
export type LoadCatalogDeps = {
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  run?: (binary: string, args: string[]) => Promise<string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function tokenLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function zeroCost(): Cost {
  return { input: 0, output: 0, cache: { read: 0 } };
}

/**
 * `cost_summary` segments look like `$5 / 1M Input`, `$0.5 / 1M Cached input`,
 * `$25 / 1M Output`. A leading `$` is optional so an odd-but-parseable string
 * still yields a number instead of throwing.
 */
function parsePrice(segment: string | undefined): number {
  if (segment === undefined) return 0;
  const match = /\$\s*(\d+(?:\.\d+)?)/.exec(segment) ?? /(\d+(?:\.\d+)?)/.exec(segment);
  if (match === null) return 0;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * `cost_summary` is `·`-separated. Only the first three segments are prices:
 * input, cached input, output. Any trailing `Sidekick …` segment is ignored
 * (46 of the 91 distinct captured strings carry one).
 */
function parseCost(variant: Record<string, unknown>): Cost {
  // Stage 0: the swe-2* family is `cost_tier: "Free"` with no `cost_summary`.
  if (variant.cost_tier === "Free") return zeroCost();
  const summary = variant.cost_summary;
  if (typeof summary !== "string" || summary.trim() === "") return zeroCost();

  const segments = summary.split("·").map((segment) => segment.trim());
  return {
    input: parsePrice(segments[0]),
    output: parsePrice(segments[2]),
    cache: { read: parsePrice(segments[1]) },
  };
}

function pushIdentifier(identifiers: string[], value: unknown): void {
  const identifier = nonEmptyString(value);
  if (identifier !== undefined && !identifiers.includes(identifier)) identifiers.push(identifier);
}

/**
 * Normalize `devin models list --format json` into opencode catalog entries.
 *
 * Pure: no I/O, no environment reads. A payload that is not shaped as expected
 * yields an empty catalog instead of throwing, so provider load never fails
 * hard; odd-but-parseable variants keep defaults rather than being dropped.
 */
export function parseCatalog(json: unknown): Catalog {
  if (!isRecord(json) || !Array.isArray(json.families)) return { models: [], families: [] };

  const models: ModelInfo[] = [];
  const families: string[] = [];

  for (const rawFamily of json.families) {
    if (!isRecord(rawFamily)) continue;
    const familyUID = nonEmptyString(rawFamily.family_uid) ?? nonEmptyString(rawFamily.slug) ?? "";
    // The family uid is the `family` field on every model; slug and aliases are
    // alternative identifiers for the same family and never create models.
    pushIdentifier(families, rawFamily.family_uid);
    pushIdentifier(families, rawFamily.slug);
    if (Array.isArray(rawFamily.aliases)) {
      for (const alias of rawFamily.aliases) pushIdentifier(families, alias);
    }

    if (!Array.isArray(rawFamily.variants)) continue;
    for (const rawVariant of rawFamily.variants) {
      if (!isRecord(rawVariant)) continue;
      const modelID = nonEmptyString(rawVariant.model_uid);
      // A variant without an id cannot be selected by modelID; every captured
      // variant has one. Missing limits/cost are defaulted, never dropped.
      if (modelID === undefined) continue;

      models.push({
        modelID,
        name: nonEmptyString(rawVariant.label) ?? modelID,
        family: familyUID,
        limit: {
          context: tokenLimit(rawVariant.max_context_tokens, DEFAULT_CONTEXT_TOKENS),
          output: tokenLimit(rawVariant.max_output_tokens, DEFAULT_OUTPUT_TOKENS),
        },
        cost: parseCost(rawVariant),
      });
    }
  }

  return { models, families };
}

function runDevinModels(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { encoding: "utf8", maxBuffer: MODELS_COMMAND_MAX_BUFFER, timeout: MODELS_COMMAND_TIMEOUT_MS },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

async function readCache(path: string): Promise<CachedCatalog | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(parsed) || typeof parsed.fetchedAt !== "number" || !Number.isFinite(parsed.fetchedAt)) return undefined;
    return { fetchedAt: parsed.fetchedAt, payload: parsed.payload };
  } catch {
    return undefined;
  }
}

async function writeCache(path: string, entry: CachedCatalog): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(entry), "utf8");
  await rename(temporary, path);
}

/**
 * `$XDG_CACHE_HOME/opencode-devin`, else `~/.cache/opencode-devin`. Never the
 * opencode server's working directory, which is usually the user's project.
 */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg !== undefined && xdg.startsWith("/") ? xdg : join(homedir(), ".cache");
  return join(base, "opencode-devin");
}

/**
 * Load the Devin model catalog: a fresh `models.json` in the user cache dir wins, otherwise
 * `devin models list --format json` runs and its payload is cached. Any failure
 * falls back to the stale cache and then to an empty catalog; never throws.
 */
export async function loadCatalog(settings: DevinSettings, deps: LoadCatalogDeps = {}): Promise<Catalog> {
  const cacheDir = deps.cacheDir ?? defaultCacheDir(deps.env);
  const cachePath = join(cacheDir, CACHE_FILE);
  const now = deps.now ?? Date.now;
  const ttlMs =
    Number.isFinite(settings.modelsTTLms) && settings.modelsTTLms > 0 ? settings.modelsTTLms : DEFAULT_MODELS_TTL_MS;
  const cached = await readCache(cachePath);
  const fetchedAt = now();

  if (cached !== undefined && fetchedAt - cached.fetchedAt < ttlMs) {
    return parseCatalog(cached.payload);
  }

  const run = deps.run ?? runDevinModels;
  try {
    const payload: unknown = JSON.parse(await run(settings.binary, ["models", "list", "--format", "json"]));
    const catalog = parseCatalog(payload);
    if (catalog.models.length > 0) {
      await writeCache(cachePath, { fetchedAt, payload }).catch(() => {});
      return catalog;
    }
    // An unparseable payload must not overwrite a usable stale cache.
    return cached !== undefined ? parseCatalog(cached.payload) : catalog;
  } catch {
    return cached !== undefined ? parseCatalog(cached.payload) : { models: [], families: [] };
  }
}
