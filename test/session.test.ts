import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseConfig } from '../src/config.js'
import { NeoControlError } from '../src/neo/controller.js'
import { NeoSession, PUSH_HEALTHY_POLL_MS } from '../src/neo/session.js'
import {
  createFakeNeoTransport,
  createMockLog,
  DEFAULT_CONNECTION_DETAILS,
  fixtureFullStatus,
  fixtureRestStatus,
  fixtureSystems,
  jsonResponse,
} from './helpers/fakeNeoTransport.js'

const LIVE_SERIAL = fixtureSystems._embedded['ac-system'][0].serial
const MQTT_BASE = `actron-cloud/${DEFAULT_CONNECTION_DETAILS.UserId}/neo/${LIVE_SERIAL.toLowerCase()}/mwc`

afterEach(() => {
  vi.useRealTimers()
})

describe('neoSession — discovery', () => {
  it('warns and makes zero network requests when no refresh token is configured', async () => {
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC' }),
      log,
      transport: fake.transport,
    })

    expect(session.linked).toBe(false)
    const ok = await session.discover()

    expect(ok).toBe(false)
    expect(fake.fetchImpl).not.toHaveBeenCalled()
    expect(fake.connectImpl).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/link your account/i))
    await session.poll()
    expect(fake.fetchImpl).not.toHaveBeenCalled()
    session.close()
  })

  it('skips systems without status when no deviceSerial is configured, derives capabilities, and notifies onDiscovered', async () => {
    const log = createMockLog()
    const fake = createFakeNeoTransport({
      systems: () => jsonResponse({
        _embedded: {
          'ac-system': [
            { serial: 'retired-01' },
            ...fixtureSystems._embedded['ac-system'],
          ],
        },
      }),
      status: serial => serial === 'retired-01'
        ? jsonResponse({ isOnline: false, lastKnownState: null })
        : jsonResponse(structuredClone(fixtureRestStatus)),
    })
    const onDiscovered = vi.fn()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1' }),
      log,
      transport: fake.transport,
      onDiscovered,
    })

    const ok = await session.discover()

    expect(ok).toBe(true)
    expect(session.linked).toBe(true)
    expect(session.serial).toBe(LIVE_SERIAL)
    expect(session.state.ready).toBe(true)
    expect(session.state.cloudConnected).toBe(true)
    expect(session.capabilities?.model).toBe('NTW-1000')
    expect(session.capabilities?.fanSpeeds).toEqual(['LOW', 'MED', 'HIGH'])
    expect(log.info).toHaveBeenCalledWith(expect.stringMatching(/Detected NTW-1000/))
    expect(onDiscovered).toHaveBeenCalledWith(expect.objectContaining({
      serial: LIVE_SERIAL,
      capabilities: session.capabilities,
    }))
    session.close()
  })

  it('does not skip past an explicitly configured deviceSerial that reports no status, and errors when serial is missing', async () => {
    const log = createMockLog()
    const fake = createFakeNeoTransport({
      systems: () => jsonResponse({
        _embedded: {
          'ac-system': [
            { serial: 'dead01' },
            ...fixtureSystems._embedded['ac-system'],
          ],
        },
      }),
      status: () => jsonResponse({ isOnline: false, lastKnownState: null }),
    })
    const onDiscovered = vi.fn()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', deviceSerial: 'dead01' }),
      log,
      transport: fake.transport,
      onDiscovered,
    })

    expect(await session.discover()).toBe(false)
    expect(session.serial).toBe('')
    expect(onDiscovered).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/dead01/))
    session.close()

    const logMissing = createMockLog()
    const sessionMissing = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', deviceSerial: 'not-found' }),
      log: logMissing,
      transport: fake.transport,
    })
    expect(await sessionMissing.discover()).toBe(false)
    expect(logMissing.error).toHaveBeenCalledWith(expect.stringMatching(/No system matching serial not-found/))
    sessionMissing.close()
  })

  it('reports an account with no systems or where every system has no status without invoking onDiscovered', async () => {
    const logEmpty = createMockLog()
    const fakeEmpty = createFakeNeoTransport({
      systems: () => jsonResponse({
        _embedded: { 'ac-system': [] },
      }),
    })
    const onDiscoveredEmpty = vi.fn()
    const emptySession = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1' }),
      log: logEmpty,
      transport: fakeEmpty.transport,
      onDiscovered: onDiscoveredEmpty,
    })

    expect(await emptySession.discover()).toBe(false)
    expect(logEmpty.error).toHaveBeenCalledWith(expect.stringMatching(/No ActronAir systems found/))
    expect(onDiscoveredEmpty).not.toHaveBeenCalled()
    emptySession.close()

    const logAllDead = createMockLog()
    const fakeAllDead = createFakeNeoTransport({
      systems: () => jsonResponse({
        _embedded: {
          'ac-system': [
            { serial: 'dead01' },
            { serial: 'dead02' },
          ],
        },
      }),
      status: () => jsonResponse({ isOnline: false, lastKnownState: null }),
    })
    const allDeadSession = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1' }),
      log: logAllDead,
      transport: fakeAllDead.transport,
    })

    expect(await allDeadSession.discover()).toBe(false)
    expect(logAllDead.error).toHaveBeenCalledWith(expect.stringMatching(/dead02 has no reported status/))
    allDeadSession.close()
  })

  it('catches errors from onDiscovered and still schedules polling', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 10 }),
      log,
      transport: fake.transport,
      onDiscovered: () => {
        throw new Error('host sync exploded')
      },
    })

    expect(await session.discover()).toBe(true)
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/Post-discovery sync failed: host sync exploded/))

    const beforePoll = fake.statusRequests.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fake.statusRequests.length).toBeGreaterThan(beforePoll)
    session.close()
  })

  it('never starts MQTT on failed discovery and retries discovery on the next poll to recover', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    let failCloud = true
    const fake = createFakeNeoTransport({
      systems: () => {
        if (failCloud)
          throw new Error('cloud down')
        return jsonResponse(structuredClone(fixtureSystems))
      },
    })
    const onDiscovered = vi.fn()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 10 }),
      log,
      transport: fake.transport,
      onDiscovered,
    })

    expect(await session.discover()).toBe(false)
    expect(session.serial).toBe('')
    expect(fake.connectImpl).not.toHaveBeenCalled()
    expect(onDiscovered).not.toHaveBeenCalled()

    failCloud = false
    await vi.advanceTimersByTimeAsync(10_000)

    expect(session.serial).toBe(LIVE_SERIAL)
    expect(onDiscovered).toHaveBeenCalledTimes(1)
    expect(fake.connectImpl).toHaveBeenCalledTimes(1)
    session.close()
  })
})

