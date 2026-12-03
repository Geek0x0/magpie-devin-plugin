import type { AuthStatus } from "./cli.ts"

export type UsageWindow = {
  name: string
  amount?: number
  limit?: number
  unit?: "tokens"
  display?: string
}

export type UsageResult = {
  plan?: string
  user?: string
  signIn?: "expired"
  windows: UsageWindow[]
}

const contexts = new Map<string, { used: number; size: number }>()
let lastKey: string | undefined

export function recordUsage(key: string, u: { used: number; size: number }): void {
  contexts.delete(key)
  contexts.set(key, u)
  lastKey = key
}

export function forgetUsage(key: string): void {
  contexts.delete(key)
  if (lastKey === key) {
    // Fall back to the most recently recorded remaining session (Map keeps
    // insertion order; recordUsage re-inserts on every update).
    lastKey = [...contexts.keys()].at(-1)
  }
}

export async function buildUsage(deps: {
  readAuthStatus: () => Promise<AuthStatus>
}): Promise<UsageResult> {
  let st: AuthStatus
  try {
    st = await deps.readAuthStatus()
  } catch {
    // The usage card is best effort: an unreadable `devin auth status`
    // must not fail the host's usage poll.
    return { windows: [] }
  }
  if (!st.signedIn) {
    return { signIn: "expired", windows: [] }
  }
  const windows: UsageWindow[] = []
  const ctx = lastKey === undefined ? undefined : contexts.get(lastKey)
  if (ctx) {
    windows.push({
      name: "Context",
      amount: ctx.used,
      limit: ctx.size,
      unit: "tokens",
      display: `${ctx.used} / ${ctx.size} tokens`,
    })
  }
  const result: UsageResult = { windows }
  if (st.plan !== undefined) result.plan = st.plan
  const user = st.name !== undefined && st.email !== undefined ? `${st.name} <${st.email}>` : (st.name ?? st.email)
  if (user !== undefined) result.user = user
  return result
}
