import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ZoneAccessory } from '../src/accessories/zone.js'
import { ActronAirNeoPlatform, isBridgedHapSupported, sanitizeAccessoryName } from '../src/platform.js'
import { createFakeMatterHostApi } from './helpers/fakeMatter.js'
import {
  createFakeNeoTransport,
  createMockLog,
  fixtureRestStatus,
  fixtureSystems,
  jsonResponse,
} from './helpers/fakeNeoTransport.js'

vi.mock('../src/accessories/zone.js', () => ({
  ZoneAccessory: vi.fn(),
}))

// The platform tests cover HAP/Matter orchestration, not the HAP wrappers (each has its own
// test file). The fake PlatformAccessory here has no services, so the real wrappers would
// throw on construction, and the platform deliberately never registers a new accessory that
// failed to build. Stand-ins that construct cleanly keep these tests about the platform.
function stubWrapper() {
  return vi.fn().mockImplementation(function (this: { dispose: () => void }) {
    this.dispose = vi.fn()
  })
}
vi.mock('../src/accessories/master.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/accessories/master.js')>(),
  MasterAccessory: stubWrapper(),
}))
vi.mock('../src/accessories/modeSwitch.js', () => ({
  ModeSwitchAccessory: stubWrapper(),
}))
vi.mock('../src/accessories/outdoorTemp.js', () => ({
  OutdoorTempAccessory: stubWrapper(),
}))
vi.mock('../src/accessories/afterHours.js', () => ({
  AfterHoursAccessory: stubWrapper(),
}))

interface MakeApiOptions {
  hapEnabled?: boolean
  hapExternalsOnly?: boolean
  matterEnabled?: boolean
  matterExternalsOnly?: boolean
}

