import type { API } from 'homebridge'
import type { HapAccessoryContext } from '../src/accessories/types.js'
import type { Discovered } from '../src/discovered.js'
import type { StatusTree } from '../src/neo/schemas.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { HapBridge, isBridgedHapSupported, sanitizeAccessoryName } from '../src/accessories/bridge.js'
import { parseConfig } from '../src/config.js'
import { deriveCapabilities } from '../src/neo/capabilities.js'
import { NeoHvacController } from '../src/neo/controller.js'
import { StatusResponseSchema } from '../src/neo/schemas.js'
import { NeoState } from '../src/neo/state.js'
import {
  createFakeHapHostApi,
  FakeCharacteristicTokens,
  FakePlatformAccessory,
  FakeService,
  FakeServiceTokens,
} from './helpers/fakeHap.js'

const fixtureTree = StatusResponseSchema.parse(
  JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8')),
).lastKnownState

function createLog() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    log: vi.fn(),
  }
}

interface CreateBridgeOptions {
  hapEnabled?: boolean
  hapExternalsOnly?: boolean
  uuidGenerate?: (id: string) => string
  zonesAsHeaterCoolers?: boolean
  mutateTree?: (tree: StatusTree) => void
}

function createBridgeHarness(options: CreateBridgeOptions = {}) {
  const tree = structuredClone(fixtureTree)
  tree.MasterInfo.LiveOutdoorTemp_oC = 19
  if (tree.LiveAircon.OutdoorUnit)
    tree.LiveAircon.OutdoorUnit.AmbientSensErr = false
  tree.UserAirconSettings.TurboMode = { Supported: true, Enabled: false }
  tree.UserAirconSettings.QuietModeEnabled = true
  options.mutateTree?.(tree)

  const state = new NeoState()
  state.setCloudConnected(true)
  state.replace(tree)

  const commands = {
    run: vi.fn().mockResolvedValue('SUCCESS'),
  }
  const controller = new NeoHvacController({ state, commands })
  const capabilities = deriveCapabilities(state)
  const log = createLog()
  const { api, spies } = createFakeHapHostApi({
    hapEnabled: options.hapEnabled,
    hapExternalsOnly: options.hapExternalsOnly,
    uuidGenerate: options.uuidGenerate,
  })
  const cfg = parseConfig({
    platform: 'ActronAirNeo',
    name: 'ActronAir Neo',
    zonesAsHeaterCoolers: options.zonesAsHeaterCoolers ?? false,
  })

  const host: HapAccessoryContext = {
    api: api as unknown as API,
    log: log as unknown as HapAccessoryContext['log'],
    Service: FakeServiceTokens as unknown as HapAccessoryContext['Service'],
    Characteristic: FakeCharacteristicTokens as unknown as HapAccessoryContext['Characteristic'],
    state,
    controller,
    cfg,
    serial: 'NEO000000',
    capabilities,
  }

  const bridge = new HapBridge(host)
  return {
    bridge,
    host,
    state,
    controller,
    commands,
    log,
    api,
    spies,
  }
}

const fullDiscovered: Discovered[] = [
  { id: 'NEO000000', displayName: 'ActronAir Neo', kind: 'master' },
  { id: 'neo-away-mode', displayName: 'Away Mode', kind: 'away' },
  { id: 'neo-quiet-mode', displayName: 'Quiet Mode', kind: 'quiet' },
  { id: 'neo-continuous-fan-mode', displayName: 'Continuous Mode', kind: 'continuousFan' },
  { id: 'neo-after-hours-mode', displayName: 'After Hours', kind: 'afterHours' },
  { id: 'neo-outdoor-temp', displayName: 'Outdoor Temperature', kind: 'outdoorTemp' },
  { id: 'neo-turbo-mode', displayName: 'Turbo Mode', kind: 'turbo' },
  {
    id: 'zone-0',
    displayName: 'Zone A',
    kind: 'zone',
    zoneIndex: 0,
  },
  {
    id: 'zone-1',
    displayName: 'Zone B',
    kind: 'zone',
    zoneIndex: 1,
  },
]

