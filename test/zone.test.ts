import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ZoneAccessory } from '../src/accessories/zone.js'
import { NeoHvacController } from '../src/neo/controller.js'
import { StatusResponseSchema } from '../src/neo/schemas.js'
import { NeoState } from '../src/neo/state.js'
import { NeoCommand } from '../src/neo/types.js'
import {
  FakeCharacteristicTokens as CharacteristicTypes,
  createFakeHapApi,
  FakeAccessory,
  FakeServiceTokens as ServiceTypes,
} from './helpers/fakeHap.js'

interface MakePlatformOpts {
  zonesAsHeaterCoolers?: boolean
  /** Merged into the fixture's NV_Limits.UserSetpoint_oC. Pass `null` to drop NV_Limits entirely. */
  limits?: Record<string, number> | null
  /** Mutates the raw fixture (before schema parsing) — used to exercise sensor edge cases. */
  mutateRaw?: (raw: { lastKnownState: Record<string, never> }) => void
  /** Supported climate modes, as NeoCapabilities reports them. Defaults to cool+heat+auto. */
  modes?: { cool: boolean, heat: boolean, auto: boolean, fan?: boolean }
}

function makePlatform(opts: MakePlatformOpts = {}) {
  const raw = JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8'))
  opts.mutateRaw?.(raw)

  const tree = StatusResponseSchema.parse(raw).lastKnownState as Record<string, unknown>

  if (opts.limits === null) {
    delete tree.NV_Limits
  }
  else if (opts.limits) {
    Object.assign(
      (tree.NV_Limits as { UserSetpoint_oC: Record<string, number> }).UserSetpoint_oC,
      opts.limits,
    )
  }

  const state = new NeoState()
  state.setCloudConnected(true)
  state.replace(tree as never)

  const commands = {
    run: vi.fn().mockResolvedValue('SUCCESS'),
  }
  const controller = new NeoHvacController({ state, commands })
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }

  const platform = {
    Service: ServiceTypes,
    Characteristic: CharacteristicTypes,
    state,
    commands,
    controller,
    log,
    serial: 'NEO000000',
    capabilities: {
      modes: opts.modes ?? {
        cool: true,
        heat: true,
        auto: true,
        fan: true,
      },
    },
    cfg: {
      zonesAsHeaterCoolers: false,
      ...opts,
    },
    api: createFakeHapApi(),
  } as never

  return {
    platform,
    state,
    commands,
    controller,
    log,
  }
}

