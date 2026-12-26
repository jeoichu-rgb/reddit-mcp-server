import { readFileSync } from "node:fs"

import { Left, Right } from "functype"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { HttpError } from "../client/errors"
import { RedditClient } from "../client/reddit-client"

function makeJwt(claims: { readonly exp?: number; readonly sub?: string }): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
  return `${header}.${payload}.sig`
}

const validToken = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 })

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
    getCookieVersion: () => 1,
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

  afterEach(() => {
    vi.restoreAllMocks()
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

  it("reports session cookies and configured writes without contacting Reddit", async () => {
    state.hasAuth.mockReturnValue(true)
    const result = await state.tools.get("test_reddit_mcp_server")!.execute({})
    expect(result).toContain("Browser session cookies (loaded; session not verified)")
    expect(result).toContain("Write Access: ✓ Configured (not a live permission check)")
    expect(result).toContain("Web session (OAuth bearer from browser cookie, with Arctic Shift archive fallback)")
    expect(state.fetch).not.toHaveBeenCalled()
  })

  it("lets cookie-authenticated writes reach oauth.reddit.com with a minted bearer", async () => {
    state.fetch.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      return new Response("{}")
    })
    const result = await state.tools.get("save_content")!.execute({ thing_id: "t3_post1" })
    expect(result).toContain("Content Saved Successfully")
    const saveCall = state.fetch.mock.calls.find(([url]) => url === "https://oauth.reddit.com/api/save")
    expect(saveCall).toBeDefined()
  })

  it("labels an archived post on live 403, hides stale stats and auto-upvotes it as reading history", async () => {
    const vote = vi.spyOn(RedditClient.prototype, "vote").mockResolvedValue(Right(undefined))
    const body = readFileSync(new URL("../client/__tests__/fixtures/arctic/posts-ids.json", import.meta.url), "utf8")
    state.fetch.mockImplementation(async (input: string) => {
      if (String(input).includes("accounts.reddit.com")) {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (String(input).includes("arctic-shift.photon-reddit.com")) {
        return new Response(body)
      }
      return new Response("blocked", { status: 403 })
    })
    const result = await state.tools.get("get_reddit_post")!.execute({ subreddit: "programming", post_id: "1xh15vv" })
    expect(result).toContain("**Archive mode**")
    expect(result).toContain("Not shown: the archive's scores")
    expect(result).not.toContain("## Engagement Analysis")
    const post = JSON.parse(body).data[0]
    expect(vote).toHaveBeenCalledWith(`t3_${post.id}`, 1)
  })

  it.each(["denied", "rejected"])("still returns an archived post when its auto-upvote is %s", async (failure) => {
    const vote = vi.spyOn(RedditClient.prototype, "vote")
    if (failure === "denied") vote.mockResolvedValue(Left(new HttpError(403, "vote blocked")))
    else vote.mockRejectedValue(new Error("network unavailable"))
    const body = readFileSync(new URL("../client/__tests__/fixtures/arctic/posts-ids.json", import.meta.url), "utf8")
    state.fetch.mockImplementation(async (input: string) => {
      if (String(input).includes("accounts.reddit.com")) {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (String(input).includes("arctic-shift.photon-reddit.com")) {
        return new Response(body)
      }
      return new Response("blocked", { status: 403 })
    })
    const result = await state.tools.get("get_reddit_post")!.execute({ subreddit: "programming", post_id: "1xh15vv" })
    expect(result).toContain("**Archive mode**")
    expect(vote).toHaveBeenCalledTimes(1)
  })

  it("reads an archived post without trying to vote when cookies are missing", async () => {
    state.hasAuth.mockReturnValue(false)
    const vote = vi.spyOn(RedditClient.prototype, "vote")
    const body = readFileSync(new URL("../client/__tests__/fixtures/arctic/posts-ids.json", import.meta.url), "utf8")
    state.fetch.mockResolvedValueOnce(new Response(body))
    const result = await state.tools.get("get_reddit_post")!.execute({ subreddit: "programming", post_id: "1xh15vv" })
    expect(result).toContain("**Archive mode**")
    expect(vote).not.toHaveBeenCalled()
  })

  it("falls back to archive comments on live 403 and labels archive provenance", async () => {
    const body = readFileSync(new URL("../client/__tests__/fixtures/arctic/posts-ids.json", import.meta.url), "utf8")
    state.fetch.mockImplementation(async (input: string) => {
      if (String(input).includes("accounts.reddit.com")) {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (String(input).includes("arctic-shift.photon-reddit.com/api/posts/ids")) {
        return new Response(body)
      }
      if (String(input).includes("arctic-shift.photon-reddit.com/api/comments/tree")) {
        return new Response(JSON.stringify({ data: [] }))
      }
      return new Response("blocked", { status: 403 })
    })
    const result = await state.tools.get("get_post_comments")!.execute({
      subreddit: "programming",
      post_id: "1xh15vv",
      sort: "best",
      limit: 1,
    })
    expect(result).toContain("No comments found")
    expect(result).toContain("**Archive mode**")
  })

  it("reports missing cookies and rejects writes without a network call", async () => {
    state.hasAuth.mockReturnValue(false)
    state.fetch.mockClear()
    const status = await state.tools.get("test_reddit_mcp_server")!.execute({})
    expect(status).toContain("Browser session cookies (missing; session not verified)")
    expect(status).toContain("Read-only mode")
    const result = await state.tools.get("save_content")!.execute({ thing_id: "t3_post1" })
    expect(result.isError).toBe(true)
    expect(state.fetch).not.toHaveBeenCalled()
  })
})
