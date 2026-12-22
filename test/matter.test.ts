import type { CommandQueue } from '../src/neo/commands.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { buildMatterAccessory } from '../src/matter/mapping.js'
import { buildMasterMatterAccessory } from '../src/matter/master.js'
import { buildOutdoorTempMatterAccessory } from '../src/matter/sensors.js'
import { buildSwitchMatterAccessory } from '../src/matter/switches.js'
import { changedLimits } from '../src/matter/thermostat.js'
import { runMatterControl, toMatterControlError } from '../src/matter/types.js'
import { buildAfterHoursMatterAccessory } from '../src/matter/valve.js'
import { buildZoneMatterAccessory } from '../src/matter/zone.js'
import { NeoControlError, NeoHvacController } from '../src/neo/controller.js'
import { NeoState } from '../src/neo/state.js'
import { CommandResult, NeoCommand } from '../src/neo/types.js'

const restStatus = JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8'))

function makePlatform(cfgOverrides: Record<string, unknown> = {}, options: { withMatterStatus?: boolean } = {}) {
  const state = new NeoState()
  state.setCloudConnected(true)
  state.replace(JSON.parse(JSON.stringify(restStatus.lastKnownState)))

  const updateAccessoryState = vi.fn().mockResolvedValue(undefined)
  const registerPlatformAccessories = vi.fn().mockResolvedValue(undefined)
  const unregisterPlatformAccessories = vi.fn().mockResolvedValue(undefined)
  const updatePlatformAccessories = vi.fn().mockResolvedValue(undefined)

  class FakeMatterFailure extends Error { readonly code = 'Failure' }
  class FakeMatterTimeout extends Error { readonly code = 'Timeout' }
  class FakeMatterInvalidInState extends Error { readonly code = 'InvalidInState' }
  class FakeMatterInvalidAction extends Error { readonly code = 'InvalidAction' }

  const matterStatus = options.withMatterStatus
    ? {
        Failure: FakeMatterFailure,
        Timeout: FakeMatterTimeout,
        InvalidInState: FakeMatterInvalidInState,
        InvalidAction: FakeMatterInvalidAction,
      }
    : undefined

  const matterApi = {
    uuid: {
      generate: vi.fn((s: string) => `matter-uuid-${s}`),
    },
    deviceTypes: {
      Thermostat: { name: 'Thermostat' },
      Fan: { name: 'Fan' },
      HumiditySensor: { name: 'HumiditySensor' },
      TemperatureSensor: { name: 'TemperatureSensor' },
      OnOffSwitch: { name: 'OnOffSwitch' },
      WaterValve: { name: 'WaterValve' },
    },
    ...(matterStatus
      ? { status: matterStatus }
      : {}),
    updateAccessoryState,
    registerPlatformAccessories,
    unregisterPlatformAccessories,
    updatePlatformAccessories,
  }

  const log = Object.assign(vi.fn(), {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })

  const commands = {
    run: vi.fn().mockResolvedValue(CommandResult.SUCCESS),
    syncEnabledZones: vi.fn(),
  } as unknown as CommandQueue
  const controller = new NeoHvacController({ state, commands })

  const platform = {
    api: {
      matter: matterApi,
      hap: {
        Service: {},
        Characteristic: {},
        uuid: {
          generate: (s: string) => `uuid-${s}`,
        },
      },
      isMatterAvailable: () => true,
      isMatterEnabled: () => true,
    },
    log,
    state,
    commands,
    controller,
    serial: 'NEO123456',
    capabilities: {
      model: 'ActronAir Neo Test Model',
      modes: {
        auto: true,
        heat: true,
        cool: true,
        fan: true,
      },
      fanSpeeds: ['LOW', 'MED', 'HIGH', 'AUTO'],
      supportsTurbo: true,
      supportsVft: false,
      quietModeAvailable: true,
      outdoorTempUsable: true,
    },
    cfg: {
      name: 'Test AC',
      zonesAsHeaterCoolers: true,
      ...cfgOverrides,
    },
  }

  return { platform: platform as never, matterApi, commands: commands as unknown as { run: ReturnType<typeof vi.fn> } }
}

