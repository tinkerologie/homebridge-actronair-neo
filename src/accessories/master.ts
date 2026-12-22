import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'
import type { MasterClimateTarget, MasterFanSpeed } from '../neo/controller.js'
import type { ActronAirNeoPlatform } from '../platform.js'
import type { DisposableAccessory } from './disposable.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { ClimateMode, FanMode } from '../neo/types.js'
import { runHapControl } from './controlError.js'

/**
 * Suffixes this accessory appends to its own display name for the services that need a name of
 * their own. Exported because platform.ts must leave exactly these alone when it reconciles
 * stale service names — see syncAccessories().
 */
export const MASTER_SERVICE_NAME_SUFFIXES = ['Fan', 'Filter'] as const

/** One RotationSpeed band per supported fan speed, in ascending order. */
interface FanBand { speed: MasterFanSpeed, max: number }

const VALID_FAN_SPEEDS = new Set<FanMode>([
  FanMode.LOW,
  FanMode.MEDIUM,
  FanMode.HIGH,
  FanMode.AUTO,
])

/**
 * Splits the 0-100 RotationSpeed slider into one band per supported speed. When AUTO is
 * supported it keeps today's behaviour: AUTO owns the top 91-100 band and the remaining
 * speeds split 0-90 evenly (which, for the historical 4-speed case, reproduces the old
 * hardcoded 30/60/90/100 thresholds exactly). Without AUTO, all supported speeds split
 * 0-100 evenly.
 */
function computeFanBands(speeds: FanMode[]): FanBand[] {
  const filtered = speeds.filter((s): s is MasterFanSpeed => VALID_FAN_SPEEDS.has(s))
  const safeSpeeds: MasterFanSpeed[] = filtered.length
    ? filtered
    : [FanMode.LOW, FanMode.MEDIUM, FanMode.HIGH]
  const hasAuto = safeSpeeds.includes(FanMode.AUTO)
  const base: MasterFanSpeed[] = safeSpeeds.filter(s => s !== FanMode.AUTO)
  const ceiling = hasAuto ? 90 : 100
  const bands: FanBand[] = base.map((speed, i) => ({
    speed,
    max: Math.round((ceiling * (i + 1)) / base.length),
  }))
  if (hasAuto)
    bands.push({ speed: FanMode.AUTO, max: 100 })
  return bands
}

/**
 * Keep a setpoint inside the range HAP was told about. A device that reports no setpoint (or
 * reports one outside its own limits) must not produce a value HAP rejects — the alternative
 * is an "illegal value" warning on every update and a characteristic HomeKit won't display.
 */
function clampToBounds(value: number | undefined, bounds: { min: number, max: number }): number {
  if (value === undefined || !Number.isFinite(value))
    return bounds.min
  return Math.min(bounds.max, Math.max(bounds.min, value))
}

export class MasterAccessory implements DisposableAccessory {
  private readonly unsubscribeState: () => void

  private readonly hvacService: Service
  private readonly humidityService: Service
  /**
   * Fan-only mode. HomeKit's HeaterCooler has no target state for it (Off/Heat/Cool/Auto is
   * the whole set), so a unit that reports ModeSupport.Fan gets a Fanv2 service alongside the
   * thermostat instead — absent when the unit doesn't support fan-only.
   */
  private readonly fanOnlyService?: Service
  /**
   * Filter status. Maps `Alerts.CleanFilter` onto HomeKit's FilterMaintenance service.
   */
  private readonly filterService: Service
  private readonly fanBands: FanBand[]
  /** Climate modes this unit accepts for TargetHeaterCoolerState — HAP rejects anything outside them. */
  private readonly allowedClimateModes: readonly MasterClimateTarget[]
  /** Effective setpoint range per mode, resolved from the device once at construction. */
  private readonly heatBounds: { min: number, max: number }
  private readonly coolBounds: { min: number, max: number }
  /**
   * Last known-good readings. Serving a sentinel (3000) raw would exceed HAP's bounds and log
   * "supplied illegal value" on every update.
   */
  private lastGoodTemp: number | undefined
  private lastGoodHumidity: number | undefined

  dispose(): void {
    this.unsubscribeState()
  }

  constructor(
    private readonly platform: ActronAirNeoPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    this.fanBands = computeFanBands(this.platform.capabilities?.fanSpeeds ?? [FanMode.LOW, FanMode.MEDIUM, FanMode.HIGH])

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Actron')
      .setCharacteristic(this.platform.Characteristic.Model, this.platform.capabilities?.model ?? 'ActronAir Neo Master Controller')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.platform.serial)

    this.hvacService = this.accessory.getService(this.platform.Service.HeaterCooler)
      || this.accessory.addService(this.platform.Service.HeaterCooler)

