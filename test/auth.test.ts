import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NeoAuth, NeoAuthRevokedError } from '../src/neo/auth.js'

const BASE = 'https://nimbus.actronair.com.au'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeAuth(fetchImpl: typeof fetch, opts: { refreshToken?: string } = { refreshToken: 'refresh-1' }) {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const auth = new NeoAuth({
    baseUrl: BASE,
    clientId: 'home_assistant',
    refreshToken: opts.refreshToken,
    fetchImpl,
    log: log as never,
  })
  return { auth, log }
}

describe('neoAuth', () => {
  it('adopts a rotated refresh token for the next renewal, and says how to persist it', async () => {
    const bodies: string[] = []
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body))
      return jsonResponse({ access_token: `at-${bodies.length}`, refresh_token: 'refresh-2', expires_in: 1 })
    })
    const { auth, log } = makeAuth(fetchImpl as never)
    await auth.getAccessToken()
    auth.invalidate()
    await auth.getAccessToken()
    expect(new URLSearchParams(bodies[0]).get('refresh_token')).toBe('refresh-1')
    expect(new URLSearchParams(bodies[1]).get('refresh_token')).toBe('refresh-2')
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/re-link your account in the plugin settings/i))
  })

  it('keeps using the configured non-rotating refresh token across renewals', async () => {
    const bodies: URLSearchParams[] = []
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(init.body as URLSearchParams)
      return jsonResponse({ access_token: `at-${bodies.length}`, expires_in: 3600 })
    }) as unknown as typeof fetch

    const { auth, log } = makeAuth(fetchImpl)
    expect(await auth.getAccessToken()).toBe('at-1')
    auth.invalidate()
    expect(await auth.getAccessToken()).toBe('at-2')

    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(body.get('grant_type')).toBe('refresh_token')
      expect(body.get('refresh_token')).toBe('refresh-1')
      expect(body.get('client_id')).toBe('home_assistant')
    }
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('attaches an abort signal to every token request so a hung connection cannot block forever', async () => {
    let seenSignal: AbortSignal | undefined
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      seenSignal = init.signal as AbortSignal
      return jsonResponse({ access_token: 'at-1', expires_in: 3600 })
    }) as unknown as typeof fetch

    await makeAuth(fetchImpl).auth.getAccessToken()
    expect(seenSignal).toBeInstanceOf(AbortSignal)
  })

  it('caches the access token until the renewal margin, then renews automatically', async () => {
    let n = 0
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: `at-${++n}`, expires_in: 3600 })) as unknown as typeof fetch
    const { auth } = makeAuth(fetchImpl)

    expect(await auth.getAccessToken()).toBe('at-1')
    await vi.advanceTimersByTimeAsync(44 * 60 * 1000)
    expect(await auth.getAccessToken()).toBe('at-1')
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    // Once inside the 15-minute renewal margin, the next call mints a fresh token.
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
    expect(await auth.getAccessToken()).toBe('at-2')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('forces a fresh token immediately after invalidate() even before the renewal margin', async () => {
    let n = 0
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: `at-${++n}`, expires_in: 3600 })) as unknown as typeof fetch
    const { auth } = makeAuth(fetchImpl)

    expect(await auth.getAccessToken()).toBe('at-1')
    auth.invalidate()
    expect(await auth.getAccessToken()).toBe('at-2')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('refreshes once when several callers race past the margin', async () => {
    let n = 0
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: `at-${++n}`, expires_in: 3600 })) as unknown as typeof fetch
    const { auth } = makeAuth(fetchImpl)

    const [a, b, c] = await Promise.all([
      auth.getAccessToken(),
      auth.getAccessToken(),
      auth.getAccessToken(),
    ])
    expect([a, b, c]).toEqual(['at-1', 'at-1', 'at-1'])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('throws NeoAuthRevokedError without calling fetch when no refresh token is configured', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { auth } = makeAuth(fetchImpl, {})

    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(NeoAuthRevokedError)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    [
      'JSON error object on 400',
      jsonResponse({ error: 'invalid_grant' }, 400),
      /invalid_grant/,
    ],
    [
      'HTTP 401 with empty body',
      new Response('', { status: 401 }),
      /HTTP 401/,
    ],
    [
      'HTTP 400 with JSON null body',
      jsonResponse(null, 400),
      /HTTP 400/,
    ],
  ])('throws NeoAuthRevokedError when the grant is rejected (%s)', async (_label, response, detail) => {
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch
    const { auth } = makeAuth(fetchImpl)

    const err = await auth.getAccessToken().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NeoAuthRevokedError)
    expect((err as Error).message).toMatch(detail)
  })

  it('throws a retryable error on transient HTTP failure and allows a subsequent retry', async () => {
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls++
      return calls === 1
        ? new Response('upstream unavailable', { status: 503 })
        : jsonResponse({ access_token: 'at-recovered', expires_in: 3600 })
    }) as unknown as typeof fetch
    const { auth } = makeAuth(fetchImpl)

    const err = await auth.getAccessToken().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(NeoAuthRevokedError)
    expect((err as Error).message).toMatch(/HTTP 503/)

    await expect(auth.getAccessToken()).resolves.toBe('at-recovered')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})