describe('neoSession — adaptive polling & MQTT push overlay', () => {
  it('widens polling to 5 minutes when MQTT push connects and snaps back immediately when push drops or goes stale', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 10 }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    // Let NeoMqtt's async connect setup complete so the fake client exists.
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.clients).toHaveLength(1)

    // Before MQTT connects, polling runs on the configured 10s interval.
    fake.statusRequests.length = 0
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fake.statusRequests).toEqual([LIVE_SERIAL])

    // MQTT connects -> immediately widens to the 5-minute safety-net cadence.
    fake.statusRequests.length = 0
    fake.clients[0].emit('connect')
    // Answer getAll with a full-status so the 15s getAll fallback does not fire a REST resync.
    fake.clients[0].emit('message', `${MQTT_BASE}/full-status`, Buffer.from(JSON.stringify(fixtureFullStatus)))
    await vi.advanceTimersByTimeAsync(40_000)
    expect(fake.statusRequests).toHaveLength(0)

    // Keep heartbeat alive past 180s until the 5-minute safety-net poll fires.
    fake.clients[0].emit('message', `${MQTT_BASE}/heart-beat`, Buffer.from(''))
    await vi.advanceTimersByTimeAsync(150_000)
    expect(fake.statusRequests).toHaveLength(0)
    fake.clients[0].emit('message', `${MQTT_BASE}/heart-beat`, Buffer.from(''))
    await vi.advanceTimersByTimeAsync(PUSH_HEALTHY_POLL_MS - 190_000)
    expect(fake.statusRequests).toEqual([LIVE_SERIAL])

    // Push drops -> poll immediately snaps back to 10s without waiting 5 minutes.
    fake.statusRequests.length = 0
    fake.clients[0].emit('close')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fake.statusRequests).toEqual([LIVE_SERIAL])

    // Reconnect push and let heartbeat go stale (180s) -> narrows back to 10s.
    const latestClient = fake.clients.at(-1)!
    latestClient.emit('connect')
    latestClient.emit('message', `${MQTT_BASE}/full-status`, Buffer.from(JSON.stringify(fixtureFullStatus)))
    fake.statusRequests.length = 0
    await vi.advanceTimersByTimeAsync(180_000)
    expect(fake.statusRequests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fake.statusRequests).toEqual([LIVE_SERIAL])

    session.close()
  })

  it('skips overlapping poll() calls while one is already in flight', async () => {
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1' }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    fake.statusRequests.length = 0

    let release!: () => void
    fake.setStatusHandler(() => new Promise<Response>((resolve) => {
      release = () => resolve(jsonResponse(structuredClone(fixtureRestStatus)))
    }))

    const first = session.poll()
    const second = session.poll()
    await Promise.resolve()
    await Promise.resolve()
    release()
    await Promise.all([first, second])

    expect(fake.statusRequests).toHaveLength(1)
    session.close()
  })

  it('clears cloudConnected on poll failure and restores it immediately via REST resync when MQTT reconnects', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 10 }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    await vi.advanceTimersByTimeAsync(0)
    expect(session.state.cloudConnected).toBe(true)

    // Outage: poll fails -> cloudConnected becomes false and controller refuses writes as offline.
    fake.setStatusHandler(() => {
      throw new Error('cloud outage')
    })
    await session.poll()
    expect(session.state.cloudConnected).toBe(false)
    await expect(session.controller.setMasterPower(true)).rejects.toThrow(NeoControlError)
    await expect(session.controller.setMasterPower(true)).rejects.toMatchObject({ reason: 'offline' })

    // Cloud recovers and MQTT connects while cloudConnected is false:
    // NeoMqtt must skip getAll and resync via REST immediately, restoring cloudConnected.
    fake.setStatusHandler(() => jsonResponse(structuredClone(fixtureRestStatus)))
    fake.statusRequests.length = 0
    fake.clients[0].emit('connect')
    await vi.advanceTimersByTimeAsync(0)

    expect(fake.clients[0].published).toHaveLength(0)
    expect(fake.statusRequests).toEqual([LIVE_SERIAL])
    expect(session.state.cloudConnected).toBe(true)

    // Writes succeed immediately without waiting 5 minutes.
    const write = session.controller.setMasterPower(true)
    await vi.advanceTimersByTimeAsync(20)
    await expect(write).resolves.toBeUndefined()
    expect(fake.sentCommands).toHaveLength(1)
    session.close()
  })

  it('preserves the MQTT zone-wipe safeguard while keeping REST poll unguarded', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 60 }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    await vi.advanceTimersByTimeAsync(0)
    const zonesBefore = session.state.snapshot()!.RemoteZoneInfo
    expect(zonesBefore.filter(z => z.NV_Exists).length).toBeGreaterThan(0)

    // MQTT full-status with zero existing zones is rejected by the zone-wipe safeguard.
    fake.clients[0].emit('connect')
    const wipedFullStatus = {
      ...fixtureFullStatus,
      event: {
        ...fixtureFullStatus.event,
        RemoteZoneInfo: fixtureFullStatus.event.RemoteZoneInfo.map((z: Record<string, unknown>) => ({ ...z, NV_Exists: false })),
      },
    }
    fake.clients[0].emit('message', `${MQTT_BASE}/full-status`, Buffer.from(JSON.stringify(wipedFullStatus)))
    expect(session.state.snapshot()!.RemoteZoneInfo.filter(z => z.NV_Exists).length).toBeGreaterThan(0)
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/zero zones/i))

    // A plain REST poll with zero existing zones IS applied directly so state can never stay wedged.
    const wipedRest = structuredClone(fixtureRestStatus)
    wipedRest.lastKnownState.RemoteZoneInfo = wipedRest.lastKnownState.RemoteZoneInfo.map(
      (z: Record<string, unknown>) => ({ ...z, NV_Exists: false }),
    )
    fake.setStatusHandler(() => jsonResponse(wipedRest))
    await session.poll()
    expect(session.state.snapshot()!.RemoteZoneInfo.filter(z => z.NV_Exists)).toHaveLength(0)

    session.close()
  })
})

