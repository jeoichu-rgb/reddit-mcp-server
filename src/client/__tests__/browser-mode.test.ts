import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { browserAuth } from "../browser-auth"
import { DEFAULT_SESSION_USER_AGENT, RedditClient } from "../reddit-client"

function makeJwt(claims: { readonly exp?: number; readonly sub?: string }): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
  return `${header}.${payload}.sig`
}

describe("browser / web-session authentication", () => {
  const fetchMock = vi.fn()
  let client: RedditClient
  const validToken = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 })
  const profile = {
    name: "cookie_user",
    id: "user1",
    comment_karma: 12,
    link_karma: 8,
    created_utc: 1,
    is_mod: false,
    is_gold: false,
    is_employee: false,
  }
  const listing = { data: { children: [], after: null, before: null } }

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
    vi.spyOn(browserAuth, "hasAuth").mockReturnValue(true)
    vi.spyOn(browserAuth, "getCookieHeader").mockReturnValue("reddit_session=fixture")
    vi.spyOn(browserAuth, "getCookieVersion").mockReturnValue(1)
    vi.spyOn(browserAuth, "invalidateCache").mockImplementation(() => {})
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

  it("mints a web bearer from browser cookies and reads /api/v1/me", async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (input === "https://oauth.reddit.com/api/v1/me") {
        return new Response(JSON.stringify(profile))
      }
      return new Response("unexpected", { status: 500 })
    })

    const me = (await client.getMe()).orThrow()
    expect(me.name).toBe("cookie_user")
    expect(me.totalKarma).toBe(20)
    expect(fetchMock.mock.calls[0][0]).toBe("https://accounts.reddit.com/api/access_token")
    expect(fetchMock.mock.calls[0][1].headers.Cookie).toBe("reddit_session=fixture")
    expect(fetchMock.mock.calls[1][0]).toBe("https://oauth.reddit.com/api/v1/me")
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${validToken}`)
  })

  it("uses Android client ID and Android User-Agent for live search (including global search)", async () => {
    const androidToken = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 })
    fetchMock.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        return new Response(JSON.stringify({ access_token: androidToken }))
      }
      if (input.startsWith("https://oauth.reddit.com/search.json?")) {
        return new Response(JSON.stringify(listing))
      }
      return new Response("unexpected", { status: 500 })
    })

    const page = (await client.searchReddit("vps")).orThrow()
    expect(page.items).toEqual([])
    expect(client.isArchiveResult(page)).toBe(false)
    expect(fetchMock.mock.calls[0][1].headers["User-Agent"]).toContain("Android")
    expect(fetchMock.mock.calls[1][0]).toContain("https://oauth.reddit.com/search.json?")
    expect(fetchMock.mock.calls[1][1].headers["User-Agent"]).toContain("Android")
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${androidToken}`)
  })

  it.each(["getMyOverview", "getMySaved"] as const)(
    "%s resolves the session account from /api/v1/me",
    async (method) => {
      fetchMock.mockImplementation(async (input: string) => {
        if (input === "https://accounts.reddit.com/api/access_token") {
          return new Response(JSON.stringify({ access_token: validToken }))
        }
        if (input === "https://oauth.reddit.com/api/v1/me") {
          return new Response(JSON.stringify(profile))
        }
        return new Response(JSON.stringify(listing))
      })

      const result = await client[method]()
      expect(result.isRight()).toBe(true)
      const listingCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/user/cookie_user/"))
      expect(listingCall?.[0]).toContain(`/user/cookie_user/${method === "getMySaved" ? "saved" : "overview"}.json`)
    },
  )

  it("ignores REDDIT_USERNAME and resolves identity from /api/v1/me in session/browser mode", async () => {
    client = new RedditClient({
      authMode: "session",
      sessionCookie: "reddit_session=direct_cookie",
      clientId: "",
      clientSecret: "",
      userAgent: DEFAULT_SESSION_USER_AGENT,
      username: "stale_user",
    })
    fetchMock.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (input === "https://oauth.reddit.com/api/v1/me") {
        return new Response(JSON.stringify(profile))
      }
      return new Response(JSON.stringify(listing))
    })

    expect((await client.getMySaved()).isRight()).toBe(true)
    const savedCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/saved.json"))
    expect(savedCall?.[0]).toContain("/user/cookie_user/saved.json")
  })

  it("allows configured cookie writes over oauth.reddit.com with Bearer token", async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      return new Response("{}")
    })

    expect(client.writeAccessConfigured).toBe(true)
    expect((await client.saveContent("t3_post1")).isRight()).toBe(true)
    const saveCall = fetchMock.mock.calls.find(([url]) => url === "https://oauth.reddit.com/api/save")
    expect(saveCall).toBeDefined()
    expect(saveCall?.[1].headers.Authorization).toBe(`Bearer ${validToken}`)
  })

  it("rejects a signed-out loid token from accounts.reddit.com", async () => {
    const loidToken = makeJwt({ sub: "loid_abc123", exp: Math.floor(Date.now() / 1000) + 3600 })
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: loidToken })))
    const res = await client.getMe()
    expect(res.isLeft()).toBe(true)
    if (res.isLeft()) expect(res.value.message).toContain("signed out or expired")
  })

  it("does not declare cookie writes configured just because a password is present", () => {
    vi.mocked(browserAuth.hasAuth).mockReturnValue(false)
    client = new RedditClient({
      authMode: "browser",
      clientId: "",
      clientSecret: "",
      userAgent: DEFAULT_SESSION_USER_AGENT,
      username: "user",
      password: "password",
    })
    expect(client.writeAccessConfigured).toBe(false)
  })

  it("blocks writes before any request when the cookie file is missing", async () => {
    vi.mocked(browserAuth.hasAuth).mockReturnValue(false)
    expect(client.writeAccessConfigured).toBe(false)
    expect((await client.saveContent("post1")).isLeft()).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("retries a 401 by invalidating cache and minting a fresh bearer", async () => {
    const freshToken = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 7200 })
    let mints = 0
    let meCalls = 0
    fetchMock.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        mints += 1
        return new Response(JSON.stringify({ access_token: mints === 1 ? validToken : freshToken }))
      }
      if (input === "https://oauth.reddit.com/api/v1/me") {
        meCalls += 1
        if (meCalls === 1) return new Response("expired", { status: 401 })
        return new Response(JSON.stringify(profile))
      }
      return new Response("unexpected", { status: 500 })
    })

    expect((await client.getMe()).isRight()).toBe(true)
    expect(browserAuth.invalidateCache).toHaveBeenCalledTimes(1)
    expect(mints).toBe(2)
    expect(meCalls).toBe(2)
  })

  it("re-mints tokens when auth-state.json cookie version changes", async () => {
    const v1Token = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 })
    const v2Token = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 7200 })
    let version = 1
    let mints = 0
    vi.mocked(browserAuth.getCookieVersion).mockImplementation(() => version)
    fetchMock.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        mints += 1
        return new Response(JSON.stringify({ access_token: mints === 1 ? v1Token : v2Token }))
      }
      return new Response(JSON.stringify(profile))
    })

    expect((await client.getMe()).isRight()).toBe(true)
    expect(mints).toBe(1)

    // Same version reuses cached token
    expect((await client.getMe()).isRight()).toBe(true)
    expect(mints).toBe(1)

    // Updated auth-state.json triggers re-mint
    version = 2
    expect((await client.getMe()).isRight()).toBe(true)
    expect(mints).toBe(2)
  })

  it("browses the personalized home feed via /best.json", async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === "https://accounts.reddit.com/api/access_token") {
        return new Response(JSON.stringify({ access_token: validToken }))
      }
      if (input.startsWith("https://oauth.reddit.com/best.json?")) {
        return new Response(JSON.stringify(listing))
      }
      return new Response("unexpected", { status: 500 })
    })

    const page = (await client.browseSubreddit("", "best")).orThrow()
    expect(page.items).toEqual([])
    expect(client.isArchiveResult(page)).toBe(false)
    expect(fetchMock.mock.calls[1][0]).toContain("https://oauth.reddit.com/best.json?")
  })

  it("keeps unauthenticated auto mode on the archive path", () => {
    const anonymous = new RedditClient({ clientId: "", clientSecret: "", userAgent: "CookieTest/1.0" })
    expect(anonymous.keyless).toBe(true)
    expect(anonymous.writeAccessConfigured).toBe(false)
  })
})