describe('zoneAccessory', () => {
  let accessory: FakeAccessory

  beforeEach(() => {
    accessory = new FakeAccessory('Zone A')
  })

  it('exposes a Switch by default, reflects EnabledZones even when Master is off, and toggles zone enablement', async () => {
    const { platform, commands } = makePlatform({ zonesAsHeaterCoolers: false })
    void new ZoneAccessory(platform, accessory as never, 0)

    expect(accessory.getService(ServiceTypes.Switch)).toBeDefined()
    expect(accessory.getService(ServiceTypes.HeaterCooler)).toBeUndefined()

    const onChar = accessory.getService(ServiceTypes.Switch)!.getCharacteristic(CharacteristicTypes.On)
    // Fixture: Master isOn === false, EnabledZones[0] === true -> switch still reflects damper enabled state
    expect(onChar.invokeGet()).toBe(true)

    await onChar.invokeSet(true)
    expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_ENABLE, { zoneIndex: 0 })

    await onChar.invokeSet(false)
    expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_DISABLE, { zoneIndex: 0 })
  })

  it('translates controller failures and offline errors to HAP SERVICE_COMMUNICATION_FAILURE', async () => {
    const { platform, state, commands } = makePlatform({ zonesAsHeaterCoolers: false })
    void new ZoneAccessory(platform, accessory as never, 0)
    const onChar = accessory.getService(ServiceTypes.Switch)!.getCharacteristic(CharacteristicTypes.On)

    commands.run.mockResolvedValueOnce('FAILURE')
    await expect(onChar.invokeSet(true)).rejects.toMatchObject({ hapStatus: -70402 })

    state.setCloudConnected(false)
    await expect(onChar.invokeSet(true)).rejects.toMatchObject({ hapStatus: -70402 })
  })

  it('translates HeaterCooler setpoint and Master-nudge failures to HAP SERVICE_COMMUNICATION_FAILURE', async () => {
    const { platform, commands } = makePlatform({ zonesAsHeaterCoolers: true })
    void new ZoneAccessory(platform, accessory as never, 0)
    const svc = accessory.getService(ServiceTypes.HeaterCooler)!

    commands.run.mockResolvedValueOnce('API_ERROR')
    await expect(svc.getCharacteristic(CharacteristicTypes.CoolingThresholdTemperature).invokeSet(24))
      .rejects
      .toMatchObject({ hapStatus: -70402 })

    // Master nudge failure aborts before sending zone setpoint
    commands.run.mockImplementation(async (command: string) =>
      command === NeoCommand.COOL_SET_POINT
        ? 'API_ERROR'
        : 'SUCCESS')
    await expect(svc.getCharacteristic(CharacteristicTypes.CoolingThresholdTemperature).invokeSet(29))
      .rejects
      .toMatchObject({ hapStatus: -70402 })
  })

  it('exposes HeaterCooler mode with humidity sensor, Active writes, operating states, and live setpoint delegation', async () => {
    const { platform, state, commands } = makePlatform({ zonesAsHeaterCoolers: true })
    void new ZoneAccessory(platform, accessory as never, 0)

    expect(accessory.getService(ServiceTypes.HeaterCooler)).toBeDefined()
    expect(accessory.getService(ServiceTypes.HumiditySensor)).toBeDefined()
    expect(accessory.getService(ServiceTypes.Switch)).toBeUndefined()

    const svc = accessory.getService(ServiceTypes.HeaterCooler)!
    const activeChar = svc.getCharacteristic(CharacteristicTypes.Active)
    const currentChar = svc.getCharacteristic(CharacteristicTypes.CurrentHeaterCoolerState)

    // Master is off in fixture -> zone reports INACTIVE even though EnabledZones[0] is true
    expect(activeChar.invokeGet()).toBe(CharacteristicTypes.Active.INACTIVE)
    expect(currentChar.invokeGet()).toBe(CharacteristicTypes.CurrentHeaterCoolerState.INACTIVE)

    // Writing Active delegates to controller.setZoneEnabled
    await activeChar.invokeSet(CharacteristicTypes.Active.ACTIVE)
    expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_ENABLE, { zoneIndex: 0 })
    await activeChar.invokeSet(CharacteristicTypes.Active.INACTIVE)
    expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_DISABLE, { zoneIndex: 0 })

    // Master turns on -> CurrentHeaterCoolerState tracks idle / heating / cooling
    state.applyDelta({ 'UserAirconSettings.isOn': true, 'LiveAircon.AmRunningFan': true, 'LiveAircon.CompressorMode': 'COOL' })
    expect(activeChar.invokeGet()).toBe(CharacteristicTypes.Active.ACTIVE)
    expect(currentChar.invokeGet()).toBe(CharacteristicTypes.CurrentHeaterCoolerState.COOLING)

    state.applyDelta({ 'LiveAircon.CompressorMode': 'HEAT' })
    expect(currentChar.invokeGet()).toBe(CharacteristicTypes.CurrentHeaterCoolerState.HEATING)

    state.applyDelta({ 'LiveAircon.AmRunningFan': false })
    expect(currentChar.invokeGet()).toBe(CharacteristicTypes.CurrentHeaterCoolerState.IDLE)

    // Fixture zone 0 ("Zone A"): LiveTemp_oC 21.2, Cool 23, Heat 21.5
    expect(svc.getCharacteristic(CharacteristicTypes.CurrentTemperature).invokeGet()).toBe(21.2)
    expect(svc.getCharacteristic(CharacteristicTypes.CoolingThresholdTemperature).invokeGet()).toBe(23)
    expect(svc.getCharacteristic(CharacteristicTypes.HeatingThresholdTemperature).invokeGet()).toBe(21.5)

    // Live NV_Limits update is respected at write time through controller
    state.applyDelta({ 'NV_Limits.UserSetpoint_oC.setCool_Max': 27, 'UserAirconSettings.ZoneTemperatureSetpointVariance_oC': 0 })
    commands.run.mockClear()
    await svc.getCharacteristic(CharacteristicTypes.CoolingThresholdTemperature).invokeSet(29)
    expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_COOL_SET_POINT, { coolTemp: 27, zoneIndex: 0 })

    await svc.getCharacteristic(CharacteristicTypes.HeatingThresholdTemperature).invokeSet(20)
    expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_HEAT_SET_POINT, { heatTemp: 20, zoneIndex: 0 })
  })

  it('issues ZONE_COOL_SET_POINT with the correct zoneIndex for a different zone', async () => {
    const { platform, commands } = makePlatform({ zonesAsHeaterCoolers: true })
    const acc2 = new FakeAccessory('Zone B')
    void new ZoneAccessory(platform, acc2 as never, 1)
    const svc = acc2.getService(ServiceTypes.HeaterCooler)!

    await svc.getCharacteristic(CharacteristicTypes.CoolingThresholdTemperature).invokeSet(22)
    expect(commands.run).toHaveBeenCalledWith(NeoCommand.ZONE_COOL_SET_POINT, { coolTemp: 22, zoneIndex: 1 })
  })

  it('updates its own characteristics on a delta scoped to its zone index', () => {
    const { platform, state } = makePlatform({ zonesAsHeaterCoolers: false })
    void new ZoneAccessory(platform, accessory as never, 0)
    const onChar = accessory.getService(ServiceTypes.Switch)!.getCharacteristic(CharacteristicTypes.On)

    state.applyDelta({
      'UserAirconSettings.EnabledZones': [
        false,
        false,
        false,
        false,
        true,
        false,
        false,
        false,
      ],
    })
    expect(onChar.value).toBe(false)
  })

  it('updates Active/CurrentHeaterCoolerState/TargetHeaterCoolerState when the master is turned off, even though nothing zone-specific changed', () => {
    const { platform, state } = makePlatform({ zonesAsHeaterCoolers: true })
    state.applyDelta({ 'UserAirconSettings.isOn': true })
    void new ZoneAccessory(platform, accessory as never, 0)
    const svc = accessory.getService(ServiceTypes.HeaterCooler)!
    const activeChar = svc.getCharacteristic(CharacteristicTypes.Active)
    activeChar.value = CharacteristicTypes.Active.ACTIVE

    state.applyDelta({ 'UserAirconSettings.isOn': false })

    expect(activeChar.value).toBe(CharacteristicTypes.Active.INACTIVE)
  })

  it('seeds a legal TargetHeaterCoolerState value at construction on a cool-only unit', () => {
    const { platform } = makePlatform({
      zonesAsHeaterCoolers: true,
      modes: {
        cool: true,
        heat: false,
        auto: false,
        fan: false,
      },
    })
    void new ZoneAccessory(platform, accessory as never, 0)
    const targetChar = accessory.getService(ServiceTypes.HeaterCooler)!
      .getCharacteristic(CharacteristicTypes.TargetHeaterCoolerState)

    expect(targetChar.props.validValues).toEqual([CharacteristicTypes.TargetHeaterCoolerState.COOL])
    expect(targetChar.value).toBe(CharacteristicTypes.TargetHeaterCoolerState.COOL)
  })

  it('holds the last real target state when the master goes fan-only, instead of claiming AUTO', () => {
    const { platform, state } = makePlatform({ zonesAsHeaterCoolers: true })
    state.applyDelta({ 'UserAirconSettings.Mode': 'COOL' })
    void new ZoneAccessory(platform, accessory as never, 0)
    const targetChar = accessory.getService(ServiceTypes.HeaterCooler)!
      .getCharacteristic(CharacteristicTypes.TargetHeaterCoolerState)

    state.applyDelta({ 'UserAirconSettings.Mode': 'FAN' })

    expect(targetChar.value).toBe(CharacteristicTypes.TargetHeaterCoolerState.COOL)
  })

  it('ignores deltas that belong to a different zone', () => {
    const { platform, state } = makePlatform({ zonesAsHeaterCoolers: true })
    void new ZoneAccessory(platform, accessory as never, 0)
    const svc = accessory.getService(ServiceTypes.HeaterCooler)!
    const tempChar = svc.getCharacteristic(CharacteristicTypes.CurrentTemperature)
    tempChar.value = 21.2

    state.applyDelta({ 'RemoteZoneInfo[1].LiveTemp_oC': 30 })

    expect(tempChar.value).toBe(21.2)
  })

  it('updates on a full-load "*" change', () => {
    const { platform, commands } = makePlatform({ zonesAsHeaterCoolers: true })

    const fresh = new NeoState()
    fresh.setCloudConnected(true)
    const freshController = new NeoHvacController({ state: fresh, commands })
    const freshAccessory = new FakeAccessory('Zone A')
    const freshPlatform = { ...platform, state: fresh, controller: freshController }
    void new ZoneAccessory(freshPlatform as never, freshAccessory as never, 0)
    const freshChar = freshAccessory.getService(ServiceTypes.HeaterCooler)!.getCharacteristic(CharacteristicTypes.CurrentTemperature)

    fresh.replace(StatusResponseSchema.parse(
      JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8')),
    ).lastKnownState)

    expect(freshChar.value).toBe(21.2)
  })
})