    this.humidityService = this.accessory.getService(this.platform.Service.HumiditySensor)
      || this.accessory.addService(this.platform.Service.HumiditySensor)

    this.hvacService.setCharacteristic(this.platform.Characteristic.Name, accessory.displayName)

    this.humidityService.getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(this.getHumidity.bind(this))

    this.humidityService.getCharacteristic(this.platform.Characteristic.StatusActive)
      .onGet(() => this.platform.controller.getMasterHumidity() !== undefined)

    this.hvacService.getCharacteristic(this.platform.Characteristic.Active)
      .onSet(this.setPowerState.bind(this))
      .onGet(this.getPowerState.bind(this))

    this.hvacService.getCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState)
      .onGet(this.getCurrentCompressorMode.bind(this))

    // Only offer the modes the unit reports. AUTO first so it stays the value HAP defaults to.
    const modes = this.platform.capabilities?.modes
    const reportedModes: MasterClimateTarget[] = []
    if (modes?.auto ?? true)
      reportedModes.push(ClimateMode.AUTO)
    if (modes?.heat ?? true)
      reportedModes.push(ClimateMode.HEAT)
    if (modes?.cool ?? true)
      reportedModes.push(ClimateMode.COOL)
    if (reportedModes.length === 0) {
      this.platform.log.warn(
        'This unit reports no cooling, heating or auto mode. HomeKit cannot show a thermostat without one, so all three are being offered — expect the unit to ignore them.',
      )
    }
    this.allowedClimateModes = reportedModes.length
      ? reportedModes
      : [ClimateMode.AUTO, ClimateMode.HEAT, ClimateMode.COOL]

    this.hvacService.getCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState)
      .setProps({
        validValues: this.allowedClimateModes.map(mode => this.toHapClimateTarget(mode)),
      })
      .updateValue(this.getTargetClimateMode())
      .onGet(this.getTargetClimateMode.bind(this))
      .onSet(this.setTargetClimateMode.bind(this))

    this.hvacService.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
      .onGet(this.getCurrentTemperature.bind(this))

    const heatBounds = this.platform.controller.getMasterSetpointBounds('heat')
    const coolBounds = this.platform.controller.getMasterSetpointBounds('cool')
    this.heatBounds = {
      min: Math.max(10, heatBounds.min),
      max: heatBounds.max,
    }
    this.coolBounds = coolBounds

    this.hvacService.getCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature)
      .setProps({
        minValue: this.heatBounds.min,
        maxValue: this.heatBounds.max,
        minStep: 0.5,
      })
      .updateValue(this.getHeatingThresholdTemperature())
      .onGet(this.getHeatingThresholdTemperature.bind(this))
      .onSet(this.setHeatingThresholdTemperature.bind(this))

    this.hvacService.getCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature)
      .setProps({
        minValue: this.coolBounds.min,
        maxValue: this.coolBounds.max,
        minStep: 0.5,
      })
      .updateValue(this.getCoolingThresholdTemperature())
      .onGet(this.getCoolingThresholdTemperature.bind(this))
      .onSet(this.setCoolingThresholdTemperature.bind(this))

    this.hvacService.getCharacteristic(this.platform.Characteristic.RotationSpeed)
      .onSet(this.setFanMode.bind(this))
      .onGet(this.getFanMode.bind(this))

    const cachedFanOnly = this.accessory.getService(this.platform.Service.Fanv2)
    if (modes?.fan ?? true) {
      this.fanOnlyService = cachedFanOnly ?? this.accessory.addService(this.platform.Service.Fanv2)
      this.nameSubService(this.fanOnlyService, 'Fan')

      this.fanOnlyService.getCharacteristic(this.platform.Characteristic.Active)
        .onGet(this.getFanOnlyActive.bind(this))
        .onSet(this.setFanOnlyActive.bind(this))

      this.fanOnlyService.getCharacteristic(this.platform.Characteristic.CurrentFanState)
        .onGet(this.getFanOnlyState.bind(this))

      this.fanOnlyService.getCharacteristic(this.platform.Characteristic.RotationSpeed)
        .onGet(this.getFanMode.bind(this))
        .onSet(this.setFanMode.bind(this))
    }
    else if (cachedFanOnly) {
      this.accessory.removeService(cachedFanOnly)
    }

    this.filterService = this.accessory.getService(this.platform.Service.FilterMaintenance)
      ?? this.accessory.addService(this.platform.Service.FilterMaintenance)
    this.nameSubService(this.filterService, 'Filter')
    this.filterService.getCharacteristic(this.platform.Characteristic.FilterChangeIndication)
      .onGet(this.getFilterChangeIndication.bind(this))

    this.unsubscribeState = this.platform.controller.onStateChange(changed => this.pushCharacteristics(changed))
  }

  private toHapClimateTarget(mode: MasterClimateTarget): number {
    const { AUTO, HEAT, COOL } = this.platform.Characteristic.TargetHeaterCoolerState
    switch (mode) {
      case ClimateMode.AUTO:
        return AUTO
      case ClimateMode.HEAT:
        return HEAT
      case ClimateMode.COOL:
        return COOL
    }
  }

  /**
   * Gives a service on this accessory a name of its own ("<accessory> Fan"). Seeded only
   * while empty so a user's Home app rename stored in `ConfiguredName` is never clobbered.
   */
  private nameSubService(service: Service, suffix: typeof MASTER_SERVICE_NAME_SUFFIXES[number]): void {
    const { ConfiguredName } = this.platform.Characteristic
    const name = `${this.accessory.displayName} ${suffix}`
    service.setCharacteristic(this.platform.Characteristic.Name, name)

    const declared = service.testCharacteristic(ConfiguredName)
    if (!declared)
      service.addOptionalCharacteristic(ConfiguredName)
    if (!declared || !service.getCharacteristic(ConfiguredName).value)
      service.setCharacteristic(ConfiguredName, name)
  }

  private pushCharacteristics(changed: Set<string>): void {
    const all = changed.has('*')

    if (all || changed.has(NEO_PATHS.user.isOn))
      this.hvacService.updateCharacteristic(this.platform.Characteristic.Active, this.getPowerState())

    if (all || changed.has(NEO_PATHS.user.mode))
      this.hvacService.updateCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState, this.getTargetClimateMode())

    if (all || changed.has(NEO_PATHS.user.fanMode))
      this.hvacService.updateCharacteristic(this.platform.Characteristic.RotationSpeed, this.getFanMode())

    if (all || changed.has(NEO_PATHS.user.coolSetpoint))
      this.hvacService.updateCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature, this.getCoolingThresholdTemperature())

    if (all || changed.has(NEO_PATHS.user.heatSetpoint))
      this.hvacService.updateCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature, this.getHeatingThresholdTemperature())

    if (all || changed.has(NEO_PATHS.master.liveTemp))
      this.hvacService.updateCharacteristic(this.platform.Characteristic.CurrentTemperature, this.getCurrentTemperature())

    if (all || changed.has(NEO_PATHS.master.liveHumidity)) {
      this.humidityService.updateCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity, this.getHumidity())
      this.humidityService.updateCharacteristic(
        this.platform.Characteristic.StatusActive,
        this.platform.controller.getMasterHumidity() !== undefined,
      )
    }

    if (all || changed.has(NEO_PATHS.user.isOn) || changed.has(NEO_PATHS.live.compressorMode) || changed.has(NEO_PATHS.live.amRunningFan))
      this.hvacService.updateCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState, this.getCurrentCompressorMode())

    if (this.fanOnlyService) {
      if (all || changed.has(NEO_PATHS.user.isOn) || changed.has(NEO_PATHS.user.mode)) {
        this.fanOnlyService.updateCharacteristic(this.platform.Characteristic.Active, this.getFanOnlyActive())
        this.fanOnlyService.updateCharacteristic(this.platform.Characteristic.CurrentFanState, this.getFanOnlyState())
      }
      if (all || changed.has(NEO_PATHS.live.amRunningFan))
        this.fanOnlyService.updateCharacteristic(this.platform.Characteristic.CurrentFanState, this.getFanOnlyState())
      if (all || changed.has(NEO_PATHS.user.fanMode))
        this.fanOnlyService.updateCharacteristic(this.platform.Characteristic.RotationSpeed, this.getFanMode())
    }

    if (all || changed.has(NEO_PATHS.alerts.cleanFilter))
      this.filterService.updateCharacteristic(this.platform.Characteristic.FilterChangeIndication, this.getFilterChangeIndication())
  }

  getHumidity(): CharacteristicValue {
    const humidity = this.platform.controller.getMasterHumidity()
    if (humidity !== undefined)
      this.lastGoodHumidity = humidity
    return this.lastGoodHumidity ?? 0
  }

  async setPowerState(value: CharacteristicValue): Promise<void> {
    await runHapControl(this.platform, () => this.platform.controller.setMasterPower(value === 1))
    this.platform.log.debug('Set Master Power State -> ', value)
  }

  getPowerState(): CharacteristicValue {
    return this.platform.controller.isMasterOn()
      ? 1
      : 0
  }

  getCurrentCompressorMode(): CharacteristicValue {
    const { INACTIVE, IDLE, HEATING, COOLING } = this.platform.Characteristic.CurrentHeaterCoolerState
    switch (this.platform.controller.getMasterOperatingState()) {
      case 'inactive':
        return INACTIVE
      case 'heating':
        return HEATING
      case 'cooling':
        return COOLING
      case 'idle':
        return IDLE
    }
  }

  async setTargetClimateMode(value: CharacteristicValue): Promise<void> {
    const { AUTO, HEAT, COOL } = this.platform.Characteristic.TargetHeaterCoolerState
    const mode = value === AUTO
      ? ClimateMode.AUTO
      : value === HEAT
        ? ClimateMode.HEAT
        : value === COOL
          ? ClimateMode.COOL
          : undefined
    if (mode === undefined) {
      this.platform.log.debug('Failed To Set Master Climate Mode -> ', value)
      return
    }
    await runHapControl(this.platform, () => this.platform.controller.setMasterClimateMode(mode))
    this.platform.log.debug('Set Master Climate Mode -> ', value)
  }

  getTargetClimateMode(): CharacteristicValue {
    const { target, recognized, rawMode } = this.platform.controller.resolveMasterClimateTarget(this.allowedClimateModes)
    if (!recognized)
      this.platform.log.debug('Failed To Get Master Target Climate Mode -> ', rawMode)
    return this.toHapClimateTarget(target)
  }

  getFanOnlyActive(): CharacteristicValue {
    const { ACTIVE, INACTIVE } = this.platform.Characteristic.Active
    return this.platform.controller.isFanOnlyActive()
      ? ACTIVE
      : INACTIVE
  }

  getFanOnlyState(): CharacteristicValue {
    const { INACTIVE, IDLE, BLOWING_AIR } = this.platform.Characteristic.CurrentFanState
    switch (this.platform.controller.getFanOnlyState()) {
      case 'inactive':
        return INACTIVE
      case 'blowing':
        return BLOWING_AIR
      case 'idle':
        return IDLE
    }
  }

  getFilterChangeIndication(): CharacteristicValue {
    const { FILTER_OK, CHANGE_FILTER } = this.platform.Characteristic.FilterChangeIndication
    return this.platform.controller.isCleanFilterAlert()
      ? CHANGE_FILTER
      : FILTER_OK
  }

  async setFanOnlyActive(value: CharacteristicValue): Promise<void> {
    const on = Number(value) === this.platform.Characteristic.Active.ACTIVE
    await runHapControl(this.platform, () => this.platform.controller.setFanOnly(on))
    this.platform.log.debug('Set Master Fan-Only Mode -> ', on)
  }

  getCurrentTemperature(): CharacteristicValue {
    const temp = this.platform.controller.getMasterTemperature()
    if (temp !== undefined)
      this.lastGoodTemp = temp
    return this.lastGoodTemp ?? 0
  }

  async setHeatingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    await runHapControl(this.platform, () => this.platform.controller.setMasterHeatSetpoint(value as number))
    this.platform.log.debug('Set Master Target Heating Temperature -> ', value)
  }

  getHeatingThresholdTemperature(): CharacteristicValue {
    return clampToBounds(this.platform.controller.getMasterHeatSetpoint(), this.heatBounds)
  }

  async setCoolingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    await runHapControl(this.platform, () => this.platform.controller.setMasterCoolSetpoint(value as number))
    this.platform.log.debug('Set Master Target Cooling Temperature -> ', value)
  }

  getCoolingThresholdTemperature(): CharacteristicValue {
    return clampToBounds(this.platform.controller.getMasterCoolSetpoint(), this.coolBounds)
  }

  async setFanMode(value: CharacteristicValue): Promise<void> {
    const numericValue = Number(value)
    if (Number.isNaN(numericValue)) {
      this.platform.log.error('Invalid fan mode value')
      return
    }
    const band = this.fanBands.find(b => numericValue <= b.max) ?? this.fanBands[this.fanBands.length - 1]
    await runHapControl(this.platform, () => this.platform.controller.setMasterFanSpeed(band.speed))
    this.platform.log.debug(`Set Master Fan Mode (bands: ${this.fanBands.map(b => `${b.speed}<=${b.max}`).join(', ')}) -> `, value)
  }

  getFanMode(): CharacteristicValue {
    const baseMode = this.platform.controller.getBaseFanSpeed()
    const band = baseMode
      ? this.fanBands.find(b => b.speed === baseMode)
      : undefined
    if (!band) {
      this.platform.log.debug('Failed To Get Master Current Fan Mode -> ', this.platform.controller.getRawFanMode())
      return 0
    }
    return band.max
  }
}
