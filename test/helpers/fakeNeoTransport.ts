import type { Logging } from 'homebridge'
import type { NeoSessionTransport } from '../../src/neo/session.js'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { vi } from 'vitest'

export const fixtureSystems = JSON.parse(readFileSync('test/fixtures/ac-systems.json', 'utf8'))
export const fixtureRestStatus = JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8'))
export const fixtureFullStatus = JSON.parse(readFileSync('test/fixtures/full-status.json', 'utf8'))
export const fixtureStatusChange = JSON.parse(readFileSync('test/fixtures/status-change.json', 'utf8'))

export const DEFAULT_CONNECTION_DETAILS = {
  Endpoint: '203.0.113.10',
  Port: 8883,
  Protocol: 'TLS',
  UserId: 'user-1',
}

export function createMockLog() {
  return Object.assign(vi.fn(), {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  }) as unknown as Logging & {
    debug: ReturnType<typeof vi.fn>
    info: ReturnType<typeof vi.fn>
    warn: ReturnType<typeof vi.fn>
    error: ReturnType<typeof vi.fn>
    success: ReturnType<typeof vi.fn>
  }
}

/** Minimal fake mqtt.Client matching NeoMqtt's surface (events, subscribe, publish, end). */
export class FakeMqttClient extends EventEmitter {
  subscribed: string[] = []
  published: Array<{ topic: string, payload: string }> = []
  ended = false
  publishError: Error | undefined

  constructor() {
    super()
    // Mirrors mqtt.js's own internal close handler.
    this.on('close', () => {})
  }

  subscribe(topics: string[], _opts: unknown, cb?: (err?: Error) => void): void {
    this.subscribed.push(...topics)
    cb?.()
  }

  publish(topic: string, payload: string, _opts: unknown, cb?: (err?: Error) => void): void {
    this.published.push({ topic, payload })
    cb?.(this.publishError)
  }

  end(): void {
    this.ended = true
  }
}

export function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

export interface FakeNeoTransportOptions {
  systems?: () => Promise<Response> | Response
  status?: (serial: string, init?: RequestInit) => Promise<Response> | Response
  token?: (body: URLSearchParams, init?: RequestInit) => Promise<Response> | Response
  sendCommand?: (serial: string, body: unknown, init?: RequestInit) => Promise<Response> | Response
  connectionDetails?: () => Promise<Response> | Response
  account?: () => Promise<Response> | Response
  retryDelayMs?: number
  commandDebounceMs?: number
  setpointDebounceMs?: number
}

export function createFakeNeoTransport(options: FakeNeoTransportOptions = {}) {
  let tokenCounter = 0
  const clients: FakeMqttClient[] = []
  const connectCalls: Array<{ url: string, opts: Record<string, unknown> }> = []
  const tokenRequests: URLSearchParams[] = []
  const statusRequests: string[] = []
  const sentCommands: Array<{ serial: string, body: unknown }> = []

  let systemsHandler = options.systems ?? (() => jsonResponse(structuredClone(fixtureSystems)))
  let statusHandler = options.status ?? (() => jsonResponse(structuredClone(fixtureRestStatus)))
  let tokenHandler = options.token ?? (() => jsonResponse({
    access_token: `access-token-${++tokenCounter}`,
    token_type: 'bearer',
    expires_in: 3600,
  }))
  let sendCommandHandler = options.sendCommand ?? (() => jsonResponse({ type: 'ack' }))
  let connectionDetailsHandler = options.connectionDetails ?? (() => jsonResponse(DEFAULT_CONNECTION_DETAILS))
  let accountHandler = options.account ?? (() => jsonResponse({ email: 'user@example.com', id: 'user-1', fullName: 'User' }))

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal
    if (signal?.aborted)
      throw new DOMException('Aborted', 'AbortError')

    const url = new URL(typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url)
    const run = async (): Promise<Response> => {
      if (url.pathname.endsWith('/api/v0/oauth/token')) {
        const params = init?.body instanceof URLSearchParams
          ? init.body
          : new URLSearchParams(typeof init?.body === 'string'
              ? init.body
              : '')
        tokenRequests.push(params)
        return await tokenHandler(params, init)
      }
      if (url.pathname.endsWith('/api/v0/client/ac-systems'))
        return await systemsHandler()
      if (url.pathname.endsWith('/api/v0/client/ac-systems/status/latest')) {
        const serial = url.searchParams.get('serial') ?? ''
        statusRequests.push(serial)
        return await statusHandler(serial, init)
      }
      if (url.pathname.endsWith('/api/v0/client/ac-systems/cmds/send')) {
        const serial = url.searchParams.get('serial') ?? ''
        const body = typeof init?.body === 'string'
          ? JSON.parse(init.body)
          : undefined
        sentCommands.push({ serial, body })
        return await sendCommandHandler(serial, body, init)
      }
      if (url.pathname.endsWith('/api/v0/messaging/connection/details'))
        return await connectionDetailsHandler()
      if (url.pathname.endsWith('/api/v0/client/account'))
        return await accountHandler()
      return new Response('Not Found', { status: 404 })
    }

    if (!signal)
      return run()

    return new Promise<Response>((resolve, reject) => {
      const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
      run().then(
        (res) => {
          signal.removeEventListener('abort', onAbort)
          resolve(res)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  })

  const connectImpl = vi.fn((url: string, opts: Record<string, unknown>) => {
    connectCalls.push({ url, opts })
    const client = new FakeMqttClient()
    clients.push(client)
    return client
  })

  const transport: NeoSessionTransport = {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    connectImpl: connectImpl as unknown as NonNullable<NeoSessionTransport['connectImpl']>,
    retryDelayMs: options.retryDelayMs ?? 0,
    commandDebounceMs: options.commandDebounceMs ?? 10,
    setpointDebounceMs: options.setpointDebounceMs ?? 20,
  }

  return {
    transport,
    fetchImpl,
    connectImpl,
    clients,
    connectCalls,
    tokenRequests,
    statusRequests,
    sentCommands,
    setSystemsHandler(fn: NonNullable<FakeNeoTransportOptions['systems']>) {
      systemsHandler = fn
    },
    setStatusHandler(fn: NonNullable<FakeNeoTransportOptions['status']>) {
      statusHandler = fn
    },
    setTokenHandler(fn: NonNullable<FakeNeoTransportOptions['token']>) {
      tokenHandler = fn
    },
    setSendCommandHandler(fn: NonNullable<FakeNeoTransportOptions['sendCommand']>) {
      sendCommandHandler = fn
    },
    setConnectionDetailsHandler(fn: NonNullable<FakeNeoTransportOptions['connectionDetails']>) {
      connectionDetailsHandler = fn
    },
    setAccountHandler(fn: NonNullable<FakeNeoTransportOptions['account']>) {
      accountHandler = fn
    },
  }
}
