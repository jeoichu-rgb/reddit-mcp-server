import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { browserAuth } from "../browser-auth"
import { DEFAULT_SESSION_USER_AGENT, RedditClient } from "../reddit-client"

function makeJwt(claims: { readonly exp?: number; readonly sub?: string }): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
  return `${header}.${payload}.sig`
}

const fixtures: Record<string, string> = {
  "/api/posts/search": "posts-search",
  "/api/posts/ids": "posts-ids",
  "/api/comments/tree": "comments-tree",
  "/api/comments/ids": "comments-ids",
  "/api/comments/search": "comments-search",
  "/api/users/search": "users-search",
  "/api/subreddits/search": "subreddits-search",
  "/api/subreddits/rules": "subreddits-rules",
}
const fixture = (name: string) => readFileSync(resolve(__dirname, `fixtures/arctic/${name}.json`), "utf8")
const publicReads = {
  user: (c: RedditClient) => c.getUser("sample"),
  subreddit: (c: RedditClient) => c.getSubredditInfo("programming"),
  rules: (c: RedditClient) => c.getSubredditRules("programming"),
  top: (c: RedditClient) => c.getTopPosts("programming"),
  browse: (c: RedditClient) => c.browseSubreddit("programming"),
  post: (c: RedditClient) => c.getPost("1xh15vv", "programming"),
  search: (c: RedditClient) => c.searchReddit("code", { subreddit: "programming" }),
  thread: (c: RedditClient) => c.getPostComments("1xh15vv", "programming"),
  more: (c: RedditClient) => c.getMoreComments("t3_1xh15vv", ["sample"]),
  userPosts: (c: RedditClient) => c.getUserPosts("sample"),
  userComments: (c: RedditClient) => c.getUserComments("sample"),
}

