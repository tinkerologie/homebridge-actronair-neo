import { afterEach, describe, expect, it, vi } from 'vitest'
import { ActronAirNeoPlatform } from '../src/platform.js'
import {
  createFakeHapHostApi,
  FakePlatformAccessory,
  FakeServiceTokens,
} from './helpers/fakeHap.js'
import { createFakeMatterHostApi } from './helpers/fakeMatter.js'
import {
  createFakeNeoTransport,
  createMockLog,
  fixtureRestStatus,
  fixtureSystems,
  jsonResponse,
} from './helpers/fakeNeoTransport.js'

interface MakeApiOptions {
  hapEnabled?: boolean
  hapExternalsOnly?: boolean
  matterEnabled?: boolean
  matterExternalsOnly?: boolean
}

function makeApi(options: MakeApiOptions = {}) {
  const handlers: Record<string, () => void> = {}
  const matterEnabled = Boolean(options.matterEnabled)
  const { api: hapHost } = createFakeHapHostApi({
    hapEnabled: options.hapEnabled,
    hapExternalsOnly: options.hapExternalsOnly,
  })
  const { api: matterHost } = createFakeMatterHostApi({
    available: matterEnabled,
    enabled: matterEnabled,
    externalsOnly: options.matterExternalsOnly ?? false,
  })

  return {
    ...hapHost,
    user: {
      storagePath: () => '/tmp/hb',
    },
    on: (event: string, cb: () => void) => { handlers[event] = cb },
    isMatterAvailable: matterHost.isMatterAvailable,
    isMatterEnabled: matterHost.isMatterEnabled,
    isMatterExternalsOnly: matterHost.isMatterExternalsOnly,
    matter: matterHost.matter,
    handlers,
  } as never
}

const activeApis: Array<{ handlers: Record<string, () => void> }> = []

function createPlatform(
  log: ReturnType<typeof createMockLog>,
  config: Record<string, unknown>,
  api: ReturnType<typeof makeApi>,
  transport?: ReturnType<typeof createFakeNeoTransport>['transport'],
) {
  activeApis.push(api as unknown as { handlers: Record<string, () => void> })
  return new ActronAirNeoPlatform(log, config as never, api, transport)
}

afterEach(() => {
  for (const api of activeApis.splice(0))
    api.handlers.shutdown?.()
  vi.useRealTimers()
})

