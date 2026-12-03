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
  contexts.set(key, u)
  lastKey = key
}

export function forgetUsage(key: string): void {
  contexts.delete(key)
  if (lastKey === key) {
    lastKey = undefined
  }
}

export async function buildUsage(deps: {
  readAuthStatus: () => Promise<AuthStatus>
}): Promise<UsageResult> {
  const st = await deps.readAuthStatus()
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
  if (st.name !== undefined) result.user = st.name
  return result
}
