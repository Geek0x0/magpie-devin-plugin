import { execFile } from "node:child_process";

/**
 * Parsed `devin auth status` result. Consumed later by the dispatch 401 path
 * (T13) and the provider contract (T12); field names are locked by the
 * Task 4 brief and must not change.
 */
export type AuthStatus = {
  signedIn: boolean;
  name?: string;
  email?: string;
  plan?: string;
  tier?: string;
  userId?: string;
};

/** The `devin` CLI binary could not be found/executed (ENOENT from execFile). */
export class CliMissingError extends Error {
  constructor(binary: string) {
    super(`devin CLI binary not found: ${binary}`);
    this.name = "CliMissingError";
  }
}

/** A `devin` CLI invocation did not complete within its timeout. */
export class CliTimeoutError extends Error {
  constructor(args: string[], timeoutMs: number) {
    super(`devin CLI command timed out after ${timeoutMs}ms: ${args.join(" ")}`);
    this.name = "CliTimeoutError";
  }
}

const MAX_BUFFER = 16 * 1024 * 1024;
const AUTH_STATUS_TIMEOUT_MS = 5000;
const AUTH_STATUS_CACHE_TTL_MS = 60_000;

/** `process.env.DEVIN_ACP_CLI_PATH || "devin"`. */
export function cliPath(): string {
  return process.env.DEVIN_ACP_CLI_PATH || "devin";
}

type ExecFileError = Error & {
  code?: string | number;
  killed?: boolean;
  signal?: string | null;
};

/**
 * Runs `binary` with `args`, resolving stdout as a string. ENOENT (binary not
 * found) becomes `CliMissingError`. An oversized output (stdout/stderr past
 * `MAX_BUFFER`) is reported by Node as `code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"`
 * and is checked for first so it is never misreported as a timeout; it becomes
 * a plain `Error` naming the 16MB limit. A real timeout (the child is killed
 * before it exits — surfaced by `execFile` as `killed: true` with
 * `signal: "SIGTERM"`) becomes `CliTimeoutError`. Any other non-zero exit is
 * returned to the caller as the raw stdout/stderr so callers can distinguish
 * "ran but reported signed-out" from "crashed".
 */
function run(binary: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
      if (err) {
        const execErr = err as ExecFileError;
        if (execErr.code === "ENOENT") {
          reject(new CliMissingError(binary));
          return;
        }
        if (execErr.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          reject(
            new Error(
              `devin CLI command produced more than the 16MB output limit: ${args.join(" ")}`,
            ),
          );
          return;
        }
        if (execErr.killed === true && execErr.signal === "SIGTERM") {
          reject(new CliTimeoutError(args, timeoutMs));
          return;
        }
        // Any other non-zero exit (e.g. `auth status` exiting non-zero while
        // signed out) still carries usable stdout/stderr; let the caller decide.
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
        return;
      }
      resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

/** Strips a trailing CR (for CRLF line endings) and surrounding whitespace. */
function cleanLine(line: string): string {
  return line.replace(/\r$/, "").trim();
}

/**
 * Parses `devin auth status` output. Presence of `Logged in` anywhere in the
 * output means signed in; labeled fields (`Plan`, `Name`, `Email`, `User ID`,
 * `Tier`) are picked up line by line. The real CLI prints an indented
 * `Label:` (colon) followed by column-aligned whitespace, e.g.
 * `  Name:              Ada`; the colon-less fixture form (`Name  Ada`) is
 * also tolerated since matching it costs nothing extra.
 */
function parseAuthStatus(stdout: string): AuthStatus {
  const signedIn = /Logged in/.test(stdout);
  if (!signedIn) return { signedIn: false };

  const status: AuthStatus = { signedIn: true };
  for (const raw of stdout.split("\n")) {
    const line = cleanLine(raw);
    if (line.length === 0) continue;
    const match = line.match(/^(Plan|Name|Email|User ID|Tier)\s*:?\s+(.+)$/i);
    if (!match) continue;
    const [, label, value] = match;
    const trimmedValue = value.trim();
    switch (label.toLowerCase()) {
      case "plan":
        status.plan = trimmedValue;
        break;
      case "name":
        status.name = trimmedValue;
        break;
      case "email":
        status.email = trimmedValue;
        break;
      case "user id":
        status.userId = trimmedValue;
        break;
      case "tier":
        status.tier = trimmedValue;
        break;
    }
  }
  return status;
}

type AuthStatusCacheEntry = { fetchedAt: number; status: AuthStatus };
const authStatusCacheByBinary = new Map<string, AuthStatusCacheEntry>();

/** Test-only hook: clears the per-binary auth status cache. */
export function __resetAuthStatusCacheForTests(): void {
  authStatusCacheByBinary.clear();
}

/**
 * Runs `devin auth status`, parsing a signed-in/signed-out `AuthStatus`.
 * Cached for 60s, keyed by the resolved binary path (so different `binary`
 * overrides — as used by tests — never share a cache slot); pass
 * `force: true` to bypass the cache (always re-runs the CLI and refreshes
 * the cache on success). 5s timeout.
 *
 * `opts.now` overrides the clock used for cache freshness checks and for the
 * timestamp stored on a fresh cache entry; it exists so tests can advance
 * "time" deterministically instead of sleeping. It does not affect the CLI
 * timeout, which is wall-clock via `execFile`.
 */
export async function readAuthStatus(opts?: {
  binary?: string;
  force?: boolean;
  now?: number;
}): Promise<AuthStatus> {
  const binary = opts?.binary ?? cliPath();
  const now = opts?.now ?? Date.now();
  const cached = authStatusCacheByBinary.get(binary);
  if (!opts?.force && cached && now - cached.fetchedAt < AUTH_STATUS_CACHE_TTL_MS) {
    return cached.status;
  }

  const { stdout } = await run(binary, ["auth", "status"], AUTH_STATUS_TIMEOUT_MS);
  const status = parseAuthStatus(stdout);
  const fetchedAt = opts?.now ?? Date.now();
  authStatusCacheByBinary.set(binary, { fetchedAt, status });
  return status;
}

/**
 * Runs `devin models list --format json`, returning the parsed JSON payload
 * as `unknown`. No caching here — `src/models.ts` owns the on-disk model
 * cache; this is the raw CLI call it is built on.
 */
export async function listModelsJson(opts?: { binary?: string; timeoutMs?: number }): Promise<unknown> {
  const binary = opts?.binary ?? cliPath();
  const timeoutMs = opts?.timeoutMs ?? AUTH_STATUS_TIMEOUT_MS;
  const command = ["models", "list", "--format", "json"];
  const { stdout } = await run(binary, command, timeoutMs);
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `devin CLI command "${[binary, ...command].join(" ")}" did not produce valid JSON: ${message}`,
    );
  }
}