describe('actronAirNeoPlatform', () => {
  it('logs config warnings at startup (e.g. a clamped refreshInterval)', () => {
    const log = createMockLog()
    createPlatform(log, { platform: 'ActronAirNeo', refreshInterval: 2 }, makeApi())
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/refreshInterval/))
  })

  it('makes the debug config option real by routing log.debug to log.info', () => {
    const log = createMockLog()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', debug: true }, makeApi())
    log.info.mockClear()
    p.log.debug('queued command')
    expect(log.info).toHaveBeenCalledWith('queued command')
  })

  it('leaves Homebridge\'s own debug behaviour alone when the option is off', () => {
    const log = createMockLog()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x' }, makeApi())
    log.info.mockClear()
    log.debug.mockClear()
    p.log.debug('queued command')
    expect(log.debug).toHaveBeenCalledWith('queued command')
    expect(log.info).not.toHaveBeenCalled()
  })

  it('triggers discovery on didFinishLaunching and logs unexpected errors without throwing', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    api.handlers.didFinishLaunching()
    await vi.waitFor(() => expect(api.registerPlatformAccessories).toHaveBeenCalled())

    const discoverSpy = vi.spyOn(p, 'discoverDevices').mockRejectedValueOnce(new Error('boom'))
    api.handlers.didFinishLaunching()
    await vi.waitFor(() => expect(log.error).toHaveBeenCalledWith('Unexpected error during device discovery: boom'))
    discoverSpy.mockRestore()
  })

  it('does not start when no account is linked', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x' }, api, fake.transport)
    await p.discoverDevices()
    expect(fake.fetchImpl).not.toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/link your account/i))
  })

  describe('homebridge 2.5+ transport guards', () => {
    it.each([
      {
        label: 'HAP disabled & Matter disabled',
        hapEnabled: false,
        hapExternalsOnly: false,
        matterEnabled: false,
        matterExternalsOnly: false,
      },
      {
        label: 'HAP disabled & Matter externals-only',
        hapEnabled: false,
        hapExternalsOnly: false,
        matterEnabled: true,
        matterExternalsOnly: true,
      },
      {
        label: 'HAP externals-only & Matter disabled',
        hapEnabled: true,
        hapExternalsOnly: true,
        matterEnabled: false,
        matterExternalsOnly: false,
      },
      {
        label: 'HAP externals-only & Matter externals-only',
        hapEnabled: true,
        hapExternalsOnly: true,
        matterEnabled: true,
        matterExternalsOnly: true,
      },
    ])('logs once at info level and skips starting NeoSession without touching cached accessories when $label', async (opts) => {
      vi.useFakeTimers()
      const log = createMockLog()
      const api = makeApi(opts)
      const fake = createFakeNeoTransport()
      const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

      const cachedHap = new FakePlatformAccessory('Cached HAP', 'uuid-cached-hap') as never
      const cachedMatter = { UUID: 'matter-uuid-matter:cached', displayName: 'Cached Matter', context: {} } as never
      p.configureAccessory(cachedHap)
      p.configureMatterAccessory(cachedMatter)
      log.info.mockClear()

      await p.discoverDevices()
      await p.discoverDevices() // calling again must not duplicate the info log

      expect(fake.fetchImpl).not.toHaveBeenCalled()
      expect(fake.connectImpl).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
      if (api.matter) {
        expect(api.matter.registerPlatformAccessories).not.toHaveBeenCalled()
        expect(api.matter.unregisterPlatformAccessories).not.toHaveBeenCalled()
      }
      expect(p.accessories).toEqual([cachedHap])

      const skipLogs = log.info.mock.calls.filter(([msg]) => typeof msg === 'string' && /skipping actronair cloud session/i.test(msg))
      expect(skipLogs).toHaveLength(1)
    })

    it.each([
      { label: 'HAP is disabled', hapEnabled: false, hapExternalsOnly: false },
      { label: 'HAP is externals-only', hapEnabled: true, hapExternalsOnly: true },
    ])('still runs Matter discovery while skipping HAP sync and preserving cached HAP accessories when $label', async ({ hapEnabled, hapExternalsOnly }) => {
      const log = createMockLog()
      const api = makeApi({ hapEnabled, hapExternalsOnly, matterEnabled: true })
      const fake = createFakeNeoTransport()
      const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)
      expect(p.isHapSupported).toBe(false)
      expect(p.isMatterSupported).toBe(true)

      const cachedHap = new FakePlatformAccessory('Cached HAP', 'uuid-stale-hap') as never
      p.configureAccessory(cachedHap)

      await p.discoverDevices()

      expect(fake.fetchImpl).toHaveBeenCalled()
      expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
      expect(api.updatePlatformAccessories).not.toHaveBeenCalled()
      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
      expect(p.accessories).toEqual([cachedHap])
      expect(api.matter.registerPlatformAccessories).toHaveBeenCalled()
    })

    it('skips bridged Matter orchestration when Homebridge reports externals-only without unregistering cached accessories', async () => {
      const log = createMockLog()
      const api = makeApi({ matterEnabled: true, matterExternalsOnly: true })
      const fake = createFakeNeoTransport()
      const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)
      expect(p.isMatterSupported).toBe(false)
      expect(log.info).toHaveBeenCalledWith('Matter support: disabled')

      const cached = { UUID: 'matter-uuid-matter:stale-device', displayName: 'Cached Zone', context: {} } as never
      p.configureMatterAccessory(cached)

      await p.discoverDevices()

      expect(api.registerPlatformAccessories).toHaveBeenCalled()
      expect(api.matter.registerPlatformAccessories).not.toHaveBeenCalled()
      expect(api.matter.updatePlatformAccessories).not.toHaveBeenCalled()
      expect(api.matter.unregisterPlatformAccessories).not.toHaveBeenCalled()
    })
  })

  it.each(['systems', 'status'] as const)('abandons discovery and accessory registration when shutdown occurs during %s fetch', async (stage) => {
    vi.useFakeTimers()
    const log = createMockLog()
    const api = makeApi({ matterEnabled: true })
    let release!: (res: Response) => void
    const pending = new Promise<Response>((resolve) => {
      release = resolve
    })
    const fake = createFakeNeoTransport({
      systems: () => stage === 'systems'
        ? pending
        : jsonResponse(structuredClone(fixtureSystems)),
      status: () => stage === 'status'
        ? pending
        : jsonResponse(structuredClone(fixtureRestStatus)),
    })
    const p = createPlatform(log, { platform: 'ActronAirNeo', refreshToken: 'rt' }, api, fake.transport)

    const discovery = p.discoverDevices()
    await vi.advanceTimersByTimeAsync(0)
    api.handlers.shutdown()
    release(jsonResponse(stage === 'systems'
      ? structuredClone(fixtureSystems)
      : structuredClone(fixtureRestStatus)))
    await discovery

    expect(p.serial).toBe('')
    expect(fake.connectImpl).not.toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(api.matter.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(api.matter.updatePlatformAccessories).not.toHaveBeenCalled()
    expect(api.matter.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disposes session, HAP bindings, and Matter bindings on shutdown and ignores later discovery', async () => {
    const log = createMockLog()
    const api = makeApi({ matterEnabled: true })
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', refreshToken: 'rt' }, api, fake.transport)
    await p.discoverDevices()

    const masterAcc = p.accessories.find(a => a.context.device?.kind === 'master') as unknown as FakePlatformAccessory
    const hvac = masterAcc.getService(FakeServiceTokens.HeaterCooler)!
    hvac.updates.length = 0
    fake.fetchImpl.mockClear()
    api.matter.updateAccessoryState.mockClear()

    api.handlers.shutdown()
    await p.discoverDevices()
    p.state.applyDelta({ 'UserAirconSettings.isOn': !fixtureRestStatus.lastKnownState.UserAirconSettings.isOn })

    expect(fake.fetchImpl).not.toHaveBeenCalled()
    expect(hvac.updates).toHaveLength(0)
    expect(api.matter.updateAccessoryState).not.toHaveBeenCalled()
  })

  it('never unregisters cached accessories when discovery fails', async () => {
    const log = createMockLog()
    const api = makeApi({ matterEnabled: true })
    const fake = createFakeNeoTransport({
      systems: () => { throw new Error('cloud down') },
    })
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)
    p.configureAccessory(new FakePlatformAccessory('Old Zone', 'uuid-stale') as never)
    p.configureMatterAccessory({ UUID: 'matter-uuid-matter:stale', displayName: 'Old Matter', context: {} } as never)

    await p.discoverDevices()
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(api.matter.unregisterPlatformAccessories).not.toHaveBeenCalled()
  })

  it('orchestrates discovery across HAP and Matter, gating conditional capabilities and sanitising names', async () => {
    const zoneCount = fixtureRestStatus.lastKnownState.RemoteZoneInfo.filter((z: { NV_Exists?: boolean }) => z.NV_Exists).length

    const customStatus = structuredClone(fixtureRestStatus)
    customStatus.lastKnownState.MasterInfo.LiveOutdoorTemp_oC = 18
    customStatus.lastKnownState.LiveAircon.OutdoorUnit.AmbientSensErr = false
    customStatus.lastKnownState.UserAirconSettings.TurboMode = { Supported: true, Enabled: false }
    customStatus.lastKnownState.UserAirconSettings.QuietModeEnabled = false

    const log = createMockLog()
    const api = makeApi({ matterEnabled: true })
    const fake = createFakeNeoTransport({
      status: () => jsonResponse(customStatus),
    })
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: '  My AC  ', refreshToken: 'rt' }, api, fake.transport)

    const cachedMaster = { UUID: 'matter-uuid-matter:neo000000', displayName: 'Old Name', context: {} } as never
    const staleMatter = { UUID: 'matter-uuid-matter:stale-device', displayName: 'Removed Zone', context: {} } as never
    p.configureMatterAccessory(cachedMaster)
    p.configureMatterAccessory(staleMatter)

    await p.discoverDevices()

    const registeredKinds = api.registerPlatformAccessories.mock.calls.flatMap(
      (call: unknown[]) => (call[2] as Array<{ context: { device: { kind: string } } }>).map(a => a.context.device.kind),
    )
    expect(registeredKinds).toContain('outdoorTemp')
    expect(registeredKinds).toContain('turbo')
    expect(registeredKinds).not.toContain('quiet')
    expect(registeredKinds).toHaveLength(1 + 2 + 1 + 1 + 1 + zoneCount)
    expect(p.accessories.find(a => a.context.device?.kind === 'master')?.displayName).toBe('My AC')
    expect(p.capabilities?.model).toBe('NTW-1000')

    expect(api.matter.registerPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-actronair-neo',
      'ActronAirNeo',
      expect.arrayContaining([
        expect.objectContaining({ UUID: 'matter-uuid-matter:neo000000' }),
      ]),
    )
    expect(api.matter.updateAccessoryState.mock.calls.some((call: unknown[]) => call[0] === 'matter-uuid-matter:neo000000')).toBe(true)
    expect(api.matter.unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-actronair-neo',
      'ActronAirNeo',
      [staleMatter],
    )
  })

  it('isolates bridge sync failures so HAP and Matter do not break each other', async () => {
    const log = createMockLog()
    const api = makeApi({ matterEnabled: true })
    api.matter.registerPlatformAccessories.mockRejectedValue(new Error('Matter daemon crashed'))
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    await p.discoverDevices()

    expect(api.registerPlatformAccessories).toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith('Failed to register Matter accessories: Matter daemon crashed')

    // Conversely, a synchronous HAP bridge throw must not prevent Matter sync from running.
    const log2 = createMockLog()
    const api2 = makeApi({ matterEnabled: true })
    api2.registerPlatformAccessories.mockImplementation(() => {
      throw new Error('HAP registry failed')
    })
    const fake2 = createFakeNeoTransport()
    const p2 = createPlatform(log2, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api2, fake2.transport)

    await p2.discoverDevices()

    expect(log2.error).toHaveBeenCalledWith('Accessory sync failed: HAP registry failed')
    expect(api2.matter.registerPlatformAccessories).toHaveBeenCalled()
  })
})