describe("browser / session mode with Arctic Shift archive fallback", () => {
  const fetchMock = vi.fn()
  let client: RedditClient
  let liveStatus = 403
  let archiveStatus = 200
  const validToken = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 })
  const profile = { name: "cookie_user", id: "u1", comment_karma: 1, link_karma: 2, created_utc: 1 }

  beforeEach(() => {
    liveStatus = 403
    archiveStatus = 200
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
    vi.spyOn(browserAuth, "hasAuth").mockReturnValue(true)
    vi.spyOn(browserAuth, "getCookieHeader").mockReturnValue("reddit_session=fixture")
    vi.spyOn(browserAuth, "getCookieVersion").mockReturnValue(1)
    vi.spyOn(browserAuth, "invalidateCache").mockImplementation(() => {})
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input)
      if (url.hostname === "accounts.reddit.com" && url.pathname === "/api/access_token") {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (url.hostname === "arctic-shift.photon-reddit.com") {
        return new Response(archiveStatus === 200 ? fixture(fixtures[url.pathname]) : "archive down", {
          status: archiveStatus,
        })
      }
      if (url.hostname === "oauth.reddit.com" && url.pathname === "/api/v1/me") {
        return new Response(JSON.stringify(profile))
      }
      if (url.pathname === "/api/v1/access_token") {
        return new Response(JSON.stringify({ access_token: "test-oauth", expires_in: 3600 }))
      }
      return new Response("Reddit blocked", { status: liveStatus })
    })
    client = new RedditClient({
      authMode: "browser",
      clientId: "",
      clientSecret: "",
      userAgent: DEFAULT_SESSION_USER_AGENT,
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(Object.keys(publicReads) as Array<keyof typeof publicReads>)(
    "%s falls back to Arctic Shift archive on HTTP 403 and records per-result provenance",
    async (name) => {
      const result = await publicReads[name](client)
      expect(result.isRight()).toBe(true)
      expect(client.isArchiveResult(result.orThrow())).toBe(true)
      expect(client.keyless).toBe(false)
      expect(client.writeAccessConfigured).toBe(true)
      const archiveCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("arctic-shift"))
      expect(archiveCalls.length).toBeGreaterThan(0)
      for (const [, options] of archiveCalls) {
        expect(options.headers.Cookie).toBeUndefined()
        expect(options.headers.Authorization).toBeUndefined()
      }
    },
  )

  it("marks lost top ranking and time filtering when top falls back to archive", async () => {
    const page = (await client.getTopPosts("programming", "week", 3)).orThrow()
    expect(page.source).toBe("arctic")
    expect(page.notice).toContain('not "top" ranking')
    expect(page.notice).toContain("time filter is not applied")
  })

  it("returns cached live post from recent listing when /comments/{id} returns 403", async () => {
    const livePost = {
      id: "abc123",
      title: "Live Post Title",
      author: "author1",
      subreddit: "programming",
      selftext: "Full body from live listing",
      url: "https://reddit.com/r/programming/comments/abc123/live_post_title/",
      score: 420,
      upvote_ratio: 0.95,
      num_comments: 33,
      created_utc: 1790000000,
      over_18: false,
      spoiler: false,
      edited: false,
      is_self: true,
      link_flair_text: null,
      permalink: "/r/programming/comments/abc123/live_post_title/",
      likes: null,
    }
    archiveStatus = 503
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input)
      if (url.hostname === "accounts.reddit.com") {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (url.hostname === "oauth.reddit.com" && url.pathname === "/r/programming/hot.json") {
        return new Response(JSON.stringify({ data: { children: [{ kind: "t3", data: livePost }], after: null } }))
      }
      if (url.hostname === "arctic-shift.photon-reddit.com") {
        return new Response("Technical difficulties", { status: 500 })
      }
      return new Response("Reddit blocked", { status: 403 })
    })

    const listing = (await client.browseSubreddit("programming", "hot")).orThrow()
    expect(listing.items[0].id).toBe("abc123")
    expect(client.isArchiveResult(listing)).toBe(false)

    // Opening the post hits 403 on /comments/abc123 but succeeds via recent live post cache even when archive is down.
    const post = (await client.getPost("abc123", "programming")).orThrow()
    expect(post.title).toBe("Live Post Title")
    expect(post.selftext).toBe("Full body from live listing")
    expect(client.isArchiveResult(post)).toBe(false)
  })

  it.each(["browse", "search", "userPosts", "userComments"])(
    "%s continues numeric archive cursors directly on Arctic Shift without calling Reddit",
    async (method) => {
      const cursor = "1793100000"
      const result = await (method === "browse"
        ? client.browseSubreddit("programming", "new", "week", 3, cursor)
        : method === "search"
          ? client.searchReddit("code", { subreddit: "programming", after: cursor })
          : method === "userPosts"
            ? client.getUserPosts("sample", { after: cursor })
            : client.getUserComments("sample", { after: cursor }))
      expect(result.isRight()).toBe(true)
      expect(client.isArchiveResult(result.orThrow())).toBe(true)
      expect(fetchMock.mock.calls.every(([url]) => String(url).includes("arctic-shift"))).toBe(true)
      expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get("before")).toBe(cursor)
    },
  )

  it("never silently reuses a Reddit cursor on the archive when live returns 403", async () => {
    const result = await client.browseSubreddit("programming", "new", "week", 3, "t3_live_cursor")
    expect(result.isLeft()).toBe(true)
    if (result.isLeft()) expect(result.value.message).toContain("Retry without after")
  })

  it("reads public posts from the archive directly when browser cookies are missing", async () => {
    vi.mocked(browserAuth.hasAuth).mockReturnValue(false)
    const post = (await client.getPost("1xh15vv")).orThrow()
    expect(client.isArchiveResult(post)).toBe(true)
    expect(client.writeAccessConfigured).toBe(false)
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes("arctic-shift"))).toBe(true)
  })

  it("keeps live account and archived post provenance independent under concurrency", async () => {
    const [post, account] = await Promise.all([client.getPost("1xh15vv"), client.getMe()])
    expect(client.isArchiveResult(post.orThrow())).toBe(true)
    expect(client.isArchiveResult(account.orThrow())).toBe(false)
    expect(account.orThrow().name).toBe("cookie_user")
  })

  it.each(["getMe", "getMyOverview", "getMySaved", "saveContent"] as const)(
    "%s never substitutes public archive data for a private read or write",
    async (method) => {
      fetchMock.mockImplementation(async (input: string) => {
        if (String(input).includes("accounts.reddit.com")) {
          return new Response(JSON.stringify({ access_token: validToken }))
        }
        return new Response("blocked", { status: 403 })
      })
      const result = await (method === "saveContent" ? client.saveContent("post1") : client[method]())
      expect(result.isLeft()).toBe(true)
      expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("arctic-shift"))).toBe(true)
    },
  )

  it("does not change OAuth-mode 403 behavior", async () => {
    client = new RedditClient({
      authMode: "authenticated",
      clientId: "id",
      clientSecret: "secret",
      userAgent: "Test/1.0",
    })
    const result = await client.getPost("1xh15vv")
    expect(result.isLeft()).toBe(true)
    if (result.isLeft()) expect(result.value._tag).toBe("HttpError")
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("arctic-shift"))).toBe(true)
  })
})
