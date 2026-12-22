import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NeoMqtt } from '../src/neo/mqtt.js'
import { StatusResponseSchema } from '../src/neo/schemas.js'
import { NeoState } from '../src/neo/state.js'

const restStatus = StatusResponseSchema.parse(JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8')))
const fullStatusPush = JSON.parse(readFileSync('test/fixtures/full-status.json', 'utf8'))
const statusChangePush = JSON.parse(readFileSync('test/fixtures/status-change.json', 'utf8'))

const SERIAL = '22h09780'
const CONNECTION_DETAILS = {
  Endpoint: '203.0.113.10',
  Port: 8883,
  Protocol: 'TLS',
  UserId: 'user-1',
}

const logMocks = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}
const log = logMocks as never

/** Minimal fake mqtt.Client: enough surface for NeoMqtt (on/subscribe/end/removeAllListeners). */
class FakeClient extends EventEmitter {
  subscribed: string[] = []
  ended = false
  /** Mirrors mqtt.js: its own constructor-registered 'close' listener clears connackTimer. */
  internalCloseRuns = 0
  constructor() {
    super()
    this.on('close', () => {
      this.internalCloseRuns++
    })
  }

  subscribe(topics: string[], _opts: unknown, cb?: (err?: Error) => void): void {
    this.subscribed.push(...topics)
    cb?.()
  }

  end(): void {
    this.ended = true
  }

  published: Array<{ topic: string, payload: string }> = []
  publishError: Error | undefined
  publish(topic: string, payload: string, _opts: unknown, cb?: (err?: Error) => void): void {
    this.published.push({ topic, payload })
    cb?.(this.publishError)
  }
}

function makeConnectImpl(clients: FakeClient[] = []) {
  const calls: Array<{ url: string, opts: Record<string, unknown> }> = []
  const impl = vi.fn((url: string, opts: Record<string, unknown>) => {
    calls.push({ url, opts })
    const client = new FakeClient()
    clients.push(client)
    return client
  })
  return { impl, calls, clients }
}

function buildRest(getStatusImpl?: () => Promise<typeof restStatus>, accountEmail = 'user@example.com') {
  return {
    getConnectionDetails: vi.fn(async () => CONNECTION_DETAILS),
    getStatus: vi.fn(getStatusImpl ?? (async () => restStatus)),
    getAccount: vi.fn(async () => ({ email: accountEmail, id: 'user-1', fullName: 'User' })),
  }
}

function buildAuth(tokenImpl?: () => Promise<string>) {
  return {
    getAccessToken: vi.fn(tokenImpl ?? (async () => 'token-1')),
    invalidate: vi.fn(),
  }
}

