import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  tools: new Map<string, { execute: (args: any) => Promise<any> }>(),
  start: vi.fn().mockResolvedValue(undefined),
  hasAuth: vi.fn().mockReturnValue(true),
  fetch: vi.fn(),
}))

vi.mock("somamcp/node", () => ({
  createServer: () => ({
    addTool: (tool: any) => state.tools.set(tool.name, tool),
    start: state.start,
  }),
  getRequestHeader: vi.fn(),
}))

vi.mock("../client/browser-auth", () => ({
  browserAuth: {
    hasAuth: state.hasAuth,
    getCookieHeader: () => "reddit_session=fixture",
    getModhash: async () => "fixture-modhash",
    invalidateCache: vi.fn(),
  },
}))

describe("browser-mode MCP tool registration", () => {
  const originalInt = process.listeners("SIGINT")
  const originalTerm = process.listeners("SIGTERM")

  beforeAll(async () => {
    vi.stubEnv("REDDIT_AUTH_MODE", "browser")
    for (const name of ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USERNAME", "REDDIT_PASSWORD"]) {
      vi.stubEnv(name, "")
    }
    vi.stubEnv("OAUTH_ENABLED", "false")
    vi.stubEnv("REDDIT_SAFE_MODE", "off")
    vi.stubGlobal("fetch", state.fetch)
    await import("../index")
    await vi.waitFor(() => expect(state.start).toHaveBeenCalled())
  })

  beforeEach(() => {
    state.hasAuth.mockReturnValue(true)
    state.fetch.mockReset()
  })

  afterAll(() => {
    for (const listener of process.listeners("SIGINT")) {
      if (!originalInt.includes(listener)) process.removeListener("SIGINT", listener)
    }
    for (const listener of process.listeners("SIGTERM")) {
      if (!originalTerm.includes(listener)) process.removeListener("SIGTERM", listener)
    }
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it("reports cookies and configured writes without falsely claiming OAuth or a verified session", async () => {
    state.hasAuth.mockReturnValue(true)
    const result = await state.tools.get("test_reddit_mcp_server")!.execute({})
    expect(result).toContain("Reddit browser cookies (loaded; session not verified)")
    expect(result).toContain("Write Access: ✓ Configured (not a live permission check)")
    expect(result).not.toContain("Keyless")
    expect(result).not.toContain("Reddit API (OAuth)")
    expect(state.fetch).not.toHaveBeenCalled()
  })

  it("lets cookie-authenticated writes reach the client instead of requiring password env vars", async () => {
    state.fetch.mockResolvedValueOnce(new Response("{}"))
    const result = await state.tools.get("save_content")!.execute({ thing_id: "t3_post1" })
    expect(result).toContain("Content Saved Successfully")
    expect(state.fetch.mock.calls[0][0]).toBe("https://www.reddit.com/api/save")
  })

  it("reports missing cookies and rejects writes without a network call", async () => {
    state.hasAuth.mockReturnValue(false)
    state.fetch.mockClear()
    const status = await state.tools.get("test_reddit_mcp_server")!.execute({})
    expect(status).toContain("Reddit browser cookies (missing; session not verified)")
    expect(status).toContain("Read-only mode")
    const result = await state.tools.get("save_content")!.execute({ thing_id: "t3_post1" })
    expect(result.isError).toBe(true)
    expect(state.fetch).not.toHaveBeenCalled()
  })
})