function makeApi(options: MakeApiOptions = {}) {
  const handlers: Record<string, () => void> = {}
  const matterEnabled = Boolean(options.matterEnabled)
  const { api: matterHost } = createFakeMatterHostApi({
    available: matterEnabled,
    enabled: matterEnabled,
    externalsOnly: options.matterExternalsOnly ?? false,
  })

  return {
    hap: {
      Service: {},
      Characteristic: {},
      uuid: {
        generate: (s: string) => `uuid-${s}`,
      },
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
      HapStatusError: class {},
    },
    user: {
      storagePath: () => '/tmp/hb',
    },
    on: (event: string, cb: () => void) => { handlers[event] = cb },
    platformAccessory: class {
      context: Record<string, unknown> = {}
      services: unknown[] = []
      constructor(public displayName: string, public UUID: string, public category?: number) {}
    },
    registerPlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn(),
    updatePlatformAccessories: vi.fn(),
    ...(options.hapEnabled !== undefined
      ? {
          isHapEnabled: vi.fn().mockReturnValue(options.hapEnabled),
        }
      : {}),
    ...(options.hapExternalsOnly !== undefined
      ? {
          isHapExternalsOnly: vi.fn().mockReturnValue(options.hapExternalsOnly),
        }
      : {}),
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

beforeEach(() => {
  vi.mocked(ZoneAccessory).mockImplementation(function (this: { dispose: () => void }) {
    this.dispose = vi.fn()
  } as never)
})

afterEach(() => {
  for (const api of activeApis.splice(0))
    api.handlers.shutdown?.()
  vi.mocked(ZoneAccessory).mockReset()
  vi.useRealTimers()
})

describe('isBridgedHapSupported', () => {
  it('defaults to true on Homebridge 2.0–2.4 hosts where HAP transport flags are absent', () => {
    expect(isBridgedHapSupported(makeApi())).toBe(true)
  })

  it('honours Homebridge 2.5+ isHapEnabled and isHapExternalsOnly flags', () => {
    expect(isBridgedHapSupported(makeApi({ hapEnabled: true, hapExternalsOnly: false }))).toBe(true)
    expect(isBridgedHapSupported(makeApi({ hapEnabled: false, hapExternalsOnly: false }))).toBe(false)
    expect(isBridgedHapSupported(makeApi({ hapEnabled: true, hapExternalsOnly: true }))).toBe(false)
    expect(isBridgedHapSupported(makeApi({ hapEnabled: false, hapExternalsOnly: true }))).toBe(false)
  })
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

      const cachedHap = { UUID: 'uuid-cached-hap', displayName: 'Cached HAP', context: {} } as never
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

    it('still starts NeoSession when bridged HAP is disabled but bridged Matter is enabled', async () => {
      const log = createMockLog()
      const api = makeApi({ hapEnabled: false, matterEnabled: true })
      const fake = createFakeNeoTransport()
      const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

      await p.discoverDevices()

      expect(fake.fetchImpl).toHaveBeenCalled()
      expect(api.matter.registerPlatformAccessories).toHaveBeenCalled()
    })
  })

  it.each([
    'rediscovery',
    'failed rebuild',
    'removal',
    'shutdown',
  ])('manages zone listeners on %s', async (action) => {
    const log = createMockLog()
    const api = makeApi()
    let status = structuredClone(fixtureRestStatus)
    const fake = createFakeNeoTransport({
      status: () => jsonResponse(status),
    })
    const p = createPlatform(log, { platform: 'ActronAirNeo', refreshToken: 'rt' }, api, fake.transport)
    const updated = vi.fn()
    vi.mocked(ZoneAccessory).mockImplementation(function (this: { dispose: () => void }, platform, _accessory, index) {
      this.dispose = platform.state.onChange(() => updated(index))
    } as never)

    await p.discoverDevices()
    if (action === 'rediscovery') {
      await p.discoverDevices()
    }
    else if (action === 'failed rebuild') {
      vi.mocked(ZoneAccessory).mockImplementationOnce(class {
        constructor() {
          throw new Error('Transient wrapper failure')
        }
      } as never)
      await p.discoverDevices()
    }
    else if (action === 'removal') {
      status = structuredClone(fixtureRestStatus)
      status.lastKnownState.RemoteZoneInfo[0].NV_Exists = false
      await p.discoverDevices()
    }
    else {
      api.handlers.shutdown()
    }
    updated.mockClear()
    p.state.applyDelta({ 'UserAirconSettings.isOn': !status.lastKnownState.UserAirconSettings.isOn })
    expect(updated.mock.calls.filter(([index]) => index === 0)).toHaveLength(['rediscovery', 'failed rebuild'].includes(action)
      ? 1
      : 0)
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

  it('does not start discovery or notify Matter bindings after shutdown', async () => {
    const log = createMockLog()
    const api = makeApi({ matterEnabled: true })
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', refreshToken: 'rt' }, api, fake.transport)
    await p.discoverDevices()
    fake.fetchImpl.mockClear()
    api.matter.updateAccessoryState.mockClear()

    api.handlers.shutdown()
    await p.discoverDevices()
    p.state.applyDelta({ 'UserAirconSettings.isOn': !fixtureRestStatus.lastKnownState.UserAirconSettings.isOn })

    expect(fake.fetchImpl).not.toHaveBeenCalled()
    expect(api.matter.updateAccessoryState).not.toHaveBeenCalled()
  })

  it('registers master, mode switches, after-hours and one accessory per existing zone', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    await p.discoverDevices()

    const zoneCount = fixtureRestStatus.lastKnownState.RemoteZoneInfo.filter((z: { NV_Exists?: boolean }) => z.NV_Exists).length
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1 + 3 + 1 + zoneCount)
    expect(p.capabilities?.model).toBe('NTW-1000')
  })

  it('never unregisters cached accessories when discovery fails', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport({
      systems: () => { throw new Error('cloud down') },
    })
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)
    p.configureAccessory({ UUID: 'uuid-stale', displayName: 'Old Zone', context: {} } as never)

    await p.discoverDevices()
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
  })

  it('unregisters a genuinely stale cached accessory after a successful discovery', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)
    const stale = { UUID: 'uuid-not-in-discovery', displayName: 'Old Zone', context: {} } as never
    p.configureAccessory(stale)

    await p.discoverDevices()

    expect(api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      [stale],
    )
  })

  it('does not register a brand-new accessory whose wrapper failed to build, while siblings still register', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    vi.mocked(ZoneAccessory).mockImplementationOnce(class {
      constructor() {
        throw new Error('bad characteristic range')
      }
    } as never)

    await expect(p.discoverDevices()).resolves.toBeUndefined()

    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/failed to initialize accessory/i))
    const zoneCount = fixtureRestStatus.lastKnownState.RemoteZoneInfo.filter((z: { NV_Exists?: boolean }) => z.NV_Exists).length
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1 + 3 + 1 + zoneCount - 1)
  })

  it('logs and skips when two discovered devices collide on the same identity', async () => {
    const log = createMockLog()
    const api = makeApi()
    api.hap.uuid.generate = () => 'uuid-collision'
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    await p.discoverDevices()

    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/same identity/i))
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
  })

  it('conditionally registers outdoor temperature, turbo, and quiet mode accessories from capabilities', async () => {
    const zoneCount = fixtureRestStatus.lastKnownState.RemoteZoneInfo.filter((z: { NV_Exists?: boolean }) => z.NV_Exists).length

    // Valid outdoor temp + Turbo supported + Quiet disabled
    const customStatus = structuredClone(fixtureRestStatus)
    customStatus.lastKnownState.MasterInfo.LiveOutdoorTemp_oC = 18
    customStatus.lastKnownState.LiveAircon.OutdoorUnit.AmbientSensErr = false
    customStatus.lastKnownState.UserAirconSettings.TurboMode = { Supported: true, Enabled: false }
    customStatus.lastKnownState.UserAirconSettings.QuietModeEnabled = false

    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport({
      status: () => jsonResponse(customStatus),
    })
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    await p.discoverDevices()

    const registeredKinds = api.registerPlatformAccessories.mock.calls.flatMap(
      (call: unknown[]) => (call[2] as Array<{ context: { device: { kind: string } } }>).map(a => a.context.device.kind),
    )
    expect(registeredKinds).toContain('outdoorTemp')
    expect(registeredKinds).toContain('turbo')
    expect(registeredKinds).not.toContain('quiet')
    expect(registeredKinds).toHaveLength(1 + 2 + 1 + 1 + 1 + zoneCount)
  })

  it('fixes a stale service name while preserving Master Fan/Filter suffixes and enforcing suffix scope', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'ActronAir Neo', refreshToken: 'rt' }, api, fake.transport)
    const makeService = (name: string) => {
      const service = {
        name,
        testCharacteristic: () => true,
        getCharacteristic: () => ({
          get value() { return service.name },
        }),
        updateCharacteristic: (_id: unknown, value: string) => { service.name = value },
      }
      return service
    }

    const stale = makeService('Old Name')
    const fan = makeService('ActronAir Neo Fan')
    const filter = makeService('ActronAir Neo Filter')
    const staleLonger = makeService('ActronAir Neo Upstairs')
    p.configureAccessory({
      UUID: `uuid-${fixtureSystems._embedded['ac-system'][0].serial}`,
      displayName: 'ActronAir Neo',
      context: {},
      services: [stale, fan, filter, staleLonger],
    } as never)

    const zone0 = fixtureRestStatus.lastKnownState.RemoteZoneInfo[0]
    const zoneStaleFan = makeService(`${zone0.NV_Title} Fan`)
    const zoneStaleFilter = makeService(`${zone0.NV_Title} Filter`)
    p.configureAccessory({
      UUID: 'uuid-zone-0',
      displayName: zone0.NV_Title,
      context: {
        device: { kind: 'zone', zoneIndex: 0, id: 'zone-0' },
      },
      services: [zoneStaleFan, zoneStaleFilter],
    } as never)

    await p.discoverDevices()

    expect(stale.name).toBe('ActronAir Neo')
    expect(staleLonger.name).toBe('ActronAir Neo')
    expect(fan.name).toBe('ActronAir Neo Fan')
    expect(filter.name).toBe('ActronAir Neo Filter')
    expect(zoneStaleFan.name).toBe(zone0.NV_Title)
    expect(zoneStaleFilter.name).toBe(zone0.NV_Title)
  })

  it('does not duplicate accessories on a second discovery', async () => {
    const log = createMockLog()
    const api = makeApi()
    const fake = createFakeNeoTransport()
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    await p.discoverDevices()
    const firstRunCalls = api.registerPlatformAccessories.mock.calls.length
    await p.discoverDevices()

    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(firstRunCalls)
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
  })

  it('migrates a zone accessory cached under the old index-plus-title identity and preserves UUID on rename', async () => {
    const log = createMockLog()
    const api = makeApi()
    let status = structuredClone(fixtureRestStatus)
    const fake = createFakeNeoTransport({
      status: () => jsonResponse(status),
    })
    const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

    const zone0 = fixtureRestStatus.lastKnownState.RemoteZoneInfo[0]
    const oldUuid = `uuid-zone-0-${zone0.NV_Title}`
    const cached = {
      UUID: oldUuid,
      displayName: zone0.NV_Title,
      context: {
        device: { kind: 'zone', zoneIndex: 0, id: `zone-0-${zone0.NV_Title}` },
      },
      services: [],
    }
    p.configureAccessory(cached as never)

    await p.discoverDevices()

    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(log.info).toHaveBeenCalledWith(expect.stringMatching(/migrating zone/i))
    expect(p.accessories).toContain(cached)

    status = structuredClone(fixtureRestStatus)
    status.lastKnownState.RemoteZoneInfo[0].NV_Title = 'Totally Renamed Zone'
    await p.discoverDevices()

    expect(cached.UUID).toBe(oldUuid)
    expect(cached.displayName).toBe('Totally Renamed Zone')
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
  })

  describe('matter integration', () => {
    it('detects disabled Matter when not available on bridge', () => {
      const log = createMockLog()
      const api = makeApi({ matterEnabled: false })
      const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x' }, api)
      expect(p.isMatterSupported).toBe(false)
      expect(log.info).toHaveBeenCalledWith('Matter support: disabled')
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

    it('delegates discovery, cache restoration, and stale removal through MatterBridge when enabled', async () => {
      const log = createMockLog()
      const api = makeApi({ matterEnabled: true })
      const fake = createFakeNeoTransport()
      const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)
      expect(p.isMatterSupported).toBe(true)
      expect(log.info).toHaveBeenCalledWith('Matter support: enabled')

      const cachedMaster = { UUID: 'matter-uuid-matter:neo000000', displayName: 'Old Name', context: {} } as never
      const stale = { UUID: 'matter-uuid-matter:stale-device', displayName: 'Removed Zone', context: {} } as never
      p.configureMatterAccessory(cachedMaster)
      p.configureMatterAccessory(stale)

      await p.discoverDevices()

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
        [stale],
      )
    })

    it('isolates Matter failures so HAP accessories still register', async () => {
      const log = createMockLog()
      const api = makeApi({ matterEnabled: true })
      api.matter.registerPlatformAccessories.mockRejectedValue(new Error('Matter daemon crashed'))
      const fake = createFakeNeoTransport()
      const p = createPlatform(log, { platform: 'ActronAirNeo', name: 'x', refreshToken: 'rt' }, api, fake.transport)

      await p.discoverDevices()

      expect(api.registerPlatformAccessories).toHaveBeenCalled()
      expect(log.error).toHaveBeenCalledWith('Failed to register Matter accessories: Matter daemon crashed')
    })
  })
})

