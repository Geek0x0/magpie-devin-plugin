import { AcpRpcError } from "./acp/rpc.ts"
import { CliMissingError, CliTimeoutError } from "./cli.ts"
import { ImageFetchError } from "./images.ts"

export type Classified = { status: number; type: string; message: string; headers?: Record<string, string> }

const SANDBOX_HINT = "devin sandbox failed to start; install bubblewrap or disable sandbox"
const SANDBOX = /bwrap|bubblewrap|sandbox/i

const MODEL_UNAVAILABLE = "model is not offered by this Devin session; refresh the model list"

/**
 * A sandbox hint only fits a startup/transport failure: the child died or
 * the transport broke, or a plain (non-RPC) error such as a spawn failure.
 * A well-formed RPC error reply from a running server is about the request,
 * even when its text happens to mention "sandbox".
 */
function isStartupFailure(err: unknown): boolean {
  if (err instanceof CliMissingError || err instanceof CliTimeoutError) return true
  if (err instanceof AcpRpcError) return err.transport || err.code === -32002 || err.code === -32003
  return true
}

export function classify(err: unknown): Classified {
  const message = String((err as { message?: unknown } | null)?.message ?? err)
  if (err instanceof ImageFetchError) return { status: 400, type: "invalid_request_error", message }
  if (err instanceof AcpRpcError && err.code === -32602) {
    return { status: 400, type: "invalid_request_error", message: MODEL_UNAVAILABLE }
  }
  if (err instanceof CliMissingError) return { status: 503, type: "api_error", message: "devin CLI not found" }
  if (err instanceof CliTimeoutError) return { status: 503, type: "overloaded_error", message }
  if (SANDBOX.test(message) && isStartupFailure(err)) {
    return { status: 503, type: "api_error", message: `${SANDBOX_HINT}: ${message}` }
  }
  if (err instanceof AcpRpcError) {
    if (/ENOENT/.test(message)) return { status: 503, type: "api_error", message: "devin CLI not found" }
    if (err.transport || err.code === -32003 || /ACP child exited/i.test(message)) {
      return { status: 503, type: "overloaded_error", message }
    }
  }
  if (/timed out/i.test(message) || /ACP child exited/i.test(message)) {
    return { status: 503, type: "overloaded_error", message }
  }
  return { status: 500, type: "api_error", message }
}