describe('neoMqtt', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('applies a full-status push by replacing state', async () => {
    const state = new NeoState()
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    client.emit('message', `${base}/full-status`, Buffer.from(JSON.stringify(fullStatusPush)))

    expect(state.ready).toBe(true)
    expect(state.get('UserAirconSettings.Mode')).toBe(fullStatusPush.event.UserAirconSettings.Mode)
    // A full-status push must not itself trigger a REST resync.
    expect(rest.getStatus).not.toHaveBeenCalled()
  })

  it('applies a status-change delta', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    client.emit('message', `${base}/status-change`, Buffer.from(JSON.stringify(statusChangePush)))

    expect(state.get('UserAirconSettings.TemperatureSetpoint_Cool_oC')).toBe(22.5)
    expect(rest.getStatus).not.toHaveBeenCalled()
  })

  it('does not resync for an unknown field the plugin does not read (normal broker traffic)', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    client.emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
      event: { 'type': 'status-change-broadcast', 'RemoteZoneInfo[0].ZonePosition': 50 },
    })))
    await vi.advanceTimersByTimeAsync(0)

    expect(rest.getStatus).not.toHaveBeenCalled()
  })

  it('triggers a REST resync when a status-change delta has an invalid value on a known field', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    client.emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
      event: { 'type': 'status-change-broadcast', 'UserAirconSettings.isOn': 'not-a-boolean' },
    })))
    await vi.advanceTimersByTimeAsync(0)

    expect(rest.getStatus).toHaveBeenCalledTimes(1)
  })

  describe('state refresh on (re)connect', () => {
    function setup() {
      const state = new NeoState()
      state.setCloudConnected(true) // as discovery leaves it before push starts
      const rest = buildRest()
      const { impl, clients } = makeConnectImpl()
      const mqtt = new NeoMqtt({
        rest: rest as never,
        auth: buildAuth() as never,
        state,
        serial: SERIAL,
        log,
        connectImpl: impl as never,
      })
      const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}`
      return { state, rest, clients, mqtt, base }
    }

    it('asks the unit for a full status with getAll, as the Neo app does (upstream ActronAirAPI 22f0238)', async () => {
      const { rest, clients, mqtt, base } = setup()
      await mqtt.start()
      clients[0].emit('connect')
      await vi.advanceTimersByTimeAsync(0)

      expect(clients[0].published).toHaveLength(1)
      const { topic, payload } = clients[0].published[0]
      expect(topic).toBe(`${base}/app/cmd`)
      const body = JSON.parse(payload)
      expect(body.command).toEqual({ type: 'getAll' })
      expect(body.correlationId).toMatch(/^homebridge-actronair-neo-[\w-]+\/[\w-]+$/)
      // No REST call up front: the push answer makes it redundant.
      expect(rest.getStatus).not.toHaveBeenCalled()
      mqtt.stop()
    })

    it('falls back to a REST resync when no full status arrives in time, so a missed change never persists', async () => {
      const { state, rest, clients, mqtt } = setup()
      await mqtt.start()
      clients[0].emit('connect')
      await vi.advanceTimersByTimeAsync(14_999)
      expect(rest.getStatus).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(rest.getStatus).toHaveBeenCalledTimes(1)
      expect(state.ready).toBe(true)
      mqtt.stop()
    })

    it('skips the REST fallback once the getAll answer (a full status) has arrived', async () => {
      const { rest, clients, mqtt, base } = setup()
      await mqtt.start()
      clients[0].emit('connect')
      clients[0].emit('message', `${base}/mwc/full-status`, Buffer.from(JSON.stringify(fullStatusPush)))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(rest.getStatus).not.toHaveBeenCalled()
      mqtt.stop()
    })

    it('resyncs via REST at once when the getAll publish fails', async () => {
      const { rest, clients, mqtt } = setup()
      await mqtt.start()
      clients[0].publishError = new Error('not authorized to publish')
      clients[0].emit('connect')
      await vi.advanceTimersByTimeAsync(0)
      expect(rest.getStatus).toHaveBeenCalledTimes(1)
      mqtt.stop()
    })

    it('resyncs via REST at once when reconnecting after an outage, so commands are not refused as offline', async () => {
      // A failed poll during the outage cleared cloudConnected. getAll's full status does not
      // restore it, and healthy push widens polling to 5 minutes, so without an immediate REST
      // resync every HomeKit write would be refused as "offline" for that long.
      const { state, rest, clients, mqtt } = setup()
      state.setCloudConnected(false)
      await mqtt.start()
      clients[0].emit('connect')
      await vi.advanceTimersByTimeAsync(0)
      expect(rest.getStatus).toHaveBeenCalledTimes(1)
      expect(state.cloudConnected).toBe(true)
      mqtt.stop()
    })

    it('a dropped connection cancels the pending fallback', async () => {
      const { rest, clients, mqtt } = setup()
      await mqtt.start()
      clients[0].emit('connect')
      clients[0].emit('close')
      await vi.advanceTimersByTimeAsync(15_000)
      // Only the reconnected client's own fallback may fire later, never the dead one's.
      expect(rest.getStatus).not.toHaveBeenCalled()
      mqtt.stop()
    })
  })

  it('reconnects with exponential backoff (0.5s, 1s, 2s, ...) that actually caps at 60s, resetting after a success', async () => {
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    expect(impl).toHaveBeenCalledTimes(1)

    // 500 -> 1000 -> 2000 -> 4000 -> 8000 -> 16000 -> 32000 -> 60000(capped) -> 60000(stays capped)
    const expectedDelays = [
      500,
      1000,
      2000,
      4000,
      8000,
      16000,
      32000,
      60000,
      60000,
    ]
    for (const [i, delay] of expectedDelays.entries()) {
      clients[i].emit('close') // failed attempt
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(impl).toHaveBeenCalledTimes(i + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(impl).toHaveBeenCalledTimes(i + 2)
    }

    // Backoff is now sitting at the 60s cap. A success resets it back to 0.5s for next time.
    const last = clients.length - 1
    const totalBefore = clients.length
    clients[last].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    clients[last].emit('close')
    await vi.advanceTimersByTimeAsync(499)
    expect(impl).toHaveBeenCalledTimes(totalBefore)
    await vi.advanceTimersByTimeAsync(1)
    expect(impl).toHaveBeenCalledTimes(totalBefore + 1)

    mqtt.stop()
  })

  it('reconnects after a CONNACK auth rejection even though mqtt.js never emits close for it', async () => {
    const auth = buildAuth()
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: auth as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    expect(impl).toHaveBeenCalledTimes(1)
    auth.getAccessToken.mockClear()

    // mqtt.js's handleConnack only calls _cleanUp (which is what fires 'close') when
    // `reconnectOnConnackError` is true — which we deliberately leave at its default `false`
    // (we own reconnect ourselves). A rejected CONNACK is therefore 'error' alone, never 'close'.
    const authError = Object.assign(new Error('Connection refused: Not authorized'), { code: 5 })
    clients[0].emit('error', authError)

    expect(mqtt.healthy).toBe(false)
    expect(clients[0].ended).toBe(true) // the half-open socket must not be left dangling
    expect(auth.invalidate).toHaveBeenCalledTimes(1) // don't trust the rejected cached token again
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/rejected by broker/i))

    await vi.advanceTimersByTimeAsync(500) // existing backoff carries the retry, no storm
    expect(impl).toHaveBeenCalledTimes(2)
    expect(auth.getAccessToken).toHaveBeenCalledTimes(1) // re-fetched for the retry

    mqtt.stop()
  })

  it('stop() during an in-flight connect (gated on broker discovery) never opens a socket', async () => {
    let resolveDetails: ((v: typeof CONNECTION_DETAILS) => void) | undefined
    const rest = {
      getConnectionDetails: vi.fn(() => new Promise<typeof CONNECTION_DETAILS>((resolve) => { resolveDetails = resolve })),
      getStatus: vi.fn(async () => restStatus),
    }
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const { impl } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    const starting = mqtt.start()
    mqtt.stop()
    resolveDetails!(CONNECTION_DETAILS)
    await starting

    expect(impl).not.toHaveBeenCalled() // never connects — stop() was checked after the await
    expect(mqtt.healthy).toBe(false)
    expect(rest.getStatus).not.toHaveBeenCalled() // no resync from an orphaned connect
  })

  it('stop() after the client exists but before it connects leaves the late connect event inert', async () => {
    const rest = buildRest()
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    expect(clients).toHaveLength(1)

    mqtt.stop()
    clients[0].emit('connect') // the orphan connects late; must be a no-op
    await vi.advanceTimersByTimeAsync(0)

    expect(mqtt.healthy).toBe(false)
    expect(rest.getStatus).not.toHaveBeenCalled()
  })

  it('coalesces concurrent resync triggers (a burst of bad deltas) onto one in-flight REST call', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0) // let the connect-triggered resync finish
    rest.getStatus.mockClear()

    let resolveStatus: (() => void) | undefined
    rest.getStatus.mockImplementation(() => new Promise((resolve) => {
      resolveStatus = () => resolve(restStatus)
    }))

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    for (let i = 0; i < 50; i++) {
      client.emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
        event: { 'type': 'status-change-broadcast', 'UserAirconSettings.isOn': 'not-a-boolean' },
      })))
    }
    // All 50 rejected deltas fired synchronously above must share the one in-flight call.
    expect(rest.getStatus).toHaveBeenCalledTimes(1)

    resolveStatus!()
    await vi.advanceTimersByTimeAsync(0)
    expect(rest.getStatus).toHaveBeenCalledTimes(1)
  })

  it('never throws when broker discovery fails, and keeps retrying', async () => {
    const rest = {
      getConnectionDetails: vi.fn(async () => { throw new Error('cloud down') }),
      getStatus: vi.fn(async () => restStatus),
    }
    const { impl } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await expect(mqtt.start()).resolves.toBeUndefined()
    expect(impl).not.toHaveBeenCalled()
    expect(mqtt.healthy).toBe(false)

    await vi.advanceTimersByTimeAsync(500)
    expect(rest.getConnectionDetails).toHaveBeenCalledTimes(2)
    mqtt.stop()
  })

  it('the zone-wipe safeguard rejects a full-status push that reports zero zones after previously having some', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const zonesBefore = state.get('RemoteZoneInfo')
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0)

    const wiped = {
      event: {
        ...fullStatusPush.event,
        RemoteZoneInfo: fullStatusPush.event.RemoteZoneInfo.map((z: Record<string, unknown>) => ({ ...z, NV_Exists: false })),
      },
      wcFirmware: fullStatusPush.wcFirmware,
    }
    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    client.emit('message', `${base}/full-status`, Buffer.from(JSON.stringify(wiped)))

    expect(state.get('RemoteZoneInfo')).toEqual(zonesBefore)
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/zero zones/i))
  })

  it('marks the heart-beat topic as liveness and goes stale after 180s of silence', async () => {
    const state = new NeoState()
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    expect(mqtt.healthy).toBe(true)

    await vi.advanceTimersByTimeAsync(179_000)
    expect(mqtt.healthy).toBe(true)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(mqtt.healthy).toBe(false)
  })

  it('re-fetches the access token on every connect attempt', async () => {
    let n = 0
    const auth = buildAuth(async () => `token-${++n}`)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: auth as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    expect(impl.mock.calls[0][1].password).toBe('token-1')

    clients[0].emit('close')
    await vi.advanceTimersByTimeAsync(500)
    expect(impl.mock.calls[1][1].password).toBe('token-2')

    mqtt.stop()
  })

  it('uses a fresh client id and a clean session on every connect', async () => {
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('close')
    await vi.advanceTimersByTimeAsync(500)

    const first = impl.mock.calls[0][1]
    const second = impl.mock.calls[1][1]
    expect(first.clean).toBe(true)
    expect(second.clean).toBe(true)
    expect(first.clientId).not.toBe(second.clientId)
    mqtt.stop()
  })

  it('stop() disconnects and clears timers', async () => {
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)

    mqtt.stop()
    expect(clients[0].ended).toBe(true)

    clients[0].emit('close')
    await vi.advanceTimersByTimeAsync(60_000)
    // stop() must prevent any further reconnect attempts.
    expect(impl).toHaveBeenCalledTimes(1)
  })

  it('a late socket error on a discarded client never throws (no listener would crash the bridge)', async () => {
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: buildRest() as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    // A dropped connection discards the client via the failure path...
    clients[0].emit('close')
    const lateError = Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' })
    // ...and mqtt.js's streamErrorHandler can still re-emit a coded socket error afterwards.
    expect(() => clients[0].emit('error', lateError)).not.toThrow()

    // The same must hold for a client discarded by stop().
    await vi.advanceTimersByTimeAsync(1000)
    const live = clients.at(-1)!
    mqtt.stop()
    expect(() => live.emit('error', lateError)).not.toThrow()
  })

  it('repairs the cloud\'s invalid \\\' apostrophe escapes instead of dropping the payload (upstream ActronAirAPI 78e12ff)', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })
    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    // Exactly what the broker sends for a zone named Kurt's Office: \' is not legal JSON.
    const raw = String.raw`{"event":{"RemoteZoneInfo[0].NV_Title":"Kurt\'s Office","UserAirconSettings.TemperatureSetpoint_Cool_oC":21.5}}`
    expect(() => JSON.parse(raw)).toThrow()
    clients[0].emit('message', `${base}/status-change`, Buffer.from(raw))

    expect(state.get('UserAirconSettings.TemperatureSetpoint_Cool_oC')).toBe(21.5)
    expect(rest.getStatus).not.toHaveBeenCalled()
    mqtt.stop()
  })

  it('leaves valid JSON escapes (including an escaped backslash before an apostrophe) untouched', async () => {
    const { parseCloudJson } = await import('../src/neo/mqtt.js')
    expect(parseCloudJson(String.raw`{"a":"C:\\'x"}`)).toEqual({ a: String.raw`C:\'x` })
    expect(parseCloudJson(String.raw`{"a":"q\"\n"}`)).toEqual({ a: 'q"\n' })
  })

  it('resyncs via REST when a payload is unparseable even after repair, so push cannot mask a stale state', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })
    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    clients[0].emit('message', `${base}/full-status`, Buffer.from('{not json'))
    await vi.advanceTimersByTimeAsync(0)
    expect(rest.getStatus).toHaveBeenCalledTimes(1)
    mqtt.stop()
  })

  it('discarding a client keeps mqtt.js\'s own internal listeners (its close handler clears connackTimer)', async () => {
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: buildRest() as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })
    await mqtt.start()
    const client = clients[0]
    const ownCloseListeners = client.listenerCount('close')
    expect(ownCloseListeners).toBe(2) // mqtt.js's + ours

    mqtt.stop()
    // Ours is gone, the library's survives, so the stream's eventual 'close' still cleans up.
    expect(client.listenerCount('close')).toBe(1)
    client.emit('close')
    expect(client.internalCloseRuns).toBe(1)
    // And none of our handlers fire on the discarded client.
    expect(client.listenerCount('message')).toBe(0)
    expect(client.listenerCount('connect')).toBe(0)
  })

  it('stop() during the synchronous connect call discards the brand-new client', async () => {
    const clients: FakeClient[] = []
    let mqtt!: NeoMqtt
    const impl = vi.fn(() => {
      const client = new FakeClient()
      clients.push(client)
      mqtt.stop() // shutdown lands while the socket is being created
      return client
    })
    mqtt = new NeoMqtt({
      rest: buildRest() as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })
    await mqtt.start()
    expect(clients[0].ended).toBe(true)
    expect(clients[0].listenerCount('message')).toBe(0)
  })

  it('a superseded client failing late is cleaned up without touching the current one', async () => {
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: buildRest() as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })
    await mqtt.start()
    // The first client errors (handled), then a reconnect creates a second one.
    clients[0].emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(clients).toHaveLength(2)
    const old = clients[0]
    // Re-attach a listener the way a stale closure still holds it, then fire it late.
    clients[1].emit('connect')
    old.emit('close')
    expect(clients[1].ended).toBe(false)
    expect(mqtt.healthy).toBe(true)
    mqtt.stop()
  })

  it('resets the backoff on stop(), so a stop/start cycle does not inherit a stale 60s wait', async () => {
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    // Fail a few times to grow the backoff well past its initial 0.5s.
    for (let i = 0; i < 4; i++) {
      clients[i].emit('close')
      await vi.advanceTimersByTimeAsync(1 << (i + 10)) // generously overshoots each growing delay
    }
    expect(impl.mock.calls.length).toBeGreaterThan(1)

    mqtt.stop()
    await mqtt.start()
    const clientAfterRestart = clients.at(-1)!
    clientAfterRestart.emit('close')
    const callsBeforeWait = impl.mock.calls.length
    await vi.advanceTimersByTimeAsync(499)
    expect(impl.mock.calls.length).toBe(callsBeforeWait)
    await vi.advanceTimersByTimeAsync(1)
    // Reconnected at 0.5s, not the ~4-8s the backoff would have reached without a reset.
    expect(impl.mock.calls.length).toBe(callsBeforeWait + 1)

    mqtt.stop()
  })
  it('warns on a dropped connection even when the socket reports a string errno code', async () => {
    // Node socket errors carry a *string* code ('ECONNRESET'), not an MQTT CONNACK number,
    // so this took the debug branch and marked the failure handled — silencing the warn that
    // 'close' would otherwise have logged. With push healthy the poll is 5 minutes wide, so
    // that warning is the only signal the user gets.
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state: new NeoState(),
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    logMocks.warn.mockClear()

    clients[0].emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
    clients[0].emit('close')

    expect(logMocks.warn).toHaveBeenCalledTimes(1)
    expect(logMocks.warn).toHaveBeenCalledWith(expect.stringMatching(/connection lost/i))

    mqtt.stop()
  })

  it('ignores an unread object-valued status-change path at debug level without warning or resyncing', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    logMocks.warn.mockClear()
    logMocks.debug.mockClear()
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    clients[0].emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
      event: {
        'type': 'status-change-broadcast',
        'SomeUnreadSubtree': { LiveTemp_oC: 21 },
        'UserAirconSettings.isOn': true,
      },
    })))
    await vi.advanceTimersByTimeAsync(0)

    expect(state.get('UserAirconSettings.isOn')).toBe(true)
    expect(logMocks.warn).not.toHaveBeenCalled()
    expect(logMocks.debug).toHaveBeenCalledWith(expect.stringContaining('SomeUnreadSubtree'))
    expect(rest.getStatus).not.toHaveBeenCalled()

    mqtt.stop()
  })

  it('ignores NV_Schedule.Events array in status-change while applying changed setpoint without warning or resyncing', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    logMocks.warn.mockClear()
    logMocks.debug.mockClear()
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    clients[0].emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
      event: {
        'type': 'status-change-broadcast',
        'NV_Schedule.Events': [
          { Enabled: true },
        ],
        'UserAirconSettings.TemperatureSetpoint_Cool_oC': 23.5,
      },
    })))
    await vi.advanceTimersByTimeAsync(0)

    expect(state.get('UserAirconSettings.TemperatureSetpoint_Cool_oC')).toBe(23.5)
    expect(state.get('NV_Schedule.Events')).toEqual([])
    expect(logMocks.warn).not.toHaveBeenCalled()
    expect(logMocks.debug).toHaveBeenCalledWith(expect.stringContaining('NV_Schedule.Events'))
    expect(rest.getStatus).not.toHaveBeenCalled()

    mqtt.stop()
  })

  it('applies valid leaf changes, warns, and requests a REST resync when status-change contains a consumed-ancestor object', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    logMocks.warn.mockClear()
    rest.getStatus.mockClear()

    const notifiedPaths: string[][] = []
    state.onChange(paths => notifiedPaths.push([...paths]))

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    clients[0].emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
      event: {
        'type': 'status-change-broadcast',
        'UserAirconSettings.AfterHours': { Enabled: true, Duration: 60 },
        'UserAirconSettings.TemperatureSetpoint_Cool_oC': 24.5,
      },
    })))

    // Leaf delta applied and notified synchronously before async resync resolves
    expect(state.get('UserAirconSettings.TemperatureSetpoint_Cool_oC')).toBe(24.5)
    expect(notifiedPaths[0]).toContain('UserAirconSettings.TemperatureSetpoint_Cool_oC')

    await vi.advanceTimersByTimeAsync(0)

    expect(logMocks.warn).toHaveBeenCalledTimes(1)
    expect(logMocks.warn).toHaveBeenCalledWith(expect.stringMatching(/UserAirconSettings\.AfterHours.*resync/i))
    expect(rest.getStatus).toHaveBeenCalledTimes(1)

    mqtt.stop()
  })

  it('requests only one REST resync when a status-change message contains both an invalid known entry and a consumed-ancestor object', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)
    logMocks.warn.mockClear()
    rest.getStatus.mockClear()

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    clients[0].emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
      event: {
        'type': 'status-change-broadcast',
        'UserAirconSettings.isOn': 'not-a-boolean',
        'UserAirconSettings.AfterHours': { Enabled: true, Duration: 60 },
      },
    })))
    await vi.advanceTimersByTimeAsync(0)

    expect(logMocks.warn).toHaveBeenCalledTimes(1)
    expect(logMocks.warn).toHaveBeenCalledWith(expect.stringContaining('UserAirconSettings.AfterHours'))
    expect(rest.getStatus).toHaveBeenCalledTimes(1)

    mqtt.stop()
  })

  it('connects with user account email as username', async () => {
    const state = new NeoState()
    const rest = buildRest(undefined, 'testuser@example.com')
    const { impl, calls } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    expect(calls[0].opts.username).toBe('testuser@example.com')
    mqtt.stop()
  })

  it('connects with userEmail from options when provided', async () => {
    const state = new NeoState()
    const rest = buildRest()
    const { impl, calls } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      userEmail: 'custom@example.com',
      connectImpl: impl as never,
    })

    await mqtt.start()
    expect(calls[0].opts.username).toBe('custom@example.com')
    mqtt.stop()
  })

  it('applies unwrapped status-change delta payload', async () => {
    const state = new NeoState()
    state.replace(restStatus.lastKnownState)
    const rest = buildRest()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
    })

    await mqtt.start()
    const client = clients[0]
    client.emit('connect')
    await vi.advanceTimersByTimeAsync(0)

    const base = `actron-cloud/${CONNECTION_DETAILS.UserId}/neo/${SERIAL.toLowerCase()}/mwc`
    client.emit('message', `${base}/status-change`, Buffer.from(JSON.stringify({
      'UserAirconSettings.isOn': true,
      'UserAirconSettings.Mode': 'HEAT',
    })))

    expect(state.get('UserAirconSettings.isOn')).toBe(true)
    expect(state.get('UserAirconSettings.Mode')).toBe('HEAT')
    mqtt.stop()
  })

  it('ignores a late REST resync response that resolves after stop()', async () => {
    let resolveStatus!: (value: typeof restStatus) => void
    const rest = buildRest(() => new Promise((resolve) => {
      resolveStatus = resolve
    }))
    const state = new NeoState()
    state.setCloudConnected(false)
    const onCloudConnected = vi.fn()
    const { impl, clients } = makeConnectImpl()
    const mqtt = new NeoMqtt({
      rest: rest as never,
      auth: buildAuth() as never,
      state,
      serial: SERIAL,
      log,
      connectImpl: impl as never,
      onCloudConnected,
    })

    await mqtt.start()
    clients[0].emit('connect')
    expect(rest.getStatus).toHaveBeenCalledTimes(1)

    mqtt.stop()
    resolveStatus(restStatus)
    await vi.advanceTimersByTimeAsync(0)

    expect(state.ready).toBe(false)
    expect(state.cloudConnected).toBe(false)
    expect(onCloudConnected).not.toHaveBeenCalled()
  })
})