describe('matter layer', () => {
  describe('master thermostat', () => {
    it('creates a Thermostat accessory with fan and humidity parts', () => {
      const { platform } = makePlatform()
      const { accessory, binding } = buildMasterMatterAccessory(platform, {
        id: 'NEO123456',
        displayName: 'Air Conditioner',
        kind: 'master',
      })

      expect(accessory.UUID).toBe('matter-uuid-matter:NEO123456')
      expect(accessory.displayName).toBe('Air Conditioner')
      expect(accessory.deviceType).toEqual({ name: 'Thermostat' })
      expect(accessory.clusters?.thermostat).toBeDefined()
      expect(accessory.clusters?.thermostat?.minSetpointDeadBand).toBe(0)
      expect(accessory.clusters?.thermostat?.occupiedHeatingSetpoint).toBe(2200)
      expect(accessory.clusters?.thermostat?.occupiedCoolingSetpoint).toBe(2200)

      expect(accessory.parts).toHaveLength(2)
      expect(accessory.parts?.[0].id).toBe('fan')
      expect(accessory.parts?.[0].deviceType).toEqual({ name: 'Fan' })
      expect(accessory.parts?.[0].clusters?.fanControl?.fanModeSequence).toBe(2)
      expect(accessory.parts?.[1].id).toBe('humidity')
      expect(accessory.parts?.[1].deviceType).toEqual({ name: 'HumiditySensor' })

      expect(binding.uuid).toBe(accessory.UUID)
    })

    it('handles systemModeChange commands', async () => {
      const { platform, commands } = makePlatform()
      const { accessory } = buildMasterMatterAccessory(platform, {
        id: 'NEO123456',
        displayName: 'Air Conditioner',
        kind: 'master',
      })

      const thermostatHandlers = accessory.handlers?.thermostat
      expect(thermostatHandlers).toBeDefined()

      // Turn Off (0)
      await thermostatHandlers!.systemModeChange!({ systemMode: 0 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.OFF)

      // Turn Auto (1)
      await thermostatHandlers!.systemModeChange!({ systemMode: 1 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.CLIMATE_MODE_AUTO)

      // Turn Cool (3)
      await thermostatHandlers!.systemModeChange!({ systemMode: 3 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.CLIMATE_MODE_COOL)

      // Turn Heat (4)
      await thermostatHandlers!.systemModeChange!({ systemMode: 4 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.CLIMATE_MODE_HEAT)

      // Turn FanOnly (7)
      await thermostatHandlers!.systemModeChange!({ systemMode: 7 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_ONLY_ON)
    })

    it('turns system on first when switching mode while off', async () => {
      const { platform, commands } = makePlatform()
      platform.state.applyDelta({ 'UserAirconSettings.isOn': false })
      const { accessory } = buildMasterMatterAccessory(platform, {
        id: 'NEO123456',
        displayName: 'Air Conditioner',
        kind: 'master',
      })

      const handlers = accessory.handlers!.thermostat!
      await handlers.systemModeChange!({ systemMode: 3 /* Cool */ })
      expect(commands.run).toHaveBeenNthCalledWith(1, NeoCommand.ON)
      expect(commands.run).toHaveBeenNthCalledWith(2, NeoCommand.CLIMATE_MODE_COOL)
    })

    it('fails system mode changes if power-on command fails while off', async () => {
      const { platform, commands } = makePlatform()
      platform.state.applyDelta({ 'UserAirconSettings.isOn': false })
      commands.run.mockResolvedValueOnce(CommandResult.FAILURE)

      const { accessory } = buildMasterMatterAccessory(platform, {
        id: 'NEO123456',
        displayName: 'Air Conditioner',
        kind: 'master',
      })

      await expect(accessory.handlers!.thermostat!.systemModeChange!({ systemMode: 3 })).rejects.toThrow('Command failed to apply')
      expect(commands.run).toHaveBeenCalledTimes(1)
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ON)
    })

    it('handles heating and cooling setpoint changes', async () => {
      const { platform, commands } = makePlatform()
      const { accessory } = buildMasterMatterAccessory(platform, {
        id: 'NEO123456',
        displayName: 'Air Conditioner',
        kind: 'master',
      })

      const handlers = accessory.handlers!.thermostat!

      await handlers.occupiedHeatingSetpointChange!({ occupiedHeatingSetpoint: 2150 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.HEAT_SET_POINT, { heatTemp: 21.5 })

      await handlers.occupiedCoolingSetpointChange!({ occupiedCoolingSetpoint: 2350 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.COOL_SET_POINT, { coolTemp: 23.5 })
    })

    it('handles fan mode and percent changes', async () => {
      const { platform, commands } = makePlatform()
      const { accessory } = buildMasterMatterAccessory(platform, {
        id: 'NEO123456',
        displayName: 'Air Conditioner',
        kind: 'master',
      })

      const fanPart = accessory.parts?.find(p => p.id === 'fan')
      expect(fanPart?.handlers?.fanControl).toBeDefined()
      const handlers = fanPart!.handlers!.fanControl!

      // Fan modes
      await handlers.fanModeChange!({ fanMode: 1 /* Low */ })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_LOW)

      await handlers.fanModeChange!({ fanMode: 2 /* Medium */ })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_MEDIUM)

      await handlers.fanModeChange!({ fanMode: 3 /* High */ })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_HIGH)

      await handlers.fanModeChange!({ fanMode: 5 /* Auto */ })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_AUTO)

      // Rejects turning fan off when system is in climate mode (e.g. COOL)
      await expect(handlers.fanModeChange!({ fanMode: 0 /* Off */ })).rejects.toThrow('Fan cannot be turned off independently of the system')

      // Percent settings
      await handlers.percentSettingChange!({ percentSetting: 25 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_LOW)

      await handlers.percentSettingChange!({ percentSetting: 50 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_MEDIUM)

      await handlers.percentSettingChange!({ percentSetting: 90 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_HIGH)

      await expect(handlers.percentSettingChange!({ percentSetting: 0 })).rejects.toThrow('Fan cannot be turned off independently of the system')

      await handlers.percentSettingChange!({ percentSetting: null })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_AUTO)

      // In FAN mode, turning fan off or setting 0% turns off the system
      platform.state.applyDelta({ 'UserAirconSettings.Mode': 'FAN' })
      await handlers.fanModeChange!({ fanMode: 0 /* Off */ })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.OFF)

      await handlers.percentSettingChange!({ percentSetting: 0 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.OFF)

      // Continuous mode preservation
      platform.state.applyDelta({ 'UserAirconSettings.FanMode': 'MED+CONT' })
      await handlers.fanModeChange!({ fanMode: 1 /* Low */ })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_LOW_CONT)

      await handlers.percentSettingChange!({ percentSetting: 90 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_HIGH_CONT)
    })

    it('syncs state updates via binding.update', async () => {
      const { platform, matterApi } = makePlatform()
      const { binding } = buildMasterMatterAccessory(platform, {
        id: 'NEO123456',
        displayName: 'Air Conditioner',
        kind: 'master',
      })

      binding.update(new Set(['UserAirconSettings.Mode', 'UserAirconSettings.TemperatureSetpoint_Cool_oC']))

      expect(matterApi.updateAccessoryState).toHaveBeenCalledWith(
        binding.uuid,
        'thermostat',
        expect.objectContaining({
          systemMode: expect.any(Number),
          occupiedCoolingSetpoint: 2200,
        }),
      )
    })
  })

  describe('zone accessory', () => {
    it('creates a Thermostat when zonesAsHeaterCoolers is true', () => {
      const { platform } = makePlatform({ zonesAsHeaterCoolers: true })
      const { accessory, binding } = buildZoneMatterAccessory(platform, {
        id: 'zone-0',
        displayName: 'Living Room',
        kind: 'zone',
        zoneIndex: 0,
      })

      expect(accessory.UUID).toBe('matter-uuid-matter:zone-0')
      expect(accessory.deviceType).toEqual({ name: 'Thermostat' })
      expect(accessory.clusters?.thermostat).toBeDefined()
      expect(accessory.handlers?.thermostat).toBeDefined()
      expect(binding.uuid).toBe(accessory.UUID)
    })

    it('a zone setpoint honours the Neo symmetric variance, like the HAP zone (master nudged)', async () => {
      // The fixture reports every NV_Limits variance as 0 and ZoneTemperatureSetpointVariance_oC
      // as 2: with the master cooling at 22, a zone at 28 is outside [20, 24].
      const { platform, commands } = makePlatform({ zonesAsHeaterCoolers: true })
      platform.state.setCloudConnected(true)
      const { accessory } = buildZoneMatterAccessory(platform, {
        id: 'zone-0',
        displayName: 'Living Room',
        kind: 'zone',
        zoneIndex: 0,
      })
      await accessory.handlers!.thermostat!.occupiedCoolingSetpointChange!({ occupiedCoolingSetpoint: 2800 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.COOL_SET_POINT, { coolTemp: 26 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_COOL_SET_POINT, { coolTemp: 28, zoneIndex: 0 })
    })

    it('handles zone systemModeChange as zone enable/disable and reconciles systemMode', async () => {
      const { platform, commands, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
      const { accessory } = buildZoneMatterAccessory(platform, {
        id: 'zone-0',
        displayName: 'Living Room',
        kind: 'zone',
        zoneIndex: 0,
      })

      const handlers = accessory.handlers!.thermostat!

      // Turn Off
      await handlers.systemModeChange!({ systemMode: 0 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_DISABLE, { zoneIndex: 0 })
      expect(matterApi.updateAccessoryState).toHaveBeenCalledWith(
        accessory.UUID,
        'thermostat',
        expect.objectContaining({
          systemMode: expect.any(Number),
        }),
      )

      // Turn On (e.g. Auto = 1)
      await handlers.systemModeChange!({ systemMode: 1 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_ENABLE, { zoneIndex: 0 })
    })

    it('creates an OnOffSwitch when zonesAsHeaterCoolers is false', async () => {
      const { platform, commands, matterApi } = makePlatform({ zonesAsHeaterCoolers: false })
      const { accessory, binding } = buildZoneMatterAccessory(platform, {
        id: 'zone-0',
        displayName: 'Living Room',
        kind: 'zone',
        zoneIndex: 0,
      })

      expect(accessory.UUID).toBe('matter-uuid-matter:zone-0')
      expect(accessory.deviceType).toEqual({ name: 'OnOffSwitch' })
      expect(accessory.clusters?.onOff).toBeDefined()
      expect(accessory.handlers?.onOff).toBeDefined()

      // Should have temperature and humidity parts
      expect(accessory.parts?.some(p => p.id === 'temperature')).toBe(true)
      expect(accessory.parts?.some(p => p.id === 'humidity')).toBe(true)

      // Test switch handlers
      await accessory.handlers!.onOff!.on!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_ENABLE, { zoneIndex: 0 })

      await accessory.handlers!.onOff!.off!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_DISABLE, { zoneIndex: 0 })

      // Test state sync
      matterApi.updateAccessoryState.mockClear()
      binding.update(new Set(['UserAirconSettings.EnabledZones']))
      expect(matterApi.updateAccessoryState).toHaveBeenCalledWith(
        binding.uuid,
        'onOff',
        expect.objectContaining({
          onOff: expect.any(Boolean),
        }),
      )
    })

    it('switch mode reflects EnabledZones directly even when Master is off, while thermostat mode reports Off', () => {
      // Fixture: Master isOn === false, EnabledZones[0] === true, EnabledZones[1] === false
      const { platform: switchPlatform, matterApi: switchMatter } = makePlatform({ zonesAsHeaterCoolers: false })
      const { accessory: swZone0, binding: swBinding0 } = buildZoneMatterAccessory(switchPlatform, {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      })
      const { accessory: swZone1 } = buildZoneMatterAccessory(switchPlatform, {
        id: 'zone-1',
        displayName: 'Zone B',
        kind: 'zone',
        zoneIndex: 1,
      })

      expect(swZone0.clusters?.onOff?.onOff).toBe(true)
      expect(swZone1.clusters?.onOff?.onOff).toBe(false)

      // EnabledZones delta while Master remains off updates switch state accurately
      ;(switchPlatform as { state: NeoState }).state.applyDelta({
        'UserAirconSettings.EnabledZones': [
          false,
          true,
          false,
          false,
          true,
          false,
          false,
          false,
        ],
      })
      switchMatter.updateAccessoryState.mockClear()
      swBinding0.update(new Set(['UserAirconSettings.EnabledZones']))
      expect(switchMatter.updateAccessoryState).toHaveBeenCalledWith(
        swBinding0.uuid,
        'onOff',
        { onOff: false },
      )

      // Thermostat mode still reports Off (0) when Master is off even though EnabledZones[0] is true
      const { platform: thermoPlatform } = makePlatform({ zonesAsHeaterCoolers: true })
      const { accessory: thermoZone0 } = buildZoneMatterAccessory(thermoPlatform, {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      })
      expect(thermoZone0.clusters?.thermostat?.systemMode).toBe(0)
    })

    it('never falls back to unconsumed ZonePosition when EnabledZones omits a zone', () => {
      // Fixture RemoteZoneInfo[0] has raw ZonePosition: 20
      const { platform: switchPlatform } = makePlatform({ zonesAsHeaterCoolers: false })
      ;(switchPlatform as { state: NeoState }).state.applyDelta({
        'UserAirconSettings.isOn': true,
        'UserAirconSettings.EnabledZones': [],
      })
      const { accessory: swZone } = buildZoneMatterAccessory(switchPlatform, {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      })
      expect(swZone.clusters?.onOff?.onOff).toBe(false)

      const { platform: thermoPlatform } = makePlatform({ zonesAsHeaterCoolers: true })
      ;(thermoPlatform as { state: NeoState }).state.applyDelta({
        'UserAirconSettings.isOn': true,
        'UserAirconSettings.EnabledZones': [],
      })
      const { accessory: thermoZone } = buildZoneMatterAccessory(thermoPlatform, {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      })
      expect(thermoZone.clusters?.thermostat?.systemMode).toBe(0)
    })

    it('resolves live NV_Limits at setpoint write time while continuing to clamp cluster updates to registered limits', async () => {
      const { platform, commands, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
      const state = (platform as { state: NeoState }).state
      state.applyDelta({ 'UserAirconSettings.ZoneTemperatureSetpointVariance_oC': 0 })

      // Built with fixture NV_Limits: 16..30 (registered limits: 1600..3000)
      const { accessory, binding } = buildZoneMatterAccessory(platform, {
        id: 'zone-0',
        displayName: 'Zone A',
        kind: 'zone',
        zoneIndex: 0,
      })
      const handlers = accessory.handlers!.thermostat!

      // Narrow NV_Limits live after build -> write clamps to live 27 / 18
      state.applyDelta({
        'NV_Limits.UserSetpoint_oC.setCool_Max': 27,
        'NV_Limits.UserSetpoint_oC.setHeat_Min': 18,
      })
      await handlers.occupiedCoolingSetpointChange!({ occupiedCoolingSetpoint: 2900 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_COOL_SET_POINT, { coolTemp: 27, zoneIndex: 0 })

      await handlers.occupiedHeatingSetpointChange!({ occupiedHeatingSetpoint: 1700 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_HEAT_SET_POINT, { heatTemp: 18, zoneIndex: 0 })

      // Widen NV_Limits live after build -> write honours live 31, while cluster push still clamps to registered 3000
      state.applyDelta({
        'NV_Limits.UserSetpoint_oC.setCool_Max': 31,
        'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 31,
      })
      commands.run.mockClear()
      await handlers.occupiedCoolingSetpointChange!({ occupiedCoolingSetpoint: 3100 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_COOL_SET_POINT, { coolTemp: 31, zoneIndex: 0 })

      matterApi.updateAccessoryState.mockClear()
      binding.update(new Set(['RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC']))
      expect(matterApi.updateAccessoryState).toHaveBeenCalledWith(
        binding.uuid,
        'thermostat',
        { occupiedCoolingSetpoint: 3000 },
      )
    })

    it('truncates switch-mode zone part names to the Matter string limit', () => {
      const { platform } = makePlatform({ zonesAsHeaterCoolers: false })
      const { accessory } = buildZoneMatterAccessory(platform, {
        id: 'zone-0',
        displayName: 'A'.repeat(40),
        kind: 'zone',
        zoneIndex: 0,
      })

      expect(accessory.parts).toBeDefined()
      for (const part of accessory.parts!) {
        expect(part.displayName.length).toBeLessThanOrEqual(32)
      }
    })
  })

  describe('switches (away, quiet, continuousFan, turbo)', () => {
    it('creates away mode switch and toggles on/off', async () => {
      const { platform, commands } = makePlatform()
      const { accessory } = buildSwitchMatterAccessory(platform, {
        id: 'neo-away-mode',
        displayName: 'Away Mode',
        kind: 'away',
      }, 'away')

      expect(accessory.deviceType).toEqual({ name: 'OnOffSwitch' })
      expect(accessory.clusters?.onOff).toBeDefined()

      await accessory.handlers!.onOff!.on!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.AWAY_MODE_ON)

      await accessory.handlers!.onOff!.off!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.AWAY_MODE_OFF)
    })

    it('creates quiet mode switch and toggles on/off', async () => {
      const { platform, commands } = makePlatform()
      const { accessory } = buildSwitchMatterAccessory(platform, {
        id: 'neo-quiet-mode',
        displayName: 'Quiet Mode',
        kind: 'quiet',
      }, 'quiet')

      await accessory.handlers!.onOff!.on!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.QUIET_MODE_ON)

      await accessory.handlers!.onOff!.off!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.QUIET_MODE_OFF)
    })

    it('creates continuous fan switch preserving base fan speed', async () => {
      const { platform, commands } = makePlatform()
      const { accessory } = buildSwitchMatterAccessory(platform, {
        id: 'neo-continuous-fan-mode',
        displayName: 'Continuous Mode',
        kind: 'continuousFan',
      }, 'continuousFan')

      await accessory.handlers!.onOff!.on!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_HIGH_CONT)

      await accessory.handlers!.onOff!.off!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_HIGH)
    })

    it('creates turbo mode switch and toggles on/off', async () => {
      const { platform, commands } = makePlatform()
      const { accessory } = buildSwitchMatterAccessory(platform, {
        id: 'neo-turbo-mode',
        displayName: 'Turbo Mode',
        kind: 'turbo',
      }, 'turbo')

      await accessory.handlers!.onOff!.on!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.TURBO_MODE_ON)

      await accessory.handlers!.onOff!.off!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.TURBO_MODE_OFF)
    })
  })

  describe('sensors (outdoor temp)', () => {
    it('creates outdoor temperature sensor with centidegrees reading', () => {
      const { platform } = makePlatform()
      const { accessory, binding } = buildOutdoorTempMatterAccessory(platform, {
        id: 'neo-outdoor-temp',
        displayName: 'Outdoor Temperature',
        kind: 'outdoorTemp',
      })

      expect(accessory.deviceType).toEqual({ name: 'TemperatureSensor' })
      // Initial value is null because fixture has 3000 sentinel
      expect(accessory.clusters?.temperatureMeasurement?.measuredValue).toBeNull()

      // Update to valid reading without error
      platform.state.applyDelta({
        'MasterInfo.LiveOutdoorTemp_oC': 20,
        'LiveAircon.OutdoorUnit.AmbientSensErr': false,
      })
      binding.update(new Set(['MasterInfo.LiveOutdoorTemp_oC', 'LiveAircon.OutdoorUnit.AmbientSensErr']))
      expect(platform.api.matter?.updateAccessoryState).toHaveBeenCalledWith(
        binding.uuid,
        'temperatureMeasurement',
        { measuredValue: 2000 },
      )

      platform.state.applyDelta({
        'MasterInfo.LiveOutdoorTemp_oC': 3000,
        'LiveAircon.OutdoorUnit.AmbientSensErr': true,
      })
      binding.update(new Set(['MasterInfo.LiveOutdoorTemp_oC', 'LiveAircon.OutdoorUnit.AmbientSensErr']))
      expect(platform.api.matter?.updateAccessoryState).toHaveBeenLastCalledWith(
        binding.uuid,
        'temperatureMeasurement',
        { measuredValue: null },
      )
    })
  })

  describe('valve (after hours)', () => {
    it('creates After Hours valve and handles open/close with duration', async () => {
      const { platform, commands } = makePlatform()
      const { accessory, binding } = buildAfterHoursMatterAccessory(platform, {
        id: 'neo-after-hours-mode',
        displayName: 'After Hours',
        kind: 'afterHours',
      })

      expect(accessory.deviceType).toEqual({ name: 'WaterValve' })
      expect(accessory.clusters?.valveConfigurationAndControl?.defaultOpenDuration).toBe(7200)

      const handlers = accessory.handlers!.valveConfigurationAndControl!

      // Open with duration (60 minutes = 3600 seconds)
      await handlers.open!({ openDuration: 3600 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_DURATION, { duration: 60 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_ON)

      // Close
      await handlers.close!()
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_OFF)

      // State update
      binding.update(new Set(['UserAirconSettings.AfterHours.Enabled']))
      expect(platform.api.matter?.updateAccessoryState).toHaveBeenCalledWith(
        binding.uuid,
        'valveConfigurationAndControl',
        expect.objectContaining({
          currentState: expect.any(Number),
          targetState: expect.any(Number),
        }),
      )
    })
  })

  describe('mapping dispatcher', () => {
    it('dispatches every discovered device kind', () => {
      const { platform } = makePlatform()
      const kinds = [
        { id: 'master', displayName: 'AC', kind: 'master' as const },
        {
          id: 'zone-0',
          displayName: 'Zone 1',
          kind: 'zone' as const,
          zoneIndex: 0,
        },
        { id: 'away', displayName: 'Away', kind: 'away' as const },
        { id: 'quiet', displayName: 'Quiet', kind: 'quiet' as const },
        { id: 'cont', displayName: 'Cont', kind: 'continuousFan' as const },
        { id: 'turbo', displayName: 'Turbo', kind: 'turbo' as const },
        { id: 'outdoor', displayName: 'Outdoor', kind: 'outdoorTemp' as const },
        { id: 'after', displayName: 'After Hours', kind: 'afterHours' as const },
      ]

      for (const dev of kinds) {
        const result = buildMatterAccessory(platform, dev)
        expect(result.accessory).toBeDefined()
        expect(result.binding).toBeDefined()
      }

      expect(() => buildMatterAccessory(platform, { id: 'unknown', displayName: 'Unknown', kind: 'invalid' as never })).toThrow(
        'Unsupported Matter device kind: invalid',
      )
    })
  })

  describe('matterString helper', () => {
    it('truncates strings longer than 32 characters and trims trailing whitespace', async () => {
      const { matterString } = await import('../src/matter/types.js')
      expect(matterString('Short Name')).toBe('Short Name')
      expect(matterString('A'.repeat(40))).toBe('A'.repeat(32))
      expect(matterString('Hello World               ')).toBe('Hello World')
    })
  })

  // Regressions for the Matter findings in issue #52, each checked against the installed
  // Homebridge / matter.js before being fixed.
  describe('issue #52 hardening', () => {
    const master = { id: 'NEO123456', displayName: 'Air Conditioner', kind: 'master' as const }
    const zone = (zoneIndex: number) => ({
      id: `zone-${zoneIndex}`,
      displayName: `Zone ${zoneIndex}`,
      kind: 'zone' as const,
      zoneIndex,
    })

    function thermostatCalls(matterApi: { updateAccessoryState: ReturnType<typeof vi.fn> }) {
      return matterApi.updateAccessoryState.mock.calls
        .filter(call => call[1] === 'thermostat')
        .map(call => call[2] as Record<string, unknown>)
    }

    it('reconciles a zone systemMode from the commanded intent, not the pre-command state', async () => {
      const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
      platform.state.applyDelta({ 'UserAirconSettings.isOn': true, 'UserAirconSettings.Mode': 'COOL' })
      const handlers = buildZoneMatterAccessory(platform, zone(1)).accessory.handlers!.thermostat!

      // Zone 1 is disabled in the fixture; the command queue never touches NeoState, so
      // reading state back here would snap the zone straight back to Off.
      await handlers.systemModeChange!({ systemMode: 3 })
      expect(thermostatCalls(matterApi).at(-1)).toEqual({ systemMode: 3 })

      const enabled = buildZoneMatterAccessory(platform, zone(0)).accessory.handlers!.thermostat!
      await enabled.systemModeChange!({ systemMode: 0 })
      expect(thermostatCalls(matterApi).at(-1)).toEqual({ systemMode: 0 })
    })

    it('shows a zone turned on while the master is off as Off', async () => {
      const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
      const handlers = buildZoneMatterAccessory(platform, zone(1)).accessory.handlers!.thermostat!
      await handlers.systemModeChange!({ systemMode: 1 })
      expect(thermostatCalls(matterApi).at(-1)).toEqual({ systemMode: 0 })
    })

    it('never reports fan mode Auto when the unit has no auto fan', () => {
      const { platform, matterApi } = makePlatform()
      ;(platform as { capabilities: { fanSpeeds: string[] } }).capabilities.fanSpeeds = ['LOW', 'MED', 'HIGH']
      platform.state.applyDelta({ 'UserAirconSettings.isOn': true, 'UserAirconSettings.FanMode': 'AUTO' })

      const { accessory, binding } = buildMasterMatterAccessory(platform, master)
      const fan = accessory.parts!.find(p => p.id === 'fan')!.clusters!.fanControl!
      // matter.js rejects fanMode Auto (5) without the Auto feature, which Homebridge only
      // adds for an Auto fanModeSequence: the whole endpoint fails to initialise.
      expect(fan.fanModeSequence).toBe(0)
      expect(fan.fanMode).toBe(3)

      binding.update(new Set(['UserAirconSettings.FanMode']))
      const fanUpdate = matterApi.updateAccessoryState.mock.calls.find(call => call[1] === 'fanControl')![2]
      expect(fanUpdate.fanMode).toBe(3)
    })

    it('still reports fan mode Auto when the unit supports it', () => {
      const { platform } = makePlatform()
      platform.state.applyDelta({ 'UserAirconSettings.isOn': true, 'UserAirconSettings.FanMode': 'AUTO' })
      const { accessory } = buildMasterMatterAccessory(platform, master)
      expect(accessory.parts!.find(p => p.id === 'fan')!.clusters!.fanControl!.fanMode).toBe(5)
    })

    it('keeps thermostat limits inside the absolute limits and ordered for Auto mode', () => {
      const { platform } = makePlatform()
      platform.state.applyDelta({
        'NV_Limits.UserSetpoint_oC.setHeat_Min': 18,
        'NV_Limits.UserSetpoint_oC.setHeat_Max': 32,
        'NV_Limits.UserSetpoint_oC.setCool_Min': 15,
        'NV_Limits.UserSetpoint_oC.setCool_Max': 31,
      })

      for (const { accessory } of [
        buildMasterMatterAccessory(platform, master),
        buildZoneMatterAccessory(platform, zone(0)),
      ]) {
        const t = accessory.clusters!.thermostat! as Record<string, number>
        expect(t.absMinHeatSetpointLimit).toBeLessThanOrEqual(t.minHeatSetpointLimit)
        expect(t.maxHeatSetpointLimit).toBeLessThanOrEqual(t.absMaxHeatSetpointLimit)
        expect(t.absMinCoolSetpointLimit).toBeLessThanOrEqual(t.minCoolSetpointLimit)
        expect(t.maxCoolSetpointLimit).toBeLessThanOrEqual(t.absMaxCoolSetpointLimit)
        // AutoMode with a zero deadband: matter.js requires minCool >= minHeat, maxCool >= maxHeat.
        expect(t.minCoolSetpointLimit).toBeGreaterThanOrEqual(t.minHeatSetpointLimit)
        expect(t.maxCoolSetpointLimit).toBeGreaterThanOrEqual(t.maxHeatSetpointLimit)
        // The device's own range is honoured, not narrowed to the spec defaults.
        expect(t.minHeatSetpointLimit).toBe(1800)
        expect(t.maxCoolSetpointLimit).toBe(3100)
      }
    })

    it('clamps reported setpoints into the advertised limits', () => {
      const { platform, matterApi } = makePlatform()
      platform.state.applyDelta({
        'UserAirconSettings.TemperatureSetpoint_Heat_oC': 12,
        'UserAirconSettings.TemperatureSetpoint_Cool_oC': 35,
        'RemoteZoneInfo[0].TemperatureSetpoint_Heat_oC': 12,
      })

      const m = buildMasterMatterAccessory(platform, master)
      expect(m.accessory.clusters!.thermostat!.occupiedHeatingSetpoint).toBe(1600)
      expect(m.accessory.clusters!.thermostat!.occupiedCoolingSetpoint).toBe(3000)
      const z = buildZoneMatterAccessory(platform, zone(0))
      expect(z.accessory.clusters!.thermostat!.occupiedHeatingSetpoint).toBe(1600)

      // An out-of-range setpoint pushed later is rejected by matter.js, and Homebridge logs
      // that at error level on every poll, so it must be clamped too.
      m.binding.update(new Set(['*']))
      z.binding.update(new Set(['*']))
      const [masterUpdate, zoneUpdate] = thermostatCalls(matterApi)
      expect(masterUpdate.occupiedHeatingSetpoint).toBe(1600)
      expect(masterUpdate.occupiedCoolingSetpoint).toBe(3000)
      expect(zoneUpdate.occupiedHeatingSetpoint).toBe(1600)
    })

    it('clamps master setpoint writes into the advertised limits', async () => {
      const { platform, commands } = makePlatform()
      const handlers = buildMasterMatterAccessory(platform, master).accessory.handlers!.thermostat!
      await handlers.occupiedHeatingSetpointChange!({ occupiedHeatingSetpoint: 3500 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.HEAT_SET_POINT, { heatTemp: 30 })
      await handlers.occupiedCoolingSetpointChange!({ occupiedCoolingSetpoint: 1000 })
      expect(commands.run).toHaveBeenCalledWith(NeoCommand.COOL_SET_POINT, { coolTemp: 16 })
    })

    it('reports localTemperature as null, not 21C, when there is no reading', () => {
      const { platform } = makePlatform()
      platform.state.applyDelta({ 'MasterInfo.LiveTemp_oC': 999, 'RemoteZoneInfo[0].LiveTemp_oC': 999 })
      expect(buildMasterMatterAccessory(platform, master).accessory.clusters!.thermostat!.localTemperature).toBeNull()
      expect(buildZoneMatterAccessory(platform, zone(0)).accessory.clusters!.thermostat!.localTemperature).toBeNull()
    })

    it('does not update parts or clusters that were never registered', () => {
      const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: false })
      platform.state.applyDelta({
        'MasterInfo.LiveHumidity_pc': 999,
        'RemoteZoneInfo[0].LiveTemp_oC': 999,
        'RemoteZoneInfo[0].LiveHumidity_pc': 999,
      })
      const m = buildMasterMatterAccessory(platform, master)
      const z = buildZoneMatterAccessory(platform, zone(0))
      expect(m.accessory.parts!.map(p => p.id)).toEqual(['fan'])
      expect(z.accessory.parts).toEqual([])
      const zoneHasBattery = z.accessory.clusters!.powerSource !== undefined

      // Readings (and a battery) appear after registration: the parts still don't exist,
      // and Homebridge logs "Part ... not found" at error level for every such update.
      platform.state.applyDelta({
        'MasterInfo.LiveHumidity_pc': 50,
        'RemoteZoneInfo[0].LiveTemp_oC': 21,
        'RemoteZoneInfo[0].LiveHumidity_pc': 50,
      })
      m.binding.update(new Set(['*']))
      z.binding.update(new Set(['*']))

      const calls = matterApi.updateAccessoryState.mock.calls
      expect(calls.filter(call => call[3] === 'humidity' || call[3] === 'temperature')).toEqual([])
      if (!zoneHasBattery)
        expect(calls.filter(call => call[1] === 'powerSource')).toEqual([])
    })

    it('a restored zone keeps the clusters its cached endpoint has: no powerSource the cache never had', () => {
      // Homebridge reuses a restored endpoint whenever device type, parts and features match; a
      // powerSource cluster added since is never created, so every battery update would fail.
      const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
      const zoneIndex = [0, 1, 2, 3, 4, 5, 6, 7].find(zi => buildZoneMatterAccessory(platform, zone(zi)).accessory.clusters!.powerSource !== undefined)!
      const uuid = `matter-uuid-matter:zone-${zoneIndex}`
      ;(platform as unknown as { matterAccessories: Map<string, unknown> }).matterAccessories = new Map([
        [
          uuid,
          {
            UUID: uuid,
            displayName: 'Cached',
            clusters: { thermostat: {} },
          },
        ],
      ])
      const { accessory, binding } = buildZoneMatterAccessory(platform, zone(zoneIndex))
      expect(accessory.clusters!.powerSource).toBeUndefined()
      matterApi.updateAccessoryState.mockClear()
      binding.update(new Set(['*']))
      expect(matterApi.updateAccessoryState.mock.calls.filter(call => call[1] === 'powerSource')).toEqual([])
    })

    it('a restored zone whose cache has a powerSource cluster keeps reporting its battery', () => {
      const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
      const zoneIndex = [0, 1, 2, 3, 4, 5, 6, 7].find(zi => buildZoneMatterAccessory(platform, zone(zi)).accessory.clusters!.powerSource !== undefined)!
      const uuid = `matter-uuid-matter:zone-${zoneIndex}`
      ;(platform as unknown as { matterAccessories: Map<string, unknown> }).matterAccessories = new Map([
        [
          uuid,
          {
            UUID: uuid,
            displayName: 'Cached',
            clusters: { thermostat: {}, powerSource: {} },
          },
        ],
      ])
      const { accessory, binding } = buildZoneMatterAccessory(platform, zone(zoneIndex))
      expect(accessory.clusters!.powerSource).toBeDefined()
      matterApi.updateAccessoryState.mockClear()
      binding.update(new Set(['*']))
      expect(matterApi.updateAccessoryState.mock.calls.filter(call => call[1] === 'powerSource').length).toBe(1)
    })

    it('does not update a zone powerSource cluster registered without a battery', () => {
      const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
      const zoneIndex = [0, 1, 2, 3, 4, 5, 6, 7].find(zi => buildZoneMatterAccessory(platform, zone(zi)).accessory.clusters!.powerSource !== undefined)!
      expect(zoneIndex).toBeDefined()

      // Register while the wireless sensor's peripheral can't be joined (no battery known)...
      const snapshot = JSON.parse(JSON.stringify(restStatus.lastKnownState))
      const unjoined = JSON.parse(JSON.stringify(snapshot))
      for (const p of unjoined.AirconSystem.Peripherals)
        p.SerialNumber = `x-${p.SerialNumber}`
      platform.state.replace(unjoined)
      const { accessory, binding } = buildZoneMatterAccessory(platform, zone(zoneIndex))
      expect(accessory.clusters!.powerSource).toBeUndefined()

      // ...then the battery shows up. The endpoint has no PowerSource cluster to update.
      platform.state.replace(snapshot)
      matterApi.updateAccessoryState.mockClear()
      binding.update(new Set(['*']))
      expect(matterApi.updateAccessoryState.mock.calls.filter(call => call[1] === 'powerSource')).toEqual([])
    })
  })
})

describe('restored Matter thermostat limits (one transactional write)', () => {
  const master = { id: 'NEO123456', displayName: 'Air Conditioner', kind: 'master' as const }
  const zone = (zoneIndex: number) => ({
    id: `zone-${zoneIndex}`,
    displayName: `Zone ${zoneIndex}`,
    kind: 'zone' as const,
    zoneIndex,
  })
  // The device's 16-30 range for both modes, in 0.01 C: heat abs 700-3000, cool abs 1600-3200.
  const next = {
    absMinHeatSetpointLimit: 700,
    absMaxHeatSetpointLimit: 3000,
    minHeatSetpointLimit: 1600,
    maxHeatSetpointLimit: 3000,
    absMinCoolSetpointLimit: 1600,
    absMaxCoolSetpointLimit: 3200,
    minCoolSetpointLimit: 1600,
    maxCoolSetpointLimit: 3000,
  }
  // 1.3.2 could cache heat capped at 26 and cool floored at 20.
  const stale = {
    absMinHeatSetpointLimit: 700,
    absMaxHeatSetpointLimit: 2600,
    minHeatSetpointLimit: 1000,
    maxHeatSetpointLimit: 2600,
    absMinCoolSetpointLimit: 2000,
    absMaxCoolSetpointLimit: 3200,
    minCoolSetpointLimit: 2000,
    maxCoolSetpointLimit: 3200,
  }

  it('changedLimits: nothing when the endpoint already holds these limits', () => {
    expect(changedLimits({ ...next }, next)).toBeUndefined()
  })

  it('changedLimits: every limit attribute when any differs, or nothing is cached', () => {
    expect(changedLimits(stale, next)).toEqual(next)
    expect(changedLimits(undefined, next)).toEqual(next)
    expect(changedLimits({ ...next, maxHeatSetpointLimit: '3000' }, next)).toEqual(next) // a non-number from disk is not trusted
  })

  it.each([
    [
      'master',
      (p: Parameters<typeof buildMasterMatterAccessory>[0]) => buildMasterMatterAccessory(p, master),
      'matter-uuid-matter:NEO123456',
    ],
    [
      'zone',
      (p: Parameters<typeof buildMasterMatterAccessory>[0]) => buildZoneMatterAccessory(p, zone(0)),
      'matter-uuid-matter:zone-0',
    ],
  ])('%s: a full-state push from stale limits carries the new limits and the setpoints in ONE write', (_label, build, uuid) => {
    // Homebridge's updateAccessoryState() only emits an event, so separate writes are not
    // ordered; matter.js validates one write as a single transaction (verified on the real
    // ThermostatServer in every direction and key order).
    const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
    const { binding } = build(platform)
    matterApi.updateAccessoryState.mockClear()
    binding.update(new Set(['*']), stale)
    const thermostatWrites = matterApi.updateAccessoryState.mock.calls.filter(call => call[0] === uuid && call[1] === 'thermostat')
    expect(thermostatWrites).toHaveLength(1)
    expect(thermostatWrites[0][2]).toMatchObject(next)
    expect(thermostatWrites[0][2]).toHaveProperty('occupiedHeatingSetpoint')
    expect(thermostatWrites[0][2]).toHaveProperty('occupiedCoolingSetpoint')
  })

  it('an ordinary update never carries limits', () => {
    const { platform, matterApi } = makePlatform({ zonesAsHeaterCoolers: true })
    const { binding } = buildMasterMatterAccessory(platform, master)
    matterApi.updateAccessoryState.mockClear()
    binding.update(new Set(['*']))
    for (const call of matterApi.updateAccessoryState.mock.calls)
      expect(Object.keys(call[2] as object).some(k => k.endsWith('SetpointLimit'))).toBe(false)
  })
})

describe('matter protocol status error translation (Homebridge 2.5+ and 2.0-2.4 fallback)', () => {
  it('maps NeoControlError reasons to api.matter.status protocol error classes on Homebridge 2.5+', async () => {
    const { platform, matterApi, commands } = makePlatform({}, { withMatterStatus: true })
    const status = (matterApi as unknown as {
      status: {
        Failure: new (msg: string) => Error
        Timeout: new (msg: string) => Error
        InvalidInState: new (msg: string) => Error
        InvalidAction: new (msg: string) => Error
      }
    }).status

    const { accessory: masterAcc } = buildMasterMatterAccessory(platform, {
      id: 'NEO123456',
      displayName: 'Air Conditioner',
      kind: 'master',
    })
    const { accessory: switchAcc } = buildSwitchMatterAccessory(platform, {
      id: 'neo-away-mode',
      displayName: 'Away Mode',
      kind: 'away',
    }, 'away')
    const { accessory: valveAcc } = buildAfterHoursMatterAccessory(platform, {
      id: 'neo-after-hours-mode',
      displayName: 'After Hours',
      kind: 'afterHours',
    })
    const { accessory: zoneThermoAcc } = buildZoneMatterAccessory(platform, {
      id: 'zone-0',
      displayName: 'Zone A',
      kind: 'zone',
      zoneIndex: 0,
    })
    const { platform: switchPlatform } = makePlatform({ zonesAsHeaterCoolers: false }, { withMatterStatus: true })
    const { accessory: zoneSwitchAcc } = buildZoneMatterAccessory(switchPlatform, {
      id: 'zone-0',
      displayName: 'Zone A',
      kind: 'zone',
      zoneIndex: 0,
    })

    // invalid-state -> status.InvalidInState (turning fan off while in COOL mode)
    const fanHandlers = masterAcc.parts!.find(p => p.id === 'fan')!.handlers!.fanControl!
    await expect(fanHandlers.fanModeChange!({ fanMode: 0 })).rejects.toBeInstanceOf(status.InvalidInState)

    // offline -> status.Failure (including zone thermostat and zone switch)
    ;(platform as { state: NeoState }).state.setCloudConnected(false)
    ;(switchPlatform as { state: NeoState }).state.setCloudConnected(false)
    await expect(switchAcc.handlers!.onOff!.on!()).rejects.toBeInstanceOf(status.Failure)
    await expect(valveAcc.handlers!.valveConfigurationAndControl!.close!()).rejects.toBeInstanceOf(status.Failure)
    await expect(zoneThermoAcc.handlers!.thermostat!.systemModeChange!({ systemMode: 3 })).rejects.toBeInstanceOf(status.Failure)
    await expect(zoneThermoAcc.handlers!.thermostat!.occupiedCoolingSetpointChange!({ occupiedCoolingSetpoint: 2400 })).rejects.toBeInstanceOf(status.Failure)
    await expect(zoneSwitchAcc.handlers!.onOff!.on!()).rejects.toMatchObject({ code: 'Failure' })

    // rejected (FAILURE) -> status.Failure
    ;(platform as { state: NeoState }).state.setCloudConnected(true)
    commands.run.mockResolvedValueOnce(CommandResult.FAILURE)
    await expect(switchAcc.handlers!.onOff!.off!()).rejects.toBeInstanceOf(status.Failure)
    commands.run.mockResolvedValueOnce(CommandResult.FAILURE)
    await expect(zoneThermoAcc.handlers!.thermostat!.occupiedHeatingSetpointChange!({ occupiedHeatingSetpoint: 2100 })).rejects.toBeInstanceOf(status.Failure)

    // timeout & invalid-value -> status.Timeout & status.InvalidAction
    expect(toMatterControlError(platform, new NeoControlError('timeout', 'timed out'))).toBeInstanceOf(status.Timeout)
    expect(toMatterControlError(platform, new NeoControlError('invalid-value', 'bad input'))).toBeInstanceOf(status.InvalidAction)
  })

  it('falls back safely to plain Error when api.matter.status is unavailable (Homebridge 2.0-2.4)', async () => {
    const { platform } = makePlatform({}, { withMatterStatus: false })
    const { accessory: switchAcc } = buildSwitchMatterAccessory(platform, {
      id: 'neo-away-mode',
      displayName: 'Away Mode',
      kind: 'away',
    }, 'away')
    ;(platform as { state: NeoState }).state.setCloudConnected(false)

    await expect(switchAcc.handlers!.onOff!.on!()).rejects.toThrow('ActronAir Master Controller is offline')
    expect(toMatterControlError(platform, new NeoControlError('timeout', 'timed out'))).toBeInstanceOf(Error)
    expect(toMatterControlError(platform, new NeoControlError('invalid-state', 'bad state'))).toBeInstanceOf(Error)
    expect(toMatterControlError(platform, new NeoControlError('invalid-value', 'bad value'))).toBeInstanceOf(Error)

    const unexpected = new TypeError('unexpected bug')
    await expect(runMatterControl(platform, async () => {
      throw unexpected
    })).rejects.toBe(unexpected)
  })
})