describe('neoSession — auth invalidation, EnabledZones sync & failure logging', () => {
  it('shares auth invalidation across REST 401 and MQTT CONNACK auth rejection', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 60 }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.tokenRequests).toHaveLength(1)
    expect(fake.connectCalls[0].opts.password).toBe('access-token-1')

    // REST 401 invalidates the cached token and retries with a freshly minted token.
    let firstPoll401 = true
    fake.setStatusHandler(() => {
      if (firstPoll401) {
        firstPoll401 = false
        return jsonResponse({ error: 'unauthorized' }, 401)
      }
      return jsonResponse(structuredClone(fixtureRestStatus))
    })
    await session.poll()
    expect(fake.tokenRequests).toHaveLength(2)

    // MQTT CONNACK rejection (numeric code 5) invalidates the same shared NeoAuth and reconnects with token #3.
    const connackAuthError = Object.assign(new Error('Connection refused: Not authorized'), { code: 5 })
    fake.clients[0].emit('error', connackAuthError)
    await vi.advanceTimersByTimeAsync(500)
    expect(fake.tokenRequests).toHaveLength(3)
    expect(fake.connectCalls[1].opts.password).toBe('access-token-3')

    session.close()
  })

  it('reconciles EnabledZones from MQTT push and protects pending rapid zone toggles from poll clobbering', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport({ commandDebounceMs: 50 })
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 60 }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    await vi.advanceTimersByTimeAsync(0)
    fake.clients[0].emit('connect')

    // App disables zone 0 over MQTT while push is healthy (no poll runs).
    const pushedZones = fixtureRestStatus.lastKnownState.UserAirconSettings.EnabledZones.map(
      (on: boolean, i: number) => i === 0
        ? false
        : on,
    )
    fake.clients[0].emit('message', `${MQTT_BASE}/status-change`, Buffer.from(JSON.stringify({
      event: {
        'type': 'status-change-broadcast',
        'UserAirconSettings.EnabledZones': pushedZones,
      },
    })))

    // User toggles zone 1 on and zone 2 off rapidly; a concurrent REST poll with stale zones arrives mid-debounce.
    const p1 = session.controller.setZoneEnabled(1, true)
    const p2 = session.controller.setZoneEnabled(2, false)
    await session.poll() // returns fixtureRestStatus where zone 0 is still true — must NOT clobber pending toggles!
    await vi.advanceTimersByTimeAsync(50)
    await Promise.all([p1, p2])

    expect(fake.sentCommands).toHaveLength(1)
    const expected = [...pushedZones]
    expected[1] = true
    expected[2] = false
    expect(fake.sentCommands[0]).toEqual({
      serial: LIVE_SERIAL,
      body: {
        command: {
          'UserAirconSettings.EnabledZones': expected,
          'type': 'set-settings',
        },
      },
    })

    // If a zone command fails, a subsequent poll with unchanged state heals CommandQueue's local copy.
    fake.sentCommands.length = 0
    fake.setSendCommandHandler(() => jsonResponse({ type: 'nack' }))
    const failedToggle = session.controller.setZoneEnabled(0, false)
    const failedExpectation = expect(failedToggle).rejects.toThrow(NeoControlError)
    await vi.advanceTimersByTimeAsync(50)
    await failedExpectation

    // Poll returns fixtureRestStatus (zone 0 is true, unchanged from state) -> reconciles queue back to cloud truth.
    await session.poll()
    fake.sentCommands.length = 0
    fake.setSendCommandHandler(() => jsonResponse({ type: 'ack' }))
    const nextToggle = session.controller.setZoneEnabled(1, false)
    await vi.advanceTimersByTimeAsync(50)
    await nextToggle

    const expectedHealed = [...fixtureRestStatus.lastKnownState.UserAirconSettings.EnabledZones]
    expectedHealed[1] = false
    expect(fake.sentCommands[0].body).toEqual({
      command: {
        'UserAirconSettings.EnabledZones': expectedHealed,
        'type': 'set-settings',
      },
    })

    session.close()
  })

  it('logs revoked grant once at error, escalates repeated poll failures to warn after 3, and resets counters on recovery', async () => {
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1' }),
      log,
      transport: fake.transport,
    })

    await session.discover()

    // Transient poll failures: 1 and 2 stay at debug, 3 warns.
    log.warn.mockClear()
    log.debug.mockClear()
    fake.setStatusHandler(() => jsonResponse({ error: 'cloud down' }, 503))
    await session.poll()
    await session.poll()
    expect(log.warn).not.toHaveBeenCalled()
    await session.poll()
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/failed 3 times in a row/))

    // Recovery resets failure counters so the next single blip stays quiet at debug.
    fake.setStatusHandler(() => jsonResponse(structuredClone(fixtureRestStatus)))
    await session.poll()
    log.warn.mockClear()
    fake.setStatusHandler(() => jsonResponse({ error: 'cloud down' }, 503))
    await session.poll()
    expect(log.warn).not.toHaveBeenCalled()

    // Revoked OAuth grant logs at error exactly once across repeated polls.
    log.error.mockClear()
    fake.setStatusHandler(() => jsonResponse({ error: 'unauthorized' }, 401))
    fake.setTokenHandler(() => jsonResponse({ error: 'invalid_grant' }, 400))
    await session.poll()
    await session.poll()
    await session.poll()
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/link your account again/i))

    session.close()
  })
})