describe('zoneAccessory sensors (battery, temperature, humidity)', () => {
  const wirelessZones = [
    { index: 0, name: 'Zone A', battery: 52 },
    { index: 1, name: 'Zone B', battery: 57 },
    { index: 2, name: 'Zone C', battery: 52 },
    { index: 3, name: 'Zone D', battery: 59 },
  ]

  it.each(wirelessZones)('resolves the real battery for $name (not the old fake 100)', ({ index, name, battery }) => {
    const { platform } = makePlatform()
    const accessory = new FakeAccessory(name)
    void new ZoneAccessory(platform, accessory as never, index)

    const batterySvc = accessory.getService(ServiceTypes.Battery)
    expect(batterySvc).toBeDefined()
    expect(batterySvc!.getCharacteristic(CharacteristicTypes.BatteryLevel).invokeGet()).toBe(battery)
    expect(batterySvc!.getCharacteristic(CharacteristicTypes.ChargingState).invokeGet())
      .toBe(CharacteristicTypes.ChargingState.NOT_CHARGEABLE)
  })

  it('gives the wired zone (Zone E) no Battery service at all', () => {
    const { platform } = makePlatform()
    const accessory = new FakeAccessory('Zone E')
    void new ZoneAccessory(platform, accessory as never, 4)

    expect(accessory.getService(ServiceTypes.Battery)).toBeUndefined()
  })

  it('omits Battery service when wireless serial is unmatched, Peripherals/Sensors/NV_Kind are absent', () => {
    const cases: Array<MakePlatformOpts['mutateRaw']> = [
      (raw) => {
        raw.lastKnownState.AirconSystem.Peripherals = raw.lastKnownState.AirconSystem.Peripherals
          .filter((p: { SerialNumber: string }) => p.SerialNumber !== 'SN000003')
      },
      (raw) => {
        delete raw.lastKnownState.AirconSystem.Peripherals
      },
      (raw) => {
        delete raw.lastKnownState.RemoteZoneInfo[0].Sensors
      },
      (raw) => {
        for (const entry of Object.values(raw.lastKnownState.RemoteZoneInfo[0].Sensors) as Record<string, unknown>[])
          delete entry.NV_Kind
      },
    ]

    for (const mutateRaw of cases) {
      const { platform } = makePlatform({ mutateRaw })
      const accessory = new FakeAccessory('Zone A')
      expect(() => new ZoneAccessory(platform, accessory as never, 0)).not.toThrow()
      expect(accessory.getService(ServiceTypes.Battery)).toBeUndefined()
    }
  })

  it('low-battery threshold: below 20% trips StatusLowBattery, at/above does not', () => {
    const { platform: lowPlatform } = makePlatform({
      mutateRaw: (raw) => {
        raw.lastKnownState.AirconSystem.Peripherals.find((p: { SerialNumber: string }) => p.SerialNumber === 'SN000003')!.RemainingBatteryCapacity_pc = 19
      },
    })
    const lowAccessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(lowPlatform, lowAccessory as never, 0)
    const lowBatterySvc = lowAccessory.getService(ServiceTypes.Battery)!
    expect(lowBatterySvc.getCharacteristic(CharacteristicTypes.StatusLowBattery).invokeGet())
      .toBe(CharacteristicTypes.StatusLowBattery.BATTERY_LEVEL_LOW)

    const { platform: okPlatform } = makePlatform({
      mutateRaw: (raw) => {
        raw.lastKnownState.AirconSystem.Peripherals.find((p: { SerialNumber: string }) => p.SerialNumber === 'SN000003')!.RemainingBatteryCapacity_pc = 20
      },
    })
    const okAccessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(okPlatform, okAccessory as never, 0)
    const okBatterySvc = okAccessory.getService(ServiceTypes.Battery)!
    expect(okBatterySvc.getCharacteristic(CharacteristicTypes.StatusLowBattery).invokeGet())
      .toBe(CharacteristicTypes.StatusLowBattery.BATTERY_LEVEL_NORMAL)
  })

  it('switch mode (default): exposes TemperatureSensor + HumiditySensor with real fixture values', () => {
    const { platform } = makePlatform({ zonesAsHeaterCoolers: false })
    const accessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(platform, accessory as never, 0)

    const tempSvc = accessory.getService(ServiceTypes.TemperatureSensor)
    const humiditySvc = accessory.getService(ServiceTypes.HumiditySensor)
    expect(tempSvc).toBeDefined()
    expect(humiditySvc).toBeDefined()
    expect(tempSvc!.getCharacteristic(CharacteristicTypes.CurrentTemperature).invokeGet()).toBe(21.2)
    expect(humiditySvc!.getCharacteristic(CharacteristicTypes.CurrentRelativeHumidity).invokeGet()).toBe(66.5)
  })

  it('heaterCooler mode: no duplicate TemperatureSensor (HeaterCooler already carries CurrentTemperature)', () => {
    const { platform } = makePlatform({ zonesAsHeaterCoolers: true })
    const accessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(platform, accessory as never, 0)

    expect(accessory.getService(ServiceTypes.TemperatureSensor)).toBeUndefined()
    expect(accessory.getService(ServiceTypes.HeaterCooler)!.getCharacteristic(CharacteristicTypes.CurrentTemperature).invokeGet()).toBe(21.2)
    expect(accessory.getService(ServiceTypes.HumiditySensor)).toBeDefined()
  })

  it('humidity absent: no HumiditySensor service, no fabricated value', () => {
    const { platform } = makePlatform({
      mutateRaw: (raw) => {
        delete raw.lastKnownState.RemoteZoneInfo[0].LiveHumidity_pc
      },
    })
    const accessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(platform, accessory as never, 0)

    expect(accessory.getService(ServiceTypes.HumiditySensor)).toBeUndefined()
  })

  it('toggling zonesAsHeaterCoolers does not leave an orphaned TemperatureSensor', () => {
    const { platform: switchPlatform } = makePlatform({ zonesAsHeaterCoolers: false })
    const accessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(switchPlatform, accessory as never, 0)
    expect(accessory.getService(ServiceTypes.TemperatureSensor)).toBeDefined()

    const { platform: hcPlatform } = makePlatform({ zonesAsHeaterCoolers: true })
    void new ZoneAccessory(hcPlatform, accessory as never, 0)
    expect(accessory.getService(ServiceTypes.TemperatureSensor)).toBeUndefined()
    expect(accessory.getService(ServiceTypes.HeaterCooler)).toBeDefined()

    void new ZoneAccessory(switchPlatform, accessory as never, 0)
    expect(accessory.getService(ServiceTypes.HeaterCooler)).toBeUndefined()
    expect(accessory.getService(ServiceTypes.TemperatureSensor)).toBeDefined()
  })

  it('event-driven: a Peripherals-only delta (no RemoteZoneInfo change) still refreshes battery/StatusActive', () => {
    const { platform, state } = makePlatform()
    const accessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(platform, accessory as never, 0)
    const batterySvc = accessory.getService(ServiceTypes.Battery)!
    const levelChar = batterySvc.getCharacteristic(CharacteristicTypes.BatteryLevel)
    levelChar.value = 52

    state.applyDelta({ 'AirconSystem.Peripherals[0].RemainingBatteryCapacity_pc': 40 })

    expect(levelChar.value).toBe(40)
  })

  it('a dropped wireless sensor reports StatusActive false rather than silently serving a stale reading', () => {
    const { platform } = makePlatform({
      mutateRaw: (raw) => {
        raw.lastKnownState.AirconSystem.Peripherals.find((p: { SerialNumber: string }) => p.SerialNumber === 'SN000003')!.ConnectionState = 'Disconnected'
      },
    })
    const accessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(platform, accessory as never, 0)

    const tempSvc = accessory.getService(ServiceTypes.TemperatureSensor)!
    expect(tempSvc.getCharacteristic(CharacteristicTypes.StatusActive).invokeGet()).toBe(false)
  })

  it('never serves the cloud\'s 3000 sentinel into CurrentTemperature and retains last known-good temperature', () => {
    const { platform: sentinelPlatform } = makePlatform({
      zonesAsHeaterCoolers: true,
      mutateRaw: (raw) => {
        (raw.lastKnownState as never as { RemoteZoneInfo: Array<{ LiveTemp_oC: number }> }).RemoteZoneInfo[0].LiveTemp_oC = 3000
      },
    })
    const sentinelAcc = new FakeAccessory('Zone A')
    void new ZoneAccessory(sentinelPlatform, sentinelAcc as never, 0)
    expect(sentinelAcc.getService(ServiceTypes.HeaterCooler)!.getCharacteristic(CharacteristicTypes.CurrentTemperature).invokeGet()).not.toBe(3000)

    const { platform, state } = makePlatform({ zonesAsHeaterCoolers: true })
    const accessory = new FakeAccessory('Zone A')
    void new ZoneAccessory(platform, accessory as never, 0)
    const char = accessory.getService(ServiceTypes.HeaterCooler)!.getCharacteristic(CharacteristicTypes.CurrentTemperature)
    expect(char.invokeGet()).toBe(21.2)

    state.applyDelta({ 'RemoteZoneInfo[0].LiveTemp_oC': 3000 })
    expect(char.invokeGet()).toBe(21.2)
  })
})

