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

type ExecFileError = Error & { code?: string | number; killed?: boolean; signal?: string | null };

/**
 * Runs `binary` with `args`, resolving stdout as a string. ENOENT (binary not
 * found) becomes `CliMissingError`; a timeout (the child is killed before it
 * exits — surfaced by `execFile` as `killed: true`/`signal: "SIGTERM"` with no
 * `code`, or occasionally `code === null`) becomes `CliTimeoutError`. Any other
 * non-zero exit is returned to the caller as the raw stdout/stderr so callers
 * can distinguish "ran but reported signed-out" from "crashed".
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
        if (execErr.killed === true || execErr.signal === "SIGTERM") {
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
 * output means signed in; labeled fields (`Plan`, `Name`, `Email`, `User ID`)
 * are picked up line by line, tolerant of the multi-space column alignment
 * the CLI prints (e.g. `Plan  Max`).
 */
function parseAuthStatus(stdout: string): AuthStatus {
  const signedIn = /Logged in/.test(stdout);
  if (!signedIn) return { signedIn: false };

  const status: AuthStatus = { signedIn: true };
  for (const raw of stdout.split("\n")) {
    const line = cleanLine(raw);
    if (line.length === 0) continue;
    const match = line.match(/^(Plan|Name|Email|User ID|Tier)\s{1,}(.+)$/i);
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
let authStatusCache: AuthStatusCacheEntry | undefined;

/**
 * Runs `devin auth status`, parsing a signed-in/signed-out `AuthStatus`.
 * Cached for 60s; pass `force: true` to bypass the cache (always re-runs the
 * CLI and refreshes the cache on success). 5s timeout.
 */
export async function readAuthStatus(opts?: { binary?: string; force?: boolean }): Promise<AuthStatus> {
  const now = Date.now();
  if (!opts?.force && authStatusCache && now - authStatusCache.fetchedAt < AUTH_STATUS_CACHE_TTL_MS) {
    return authStatusCache.status;
  }

  const binary = opts?.binary ?? cliPath();
  const { stdout } = await run(binary, ["auth", "status"], AUTH_STATUS_TIMEOUT_MS);
  const status = parseAuthStatus(stdout);
  authStatusCache = { fetchedAt: now, status };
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
  const { stdout } = await run(binary, ["models", "list", "--format", "json"], timeoutMs);
  return JSON.parse(stdout);
}