describe('neoSession — unified idempotent close()', () => {
  it('cancels timers, stops MQTT, cancels pending commands, and is idempotent', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport({ commandDebounceMs: 500 })
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 10 }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.clients).toHaveLength(1)

    const pendingCommand = session.controller.setMasterPower(true)
    const pendingExpectation = expect(pendingCommand).rejects.toThrow(NeoControlError)

    session.close()
    session.close() // idempotent

    expect(session.isClosed).toBe(true)
    expect(fake.clients[0].ended).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await pendingExpectation

    // Subsequent discover/poll calls are no-ops.
    fake.fetchImpl.mockClear()
    expect(await session.discover()).toBe(false)
    await session.poll()
    expect(fake.fetchImpl).not.toHaveBeenCalled()
  })

  it('does not resurrect the poll timer or mutate state if close() fires while a poll is in flight', async () => {
    vi.useFakeTimers()
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 10 }),
      log,
      transport: fake.transport,
    })

    await session.discover()
    await vi.advanceTimersByTimeAsync(0)

    let releaseStatus!: () => void
    // Ignore abort signal on purpose to verify post-await close() guards too.
    fake.setStatusHandler(() => new Promise<Response>((resolve) => {
      releaseStatus = () => resolve(jsonResponse(structuredClone(fixtureRestStatus)))
    }))
    fake.statusRequests.length = 0

    await vi.advanceTimersByTimeAsync(10_000)
    expect(fake.statusRequests).toHaveLength(1)

    session.close()
    releaseStatus()
    await vi.advanceTimersByTimeAsync(0)

    fake.statusRequests.length = 0
    await vi.advanceTimersByTimeAsync(35_000)
    expect(fake.statusRequests).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    'systems',
    'status',
    'mid-scan',
    'onDiscovered',
  ] as const)(
    'abandons discovery cleanly when close() fires during %s',
    async (stage) => {
      vi.useFakeTimers()
      const log = createMockLog()
      let release!: (res: Response) => void
      const pending = new Promise<Response>((resolve) => {
        release = resolve
      })

      let session!: NeoSession
      const fake = createFakeNeoTransport({
        systems: () => {
          if (stage === 'systems')
            return pending
          if (stage === 'mid-scan') {
            return jsonResponse({
              _embedded: {
                'ac-system': [
                  { serial: 'dead01' },
                  { serial: 'live02' },
                ],
              },
            })
          }
          return jsonResponse(structuredClone(fixtureSystems))
        },
        status: (serial) => {
          if (stage === 'status')
            return pending
          if (stage === 'mid-scan' && serial === 'dead01') {
            session.close()
            return jsonResponse({ isOnline: false, lastKnownState: null })
          }
          return jsonResponse(structuredClone(fixtureRestStatus))
        },
      })

      let releaseOnDiscovered!: () => void
      const onDiscovered = vi.fn(async () => {
        if (stage === 'onDiscovered') {
          await new Promise<void>((resolve) => {
            releaseOnDiscovered = resolve
          })
        }
      })

      session = new NeoSession({
        cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1', refreshInterval: 10 }),
        log,
        transport: fake.transport,
        onDiscovered,
      })

      const discovery = session.discover()
      await vi.advanceTimersByTimeAsync(0)

      if (stage === 'systems' || stage === 'status') {
        session.close()
        release(jsonResponse(stage === 'systems'
          ? structuredClone(fixtureSystems)
          : structuredClone(fixtureRestStatus)))
      }
      else if (stage === 'onDiscovered') {
        session.close()
        releaseOnDiscovered()
      }

      const ok = await discovery
      expect(ok).toBe(false)
      expect(vi.getTimerCount()).toBe(0)

      if (stage === 'systems' || stage === 'status' || stage === 'mid-scan') {
        expect(session.serial).toBe('')
        expect(fake.connectImpl).not.toHaveBeenCalled()
        expect(onDiscovered).not.toHaveBeenCalled()
      }
      if (stage === 'mid-scan')
        expect(fake.statusRequests).toEqual(['dead01'])
    },
  )

  it('fails cleanly when controller writes are attempted before discovery completes', async () => {
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1' }),
      log,
      transport: fake.transport,
    })

    // Normally cloudConnected is false before discovery, throwing offline.
    await expect(session.controller.setMasterPower(true)).rejects.toMatchObject({ reason: 'offline' })

    // Even if cloudConnected were set true before commands exist, controller degrades cleanly.
    session.state.setCloudConnected(true)
    await expect(session.controller.setMasterPower(true)).rejects.toMatchObject({ reason: 'failed' })
    session.close()
  })

  it('ignores a late-resolving poll response after close() even if fetch ignores AbortSignal', async () => {
    const log = createMockLog()
    const fake = createFakeNeoTransport()
    let releaseLate!: () => void
    const lateFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      if (url.includes('/status/latest') && fake.statusRequests.length >= 1) {
        return new Promise<Response>((resolve) => {
          releaseLate = () => {
            const mutated = structuredClone(fixtureRestStatus)
            mutated.isOnline = false
            mutated.lastKnownState.UserAirconSettings.isOn = !mutated.lastKnownState.UserAirconSettings.isOn
            resolve(jsonResponse(mutated))
          }
        })
      }
      return fake.transport.fetchImpl!(input, init)
    }
    const session = new NeoSession({
      cfg: parseConfig({ name: 'Test AC', refreshToken: 'rt-1' }),
      log,
      transport: { ...fake.transport, fetchImpl: lateFetch },
    })

    await session.discover()
    const isOnBefore = session.state.get('UserAirconSettings.isOn')
    const inFlightPoll = session.poll()
    await Promise.resolve()
    await Promise.resolve()

    session.close()
    releaseLate()
    await inFlightPoll

    expect(session.state.cloudConnected).toBe(true)
    expect(session.state.get('UserAirconSettings.isOn')).toBe(isOnBefore)
  })
})