describe('sanitizeAccessoryName', () => {
  it('trims edge characters HAP rejects', () => {
    expect(sanitizeAccessoryName('Office 1 ', 'Zone 3')).toBe('Office 1')
    expect(sanitizeAccessoryName('  Master Bedroom  ', 'Zone 1')).toBe('Master Bedroom')
  })

  it('leaves a name HAP already accepts untouched, including interior punctuation', () => {
    expect(sanitizeAccessoryName('Office 1', 'Zone 3')).toBe('Office 1')
    expect(sanitizeAccessoryName('Kids\' Room', 'Zone 2')).toBe('Kids\' Room')
    expect(sanitizeAccessoryName('Zone-A', 'Zone 8')).toBe('Zone-A')
  })

  it('keeps non-ASCII letters, which are valid and common in room names', () => {
    expect(sanitizeAccessoryName('Café', 'Zone 9')).toBe('Café')
  })

  it('falls back when nothing usable survives, rather than naming an accessory ""', () => {
    expect(sanitizeAccessoryName('...', 'Zone 5')).toBe('Zone 5')
    expect(sanitizeAccessoryName('', 'Zone 6')).toBe('Zone 6')
    expect(sanitizeAccessoryName('   ', 'Zone 7')).toBe('Zone 7')
  })
})
