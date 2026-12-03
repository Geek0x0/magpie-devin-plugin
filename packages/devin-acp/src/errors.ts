import { AcpRpcError } from "./acp/rpc.ts"
import { CliMissingError, CliTimeoutError } from "./cli.ts"

export type Classified = { status: number; type: string; message: string; headers?: Record<string, string> }

const MODEL_UNAVAILABLE = "model is not offered by this Devin session; refresh the model list"

export function classify(err: unknown): Classified {
  const message = String((err as { message?: unknown } | null)?.message ?? err)
  if (err instanceof CliMissingError) return { status: 503, type: "api_error", message: "devin CLI not found" }
  if (err instanceof CliTimeoutError) return { status: 503, type: "overloaded_error", message }
  if (err instanceof AcpRpcError) {
    if (err.code === -32602) return { status: 400, type: "invalid_request_error", message: MODEL_UNAVAILABLE }
    if (/ENOENT/.test(message)) return { status: 503, type: "api_error", message: "devin CLI not found" }
    if (err.transport || err.code === -32003 || /ACP child exited/i.test(message)) {
      return { status: 503, type: "overloaded_error", message }
    }
  }
  if (/bwrap|sandbox/i.test(message) || /timed out/i.test(message) || /ACP child exited/i.test(message)) {
    return { status: 503, type: "overloaded_error", message }
  }
  return { status: 500, type: "api_error", message }
}
