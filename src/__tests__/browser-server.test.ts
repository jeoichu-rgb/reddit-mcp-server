import { readFileSync } from "node:fs"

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
    vi.stubEnv("REDDIT_CACHE", "off")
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
    expect(result).toContain("Browser cookies (loaded; session not verified)")
    expect(result).toContain("Write Access: ✓ Configured (not a live permission check)")
    expect(result).toContain("Read Source: Arctic Shift archive (public content)")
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

  it("labels an archived post, hides its stale stats and never auto-upvotes it", async () => {
    const body = readFileSync(new URL("../client/__tests__/fixtures/arctic/posts-ids.json", import.meta.url), "utf8")
    state.fetch.mockResolvedValueOnce(new Response(body))
    const result = await state.tools.get("get_reddit_post")!.execute({ subreddit: "programming", post_id: "1xh15vv" })
    expect(result).toContain("**Archive mode**")
    expect(result).toContain("Not shown: the archive's scores")
    expect(result).not.toContain("## Engagement Analysis")
    expect(state.fetch).toHaveBeenCalledTimes(1)
    expect(state.fetch.mock.calls[0][0]).toContain("arctic-shift.photon-reddit.com")
  })

  it("names the archive even when a community listing is empty", async () => {
    state.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [] })))
    const result = await state.tools.get("browse_subreddit")!.execute({
      subreddit: "programming",
      sort: "new",
      time_filter: "week",
      limit: 1,
      skip_seen: false,
    })
    expect(result).toContain("No posts found")
    expect(result).toContain("**Archive mode**")
    expect(state.fetch).toHaveBeenCalledTimes(1)
    expect(state.fetch.mock.calls[0][0]).toContain("arctic-shift.photon-reddit.com")
  })

  it("does not label newest archived posts as a current top ranking", async () => {
    const body = readFileSync(new URL("../client/__tests__/fixtures/arctic/posts-search.json", import.meta.url), "utf8")
    state.fetch.mockResolvedValueOnce(new Response(body))
    const result = await state.tools.get("get_top_posts")!.execute({
      subreddit: "programming",
      time_filter: "week",
      limit: 3,
      skip_seen: false,
    })
    expect(result).toContain("# Archived Posts")
    expect(result).toContain('not "top" ranking')
    expect(result).not.toContain("# Top Posts")
  })

  it.each(["get_top_posts", "browse_subreddit"])("%s does not infer seen state from an empty archive", async (name) => {
    state.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [] })))
    const result = await state.tools.get(name)!.execute({
      subreddit: "programming",
      sort: "new",
      time_filter: "week",
      limit: 1,
      skip_seen: true,
    })
    expect(result).toContain("No posts found")
    expect(result).toContain("**Archive mode**")
    expect(result).not.toContain("have been seen")
  })

  it("labels an empty archived comment thread instead of dropping provenance", async () => {
    const body = readFileSync(new URL("../client/__tests__/fixtures/arctic/posts-ids.json", import.meta.url), "utf8")
    state.fetch.mockResolvedValueOnce(new Response(body))
    state.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [] })))
    const result = await state.tools.get("get_post_comments")!.execute({
      subreddit: "programming",
      post_id: "1xh15vv",
      sort: "best",
      limit: 1,
    })
    expect(result).toContain("No comments found")
    expect(result).toContain("**Archive mode**")
    expect(state.fetch.mock.calls.every(([url]) => String(url).includes("arctic-shift"))).toBe(true)
  })

  it("reports missing cookies and rejects writes without a network call", async () => {
    state.hasAuth.mockReturnValue(false)
    state.fetch.mockClear()
    const status = await state.tools.get("test_reddit_mcp_server")!.execute({})
    expect(status).toContain("Browser cookies (missing; session not verified)")
    expect(status).toContain("Read-only mode")
    const result = await state.tools.get("save_content")!.execute({ thing_id: "t3_post1" })
    expect(result.isError).toBe(true)
    expect(state.fetch).not.toHaveBeenCalled()
  })
})