describe('isBridgedHapSupported', () => {
  it('defaults to true on Homebridge 2.0–2.4 hosts where HAP transport flags are absent', () => {
    const { api } = createFakeHapHostApi()
    expect(isBridgedHapSupported(api as unknown as API)).toBe(true)
  })

  it('honours Homebridge 2.5+ isHapEnabled and isHapExternalsOnly flags', () => {
    expect(isBridgedHapSupported(createFakeHapHostApi({ hapEnabled: true, hapExternalsOnly: false }).api as unknown as API)).toBe(true)
    expect(isBridgedHapSupported(createFakeHapHostApi({ hapEnabled: false, hapExternalsOnly: false }).api as unknown as API)).toBe(false)
    expect(isBridgedHapSupported(createFakeHapHostApi({ hapEnabled: true, hapExternalsOnly: true }).api as unknown as API)).toBe(false)
    expect(isBridgedHapSupported(createFakeHapHostApi({ hapEnabled: false, hapExternalsOnly: true }).api as unknown as API)).toBe(false)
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

describe('hapBridge', () => {
  it.each([
    { label: 'HAP is disabled', hapEnabled: false, hapExternalsOnly: false },
    { label: 'HAP is externals-only', hapEnabled: true, hapExternalsOnly: true },
  ])('skips sync cleanly without unregistering cached accessories when $label', ({ hapEnabled, hapExternalsOnly }) => {
    const { bridge, spies } = createBridgeHarness({ hapEnabled, hapExternalsOnly })
    expect(bridge.isSupported).toBe(false)

    const cached = new FakePlatformAccessory('Cached Zone', 'uuid-stale')
    bridge.configureAccessory(cached as never)

    bridge.sync(fullDiscovered)

    expect(spies.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(spies.updatePlatformAccessories).not.toHaveBeenCalled()
    expect(spies.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(bridge.accessories).toEqual([cached])
  })

  it('registers all discovered device kinds, avoids duplicating on resync, and prunes genuinely stale accessories', () => {
    const { bridge, spies, state } = createBridgeHarness()
    const stale = new FakePlatformAccessory('Old Zone', 'uuid-not-in-discovery')
    bridge.configureAccessory(stale as never)

    bridge.sync(fullDiscovered)

    expect(spies.registerPlatformAccessories).toHaveBeenCalledTimes(fullDiscovered.length)
    expect(spies.unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-actronair-neo',
      'ActronAirNeo',
      [stale],
    )
    expect(bridge.accessories).toHaveLength(fullDiscovered.length)

    // Resyncing the same set registers nothing new and unregisters nothing.
    spies.registerPlatformAccessories.mockClear()
    spies.unregisterPlatformAccessories.mockClear()
    bridge.sync(fullDiscovered)

    expect(spies.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(spies.unregisterPlatformAccessories).not.toHaveBeenCalled()

    // Removing a zone unregisters it and disposes its state subscription.
    const zone1 = bridge.accessories.find(a => a.UUID === 'uuid-zone-1') as unknown as FakePlatformAccessory
    const zone1Switch = zone1.getService(FakeServiceTokens.Switch)!
    zone1Switch.updates.length = 0

    bridge.sync(fullDiscovered.filter(d => d.id !== 'zone-1'))
    expect(spies.unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-actronair-neo',
      'ActronAirNeo',
      [zone1],
    )

    state.applyDelta({
      'UserAirconSettings.EnabledZones': [
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
      ],
    })
    expect(zone1Switch.updates).toHaveLength(0)
  })

  it('migrates a zone accessory cached under the legacy index-plus-title UUID, logs once, and preserves UUID across rename', () => {
    const { bridge, log, spies } = createBridgeHarness()
    const oldUuid = 'uuid-zone-0-Zone A'
    const cached = new FakePlatformAccessory('Zone A', oldUuid)
    cached.context.device = { kind: 'zone', zoneIndex: 0, id: 'zone-0-Zone A' }
    bridge.configureAccessory(cached as never)

    bridge.sync([
      {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      },
    ])

    expect(spies.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(spies.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(bridge.accessories).toEqual([cached])
    expect(cached.context.zoneIdMigrated).toBe(true)
    const migrationLogs = () => log.info.mock.calls.filter(([msg]) => typeof msg === 'string' && /migrating zone/i.test(msg))
    expect(migrationLogs()).toHaveLength(1)

    // Subsequent sync with renamed zone reuses adopted UUID, updates displayName, persists, and does not re-log migration.
    spies.updatePlatformAccessories.mockClear()
    bridge.sync([
      {
        id: 'zone-0',
        displayName: 'Totally Renamed Zone',
        kind: 'zone',
        zoneIndex: 0,
      },
    ])

    expect(cached.UUID).toBe(oldUuid)
    expect(cached.displayName).toBe('Totally Renamed Zone')
    expect(spies.updatePlatformAccessories).toHaveBeenCalledWith([cached])
    expect(spies.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(migrationLogs()).toHaveLength(1)
  })

  it('reconciles stale service names while preserving Master Fan/Filter suffixes and enforcing suffix scope', () => {
    const { bridge, spies } = createBridgeHarness()

    const masterCached = new FakePlatformAccessory('ActronAir Neo', 'uuid-NEO000000')
    const staleSvc = new FakeService('CustomStale')
    staleSvc.setCharacteristic(FakeCharacteristicTokens.Name, 'Old Name')
    const fanSvc = new FakeService(FakeServiceTokens.Fanv2)
    fanSvc.setCharacteristic(FakeCharacteristicTokens.Name, 'ActronAir Neo Fan')
    const filterSvc = new FakeService(FakeServiceTokens.FilterMaintenance)
    filterSvc.setCharacteristic(FakeCharacteristicTokens.Name, 'ActronAir Neo Filter')
    const stalePrefix = new FakeService('CustomPrefix')
    stalePrefix.setCharacteristic(FakeCharacteristicTokens.Name, 'ActronAir Neo Upstairs')
    masterCached.services.push(staleSvc, fanSvc, filterSvc, stalePrefix)
    bridge.configureAccessory(masterCached as never)

    const zoneCached = new FakePlatformAccessory('Zone A', 'uuid-zone-0')
    zoneCached.context.device = { kind: 'zone', zoneIndex: 0, id: 'zone-0' }
    const zoneStaleFan = new FakeService(FakeServiceTokens.TemperatureSensor)
    zoneStaleFan.setCharacteristic(FakeCharacteristicTokens.Name, 'Zone A Fan')
    const zoneStaleFilter = new FakeService(FakeServiceTokens.HumiditySensor)
    zoneStaleFilter.setCharacteristic(FakeCharacteristicTokens.Name, 'Zone A Filter')
    zoneCached.services.push(zoneStaleFan, zoneStaleFilter)
    bridge.configureAccessory(zoneCached as never)

    bridge.sync([
      { id: 'NEO000000', displayName: 'ActronAir Neo', kind: 'master' },
      {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      },
    ])

    expect(staleSvc.getCharacteristic(FakeCharacteristicTokens.Name).value).toBe('ActronAir Neo')
    expect(stalePrefix.getCharacteristic(FakeCharacteristicTokens.Name).value).toBe('ActronAir Neo')
    expect(fanSvc.getCharacteristic(FakeCharacteristicTokens.Name).value).toBe('ActronAir Neo Fan')
    expect(filterSvc.getCharacteristic(FakeCharacteristicTokens.Name).value).toBe('ActronAir Neo Filter')
    expect(zoneStaleFan.getCharacteristic(FakeCharacteristicTokens.Name).value).toBe('Zone A')
    expect(zoneStaleFilter.getCharacteristic(FakeCharacteristicTokens.Name).value).toBe('Zone A')
    expect(spies.updatePlatformAccessories).toHaveBeenCalledWith([masterCached])
    expect(spies.updatePlatformAccessories).toHaveBeenCalledWith([zoneCached])

    // Syncing again when names are already clean does not trigger unnecessary cache writes.
    spies.updatePlatformAccessories.mockClear()
    bridge.sync([
      { id: 'NEO000000', displayName: 'ActronAir Neo', kind: 'master' },
      {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      },
    ])
    expect(spies.updatePlatformAccessories).not.toHaveBeenCalled()
  })

  it('warns and skips when two discovered devices collide on the same UUID', () => {
    const { bridge, log, spies } = createBridgeHarness({
      uuidGenerate: () => 'uuid-collision',
    })

    bridge.sync([
      {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      },
      {
        id: 'zone-1',
        displayName: 'Zone B',
        kind: 'zone',
        zoneIndex: 1,
      },
    ])

    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/same identity/i))
    expect(spies.registerPlatformAccessories).toHaveBeenCalledTimes(1)
  })

  it('skips registering a brand-new accessory whose wrapper throws while still registering siblings', () => {
    const { bridge, log, spies, api } = createBridgeHarness()
    const OriginalAccessory = api.platformAccessory
    let created = 0
    api.platformAccessory = class extends OriginalAccessory {
      constructor(displayName: string, uuid: string) {
        super(displayName, uuid)
        created += 1
        // Drop AccessoryInformation on the first new accessory so its wrapper throws during init.
        if (created === 1)
          this.services = []
      }
    } as typeof FakePlatformAccessory

    expect(() => bridge.sync([
      {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      },
      {
        id: 'zone-1',
        displayName: 'Zone B',
        kind: 'zone',
        zoneIndex: 1,
      },
    ])).not.toThrow()

    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/failed to initialize accessory "Zone A"/i))
    expect(spies.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(bridge.accessories.map(a => a.displayName)).toEqual(['Zone B'])
  })

  it('disposes the previous binding only after a replacement initializes, keeps a cached accessory usable on failed rebuild, and disposes all on shutdown', () => {
    const { bridge, state, spies, log } = createBridgeHarness()
    const zoneDevice: Discovered = {
      id: 'zone-0',
      displayName: 'Zone A',
      kind: 'zone',
      zoneIndex: 0,
    }

    // Initial sync builds binding #1.
    bridge.sync([zoneDevice])
    const cached = bridge.accessories[0] as unknown as FakePlatformAccessory
    const switchService = cached.getService(FakeServiceTokens.Switch)!

    // Successful resync builds binding #2 and disposes binding #1 so state changes push exactly once.
    bridge.sync([zoneDevice])
    switchService.updates.length = 0
    state.applyDelta({
      'UserAirconSettings.EnabledZones': [
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
      ],
    })
    expect(switchService.updates.filter(u => u.id === FakeCharacteristicTokens.On)).toHaveLength(1)

    // Corrupt AccessoryInformation temporarily so rebuild #3 throws.
    // Cached accessory MUST stay in `wanted` (never pruned) AND keep binding #2 live!
    const savedInfo = cached.getService(FakeServiceTokens.AccessoryInformation)!
    cached.removeService(savedInfo)

    bridge.sync([zoneDevice])
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/failed to initialize accessory "Zone A"/i))
    expect(spies.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(bridge.accessories).toEqual([cached])

    switchService.updates.length = 0
    state.applyDelta({
      'UserAirconSettings.EnabledZones': [
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
      ],
    })
    expect(switchService.updates.filter(u => u.id === FakeCharacteristicTokens.On)).toHaveLength(1)

    // dispose() unsubscribes all live bindings and prevents any later syncs from registering or pushing.
    bridge.dispose()
    switchService.updates.length = 0
    state.applyDelta({
      'UserAirconSettings.EnabledZones': [
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
      ],
    })
    expect(switchService.updates).toHaveLength(0)

    spies.registerPlatformAccessories.mockClear()
    bridge.sync([
      {
        id: 'zone-1',
        displayName: 'Zone B',
        kind: 'zone',
        zoneIndex: 1,
      },
    ])
    expect(spies.registerPlatformAccessories).not.toHaveBeenCalled()
  })
})