describe('zoneAccessory HAP value hygiene', () => {
  let accessory: FakeAccessory
  beforeEach(() => {
    accessory = new FakeAccessory('Zone A')
  })

  it('threshold getters never serve a value outside the characteristic range (no bare 0)', () => {
    const { platform, state } = makePlatform({ zonesAsHeaterCoolers: true })
    void new ZoneAccessory(platform, accessory as never, 0)
    const svc = accessory.getService(ServiceTypes.HeaterCooler)!
    const heat = svc.getCharacteristic(CharacteristicTypes.HeatingThresholdTemperature)
    const cool = svc.getCharacteristic(CharacteristicTypes.CoolingThresholdTemperature)

    state.applyDelta({ 'RemoteZoneInfo[0].TemperatureSetpoint_Heat_oC': 99, 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 1 })
    expect(heat.invokeGet()).toBe(heat.props.maxValue)
    expect(cool.invokeGet()).toBe(cool.props.minValue)
  })

  it('threshold getters fall back to the range minimum, not 0, when the zone reports no setpoint', () => {
    const { platform } = makePlatform({
      zonesAsHeaterCoolers: true,
      mutateRaw: (raw) => {
        const zone = (raw.lastKnownState.RemoteZoneInfo as unknown as Record<string, unknown>[])[0]
        delete zone.TemperatureSetpoint_Heat_oC
        delete zone.TemperatureSetpoint_Cool_oC
      },
    })
    void new ZoneAccessory(platform, accessory as never, 0)
    const svc = accessory.getService(ServiceTypes.HeaterCooler)!
    const heat = svc.getCharacteristic(CharacteristicTypes.HeatingThresholdTemperature)
    const cool = svc.getCharacteristic(CharacteristicTypes.CoolingThresholdTemperature)
    expect(heat.invokeGet()).toBe(heat.props.minValue)
    expect(cool.invokeGet()).toBe(cool.props.minValue)
    expect(heat.value).toBe(heat.props.minValue)
  })

  it('target mode is a read-only mirror limited to the modes the unit supports', () => {
    const { platform, state } = makePlatform({
      zonesAsHeaterCoolers: true,
      modes: { cool: true, heat: false, auto: false },
    })
    void new ZoneAccessory(platform, accessory as never, 0)
    const target = accessory.getService(ServiceTypes.HeaterCooler)!.getCharacteristic(CharacteristicTypes.TargetHeaterCoolerState)
    expect(target.props.validValues).toEqual([CharacteristicTypes.TargetHeaterCoolerState.COOL])
    expect(target.props.perms).toEqual(['pr', 'ev'])
    state.applyDelta({ 'UserAirconSettings.Mode': 'HEAT' })
    expect(target.invokeGet()).toBe(CharacteristicTypes.TargetHeaterCoolerState.COOL)
  })

  it('switch mode serves On as a boolean (its HAP format)', () => {
    const { platform, state } = makePlatform()
    const zone = new ZoneAccessory(platform, accessory as never, 0)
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
    expect(zone.getEnableState()).toBe(true)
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
    expect(zone.getEnableState()).toBe(false)
  })
})

it('stops state pushes when disposed', () => {
  const { platform, state } = makePlatform()
  const accessory = new FakeAccessory('Zone A')
  const zone = new ZoneAccessory(platform, accessory as never, 0)
  const update = vi.spyOn(accessory.getService(ServiceTypes.Switch)!, 'updateCharacteristic')
  zone.dispose()
  state.applyDelta({ 'UserAirconSettings.EnabledZones[0]': !state.get('UserAirconSettings.EnabledZones[0]') })
  expect(update).not.toHaveBeenCalled()
})
