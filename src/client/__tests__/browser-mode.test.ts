import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { browserAuth } from "../browser-auth"
import { RedditClient } from "../reddit-client"

describe("browser-cookie authentication", () => {
  const fetchMock = vi.fn()
  let client: RedditClient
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
    vi.spyOn(browserAuth, "getModhash").mockResolvedValue("fixture-modhash")
    client = new RedditClient({
      authMode: "browser",
      clientId: "",
      clientSecret: "",
      userAgent: "CookieTest/1.0",
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("searches all of Reddit using cookies instead of requiring a subreddit", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(listing)))
    const result = await client.searchReddit("vps")
    expect(result.isRight()).toBe(true)
    expect(client.keyless).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, options] = fetchMock.mock.calls[0]
    expect(url).toContain("https://www.reddit.com/search.json?")
    expect(options.headers.Cookie).toBe("reddit_session=fixture")
    expect(options.headers.Authorization).toBeUndefined()
  })

  it("reads the account from the browser endpoint without OAuth or username/password", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: profile })))
    const me = (await client.getMe()).orThrow()
    expect(me.name).toBe("cookie_user")
    expect(me.totalKarma).toBe(20)
    expect(fetchMock.mock.calls[0][0]).toBe("https://www.reddit.com/api/me.json")
  })

  it.each(["getMyOverview", "getMySaved"] as const)("%s resolves the cookie account", async (method) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: profile })))
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(listing)))
    const result = await client[method]()
    expect(result.isRight()).toBe(true)
    expect(fetchMock.mock.calls[1][0]).toContain(
      `/user/cookie_user/${method === "getMySaved" ? "saved" : "overview"}.json`,
    )
  })

  it("uses cookie identity for private data even if REDDIT_USERNAME names another account", async () => {
    client = new RedditClient({
      authMode: "browser",
      clientId: "",
      clientSecret: "",
      userAgent: "CookieTest/1.0",
      username: "stale_user",
    })
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: profile })))
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(listing)))
    expect((await client.getMySaved()).isRight()).toBe(true)
    expect(fetchMock.mock.calls[1][0]).toContain("/user/cookie_user/saved.json")
  })

  it("allows configured cookie writes without password credentials", async () => {
    fetchMock.mockResolvedValue(new Response("{}"))
    expect(client.writeAccessConfigured).toBe(true)
    expect((await client.saveContent("t3_post1")).isRight()).toBe(true)
    const [url, options] = fetchMock.mock.calls[0]
    expect(url).toBe("https://www.reddit.com/api/save")
    expect(options.headers.Cookie).toBe("reddit_session=fixture")
    expect(options.headers["X-Modhash"]).toBe("fixture-modhash")
  })

  it("does not declare cookie writes configured just because a password is present", () => {
    vi.mocked(browserAuth.hasAuth).mockReturnValue(false)
    client = new RedditClient({
      authMode: "browser",
      clientId: "",
      clientSecret: "",
      userAgent: "CookieTest/1.0",
      username: "user",
      password: "password",
    })
    expect(client.writeAccessConfigured).toBe(false)
  })

  it("blocks reads and writes before any request when the cookie file is missing", async () => {
    vi.mocked(browserAuth.hasAuth).mockReturnValue(false)
    expect(client.writeAccessConfigured).toBe(false)
    expect((await client.searchReddit("vps")).isLeft()).toBe(true)
    expect((await client.saveContent("post1")).isLeft()).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("rejects an anonymous browser profile even when Reddit returns HTTP 200", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: {} })))
    expect((await client.getMe()).isLeft()).toBe(true)
  })

  it("surfaces Reddit's 403 instead of silently falling back to the archive", async () => {
    fetchMock.mockResolvedValue(new Response("forbidden", { status: 403 }))
    const result = await client.searchReddit("vps")
    expect(result.isLeft()).toBe(true)
    if (result.isLeft()) expect(result.value._tag).toBe("HttpError")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("retries a 401 using refreshed cookies without an OAuth Authorization header", async () => {
    const invalidate = vi.spyOn(browserAuth, "invalidateCache")
    fetchMock.mockResolvedValueOnce(new Response("expired", { status: 401 }))
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(listing)))
    expect((await client.searchReddit("vps")).isRight()).toBe(true)
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[1][1].headers.Cookie).toBe("reddit_session=fixture")
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBeUndefined()
  })

  it("keeps unauthenticated auto mode on the archive path", () => {
    const anonymous = new RedditClient({ clientId: "", clientSecret: "", userAgent: "CookieTest/1.0" })
    expect(anonymous.keyless).toBe(true)
    expect(anonymous.writeAccessConfigured).toBe(false)
  })
})
