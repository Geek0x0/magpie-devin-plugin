import { describe, expect, it } from "vitest"
import { buildUsage, forgetUsage, recordUsage } from "../src/usage.ts"

describe("usage", () => {
  it("never sends a used percentage", async () => {
    recordUsage("k", { used: 1200, size: 262144 })
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true, plan: "Max", name: "Ada" }) })
    expect(JSON.stringify(u)).not.toContain('"used"')
  })

  it("reports the last session context as amount/limit", async () => {
    recordUsage("k", { used: 1200, size: 262144 })
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true }) })
    expect(u.windows[0]).toMatchObject({ amount: 1200, limit: 262144, unit: "tokens" })
  })

  it("degrades to plan and user only", async () => {
    forgetUsage("k")
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true, plan: "Max", name: "Ada" }) })
    expect(u).toMatchObject({ plan: "Max", user: "Ada", windows: [] })
  })

  it("marks signIn expired when signed out", async () => {
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: false }) })
    expect(u.signIn).toBe("expired")
  })

  it("degrades to an empty card when the auth reader rejects", async () => {
    await expect(buildUsage({ readAuthStatus: async () => { throw new Error("devin missing") } })).resolves.toEqual({ windows: [] })
  })

  it("shows the email next to the name when known", async () => {
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true, name: "Ada", email: "ada@example.com" }) })
    expect(u.user).toBe("Ada <ada@example.com>")
    const e = await buildUsage({ readAuthStatus: async () => ({ signedIn: true, email: "ada@example.com" }) })
    expect(e.user).toBe("ada@example.com")
  })

  it("falls back to the latest remaining session after forgetting the last one", async () => {
    recordUsage("older", { used: 1, size: 10 })
    recordUsage("newer", { used: 2, size: 20 })
    forgetUsage("newer")
    const u = await buildUsage({ readAuthStatus: async () => ({ signedIn: true }) })
    expect(u.windows[0]).toMatchObject({ amount: 1, limit: 10 })
    forgetUsage("older")
  })
})
