import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'
import type { MasterClimateTarget } from '../neo/controller.js'
import type { ActronAirNeoPlatform } from '../platform.js'
import type { DisposableAccessory } from './disposable.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { ClimateMode } from '../neo/types.js'
import { runHapControl } from './controlError.js'

/** A setpoint as HAP may serve it: inside the declared range, the minimum when unknown. */
function clampToRange(value: number | undefined, range: { min: number, max: number }): number {
  if (value === undefined || !Number.isFinite(value))
    return range.min
  return Math.min(range.max, Math.max(range.min, value))
}

export class ZoneAccessory implements DisposableAccessory {
  private readonly unsubscribeState: () => void

  private readonly zoneService: Service
  private humidityService: Service | undefined
  /** Switch mode only — HeaterCooler mode already carries CurrentTemperature itself. */
  private temperatureService: Service | undefined
  /** Only present for a wireless zone sensor whose serial resolves to a real battery reading. */
  private batteryService: Service | undefined
  /**
   * Last known-good battery reading. BatteryLevel is a required characteristic once the
   * service exists, but a momentarily-missing peripheral must never fabricate a number —
   * see resolveZoneSensor()/neo/sensors.ts. The service itself is only ever added after a
   * real reading has been seen (see the constructor), so this is populated before first use.
   */
  private lastGoodBattery: number | undefined
  /** Same rule for temperature/humidity — see getCurrentTemperature(). */
  private lastGoodTemp: number | undefined
  private lastGoodHumidity: number | undefined
  /** Climate modes this unit supports; the getter never serves anything outside them. */
  private allowedClimateModes: readonly MasterClimateTarget[] = [
    ClimateMode.AUTO,
    ClimateMode.HEAT,
    ClimateMode.COOL,
  ]

  /** Threshold ranges as declared to HAP; the getters clamp into these. */
  private heatRange = { min: 10, max: 30 }
  private coolRange = { min: 20, max: 32 }

  dispose(): void {
    this.unsubscribeState()
  }

  constructor(
    private readonly platform: ActronAirNeoPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly zoneIndex: number,
  ) {
    const zi = this.zoneIndex
    const controller = this.platform.controller

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Actron')
      .setCharacteristic(this.platform.Characteristic.Model, `${this.platform.capabilities?.model ?? 'ActronAir Neo'} Zone Controller`)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, `${this.platform.serial}-zone-${zi}`)

    const tempUsable = controller.getZoneTemperature(zi) !== undefined
    const humidityUsable = controller.getZoneHumidity(zi) !== undefined
    const sensorInfo = controller.getZoneSensor(zi)
    const batteryUsable = sensorInfo.kind === 'wireless' && sensorInfo.batteryPct !== undefined

    if (this.platform.cfg.zonesAsHeaterCoolers) {
      const existingSwitch = this.accessory.getService(this.platform.Service.Switch)
      if (existingSwitch)
        this.accessory.removeService(existingSwitch)

      this.zoneService = this.accessory.getService(this.platform.Service.HeaterCooler)
        || this.accessory.addService(this.platform.Service.HeaterCooler)

      // HeaterCooler already carries CurrentTemperature — a standalone TemperatureSensor
      // would show the same reading twice in the Home app, so it never applies here.
      const existingTempSensor = this.accessory.getService(this.platform.Service.TemperatureSensor)
      if (existingTempSensor)
        this.accessory.removeService(existingTempSensor)
      this.temperatureService = undefined
    }
    else {
      const existingHeaterCooler = this.accessory.getService(this.platform.Service.HeaterCooler)
      if (existingHeaterCooler)
        this.accessory.removeService(existingHeaterCooler)

      this.zoneService = this.accessory.getService(this.platform.Service.Switch)
        || this.accessory.addService(this.platform.Service.Switch)

      if (tempUsable) {
        this.temperatureService = this.accessory.getService(this.platform.Service.TemperatureSensor)
          || this.accessory.addService(this.platform.Service.TemperatureSensor)
      }
      else {
        const existingTempSensor = this.accessory.getService(this.platform.Service.TemperatureSensor)
        if (existingTempSensor)
          this.accessory.removeService(existingTempSensor)
        this.temperatureService = undefined
      }
    }

    // Humidity is gated on availability in both modes — not every sensor model reports it,
    // and a fabricated percentage is worse than an absent accessory (see getUsableZoneHumidity).
    if (humidityUsable) {
      this.humidityService = this.accessory.getService(this.platform.Service.HumiditySensor)
        || this.accessory.addService(this.platform.Service.HumiditySensor)
    }
    else {
      const existingHumidity = this.accessory.getService(this.platform.Service.HumiditySensor)
      if (existingHumidity)
        this.accessory.removeService(existingHumidity)
      this.humidityService = undefined
    }

    // Battery service: only a wireless zone sensor whose serial resolves to a real reading
    // (see resolveZoneSensor). Wired sensors have no battery at all, and an unresolvable
    // wireless serial must never fall back to a fabricated level.
    if (batteryUsable) {
      this.batteryService = this.accessory.getService(this.platform.Service.Battery)
        || this.accessory.addService(this.platform.Service.Battery)
      this.lastGoodBattery = sensorInfo.batteryPct
    }
    else {
      const existingBattery = this.accessory.getService(this.platform.Service.Battery)
      if (existingBattery)
        this.accessory.removeService(existingBattery)
      this.batteryService = undefined
    }

    this.zoneService.setCharacteristic(this.platform.Characteristic.Name, accessory.displayName)

    if (this.platform.cfg.zonesAsHeaterCoolers) {
      this.zoneService.getCharacteristic(this.platform.Characteristic.Active)
        .onSet(this.setActiveState.bind(this))
        .onGet(this.getActiveState.bind(this))

      this.zoneService.getCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState)
        .onGet(this.getCurrentHeaterCoolerState.bind(this))

      // A read-only mirror: zones follow the master's mode and cannot set it. Left writable, the
      // Home app would offer a mode picker whose choice silently did nothing and then reverted.
      // validValues follow the unit's reported modes, as MasterAccessory's do.
      const modes = this.platform.capabilities?.modes
      const reportedModes: MasterClimateTarget[] = []
      if (modes?.auto)
        reportedModes.push(ClimateMode.AUTO)
      if (modes?.heat)
        reportedModes.push(ClimateMode.HEAT)
      if (modes?.cool)
        reportedModes.push(ClimateMode.COOL)
      this.allowedClimateModes = reportedModes.length
        ? reportedModes
        : [ClimateMode.AUTO, ClimateMode.HEAT, ClimateMode.COOL]

      const { Perms } = this.platform.api.hap
      this.zoneService.getCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState)
        .setProps({
          validValues: this.allowedClimateModes.map(mode => this.toHapClimateTarget(mode)),
          perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        })
        .onGet(this.getTargetHeaterCoolerState.bind(this))
      // Called once here for its side effect: it records the mode the system is in now, so a
      // later switch into FAN has something real to hold instead of falling back to AUTO.
      this.getTargetHeaterCoolerState()

      this.zoneService.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
        .onGet(this.getCurrentTemperature.bind(this))

      const heatBounds = controller.getZoneSetpointBounds(zi, 'heat')
      this.heatRange = {
        min: Math.max(10, heatBounds.min),
        max: heatBounds.max,
      }
      this.zoneService.getCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature)
        .setProps({
          minValue: this.heatRange.min,
          maxValue: this.heatRange.max,
          minStep: 0.5,
        })
        // Seed a legal value: HAP's stored default may sit outside the new range.
        .updateValue(this.getHeatingThresholdTemperature())
        .onGet(this.getHeatingThresholdTemperature.bind(this))
        .onSet(this.setHeatingThresholdTemperature.bind(this))

      const coolBounds = controller.getZoneSetpointBounds(zi, 'cool')
      this.coolRange = { min: coolBounds.min, max: coolBounds.max }
      this.zoneService.getCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature)
        .setProps({
          minValue: this.coolRange.min,
          maxValue: this.coolRange.max,
          minStep: 0.5,
        })
        .updateValue(this.getCoolingThresholdTemperature())
        .onGet(this.getCoolingThresholdTemperature.bind(this))
        .onSet(this.setCoolingThresholdTemperature.bind(this))
    }
    else {
      this.zoneService.getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setEnableState.bind(this))
        .onGet(this.getEnableState.bind(this))

      this.temperatureService?.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
        .onGet(this.getCurrentTemperature.bind(this))
    }

    this.humidityService?.getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(this.getCurrentHumidity.bind(this))

    // Connection-state visibility: a dropped sensor should read as "not responding" in the
    // Home app rather than silently keep serving a stale temperature/humidity value. Placed
    // on TemperatureSensor/HumiditySensor (both support the optional StatusActive
    // characteristic) — HeaterCooler does not support it, so a heater-cooler-mode zone
    // without a usable humidity reading has no service left to carry the signal.
    this.temperatureService?.getCharacteristic(this.platform.Characteristic.StatusActive)
      .onGet(this.getSensorActive.bind(this))
    this.humidityService?.getCharacteristic(this.platform.Characteristic.StatusActive)
      .onGet(this.getSensorActive.bind(this))

    this.batteryService?.getCharacteristic(this.platform.Characteristic.BatteryLevel)
      .onGet(this.getBatteryLevel.bind(this))
    this.batteryService?.getCharacteristic(this.platform.Characteristic.ChargingState)
      .onGet(this.getChargingState.bind(this))
    this.batteryService?.getCharacteristic(this.platform.Characteristic.StatusLowBattery)
      .onGet(this.getLowBatteryStatus.bind(this))

    // Single poll loop lives on the platform now; react only to deltas that touch this zone.
    this.unsubscribeState = controller.onStateChange(changed => this.pushCharacteristics(changed))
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

  private pushCharacteristics(changed: Set<string>): void {
    const zi = this.zoneIndex
    const prefix = `${NEO_PATHS.zones}[${zi}].`
    const all = changed.has('*')
    const enabledChanged = changed.has(NEO_PATHS.user.enabledZones)
      || changed.has(`${NEO_PATHS.user.enabledZones}[${zi}]`)
    // getActiveState/getCurrentHeaterCoolerState/getTargetHeaterCoolerState all read these
    // master-level paths — without watching them, e.g. turning the master off leaves every
    // zone tile stale until something zone-specific also happens to change.
    const masterChanged = changed.has(NEO_PATHS.user.isOn)
      || changed.has(NEO_PATHS.user.mode)
      || changed.has(NEO_PATHS.live.compressorMode)
      || changed.has(NEO_PATHS.live.amRunningFan)
    // AirconSystem.Peripherals/.Sensors carry battery/RSSI/connection for every zone's
    // sensor, keyed by serial/designator rather than zone index — not caught by the `prefix`
    // check above, so it needs its own watch. One pass over the set, stopping at the first hit:
    // this runs for every zone on every update, including each temperature tick.
    let mine = all || enabledChanged || masterChanged
    if (!mine) {
      for (const p of changed) {
        if (p.startsWith(prefix) || p.startsWith(NEO_PATHS.system.peripherals) || p.startsWith(NEO_PATHS.system.sensors)) {
          mine = true
          break
        }
      }
    }
    if (!mine)
      return

    if (this.platform.cfg.zonesAsHeaterCoolers) {
      this.zoneService.updateCharacteristic(this.platform.Characteristic.Active, this.getActiveState())
      this.zoneService.updateCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState, this.getCurrentHeaterCoolerState())
      this.zoneService.updateCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState, this.getTargetHeaterCoolerState())
      this.zoneService.updateCharacteristic(this.platform.Characteristic.CurrentTemperature, this.getCurrentTemperature())
      this.zoneService.updateCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature, this.getHeatingThresholdTemperature())
      this.zoneService.updateCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature, this.getCoolingThresholdTemperature())
    }
    else {
      this.zoneService.updateCharacteristic(this.platform.Characteristic.On, this.getEnableState())
      this.temperatureService?.updateCharacteristic(this.platform.Characteristic.CurrentTemperature, this.getCurrentTemperature())
    }
    this.humidityService?.updateCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity, this.getCurrentHumidity())
    this.temperatureService?.updateCharacteristic(this.platform.Characteristic.StatusActive, this.getSensorActive())
    this.humidityService?.updateCharacteristic(this.platform.Characteristic.StatusActive, this.getSensorActive())
    this.batteryService?.updateCharacteristic(this.platform.Characteristic.BatteryLevel, this.getBatteryLevel())
    this.batteryService?.updateCharacteristic(this.platform.Characteristic.StatusLowBattery, this.getLowBatteryStatus())
  }

  private zoneName(): string {
    return this.platform.controller.getZoneName(this.zoneIndex) ?? this.accessory.displayName
  }

  getEnabled(): boolean {
    return this.platform.controller.isZoneEnabled(this.zoneIndex)
  }

  /**
   * Never fabricated: the Battery service only exists (see constructor) once a real reading
   * has been seen, and lastGoodBattery is seeded at that point — a momentarily-missing
   * peripheral serves the last real value instead of inventing one.
   */
  getBatteryLevel(): CharacteristicValue {
    const pct = this.platform.controller.getZoneSensor(this.zoneIndex).batteryPct
    if (pct !== undefined)
      this.lastGoodBattery = pct
    return this.lastGoodBattery ?? 100
  }

  getChargingState(): CharacteristicValue {
    return this.platform.Characteristic.ChargingState.NOT_CHARGEABLE
  }

  /**
   * 20% mirrors the threshold this plugin already used before this fix (and iOS's own
   * "Low Battery" notification threshold) — low enough to avoid nuisance alerts on a coin-cell
   * sensor's normal discharge curve, high enough to leave time to notice and replace it.
   */
  getLowBatteryStatus(): CharacteristicValue {
    return (this.getBatteryLevel() as number) < 20
      ? this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
      : this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL
  }

  /**
   * StatusActive on the TemperatureSensor/HumiditySensor: false only when the sensor is
   * positively known to be disconnected (wireless Peripherals ConnectionState, or wired bus
   * Sensors Detected). Unknown/unresolvable defaults to active — there's no positive signal
   * of a problem, so no fault should be shown.
   */
  getSensorActive(): CharacteristicValue {
    return this.platform.controller.getZoneSensor(this.zoneIndex).connected ?? true
  }

  async setEnableState(value: CharacteristicValue): Promise<void> {
    await runHapControl(this.platform, () => this.platform.controller.setZoneEnabled(this.zoneIndex, Boolean(value)))
    this.platform.log.debug(`Set Zone ${this.zoneName()} Enable State -> `, value)
  }

  getEnableState(): CharacteristicValue {
    return this.getEnabled()
  }

  /**
   * Filtered through the same plausibility check that gates the service itself — in
   * `zonesAsHeaterCoolers` mode CurrentTemperature is registered unconditionally, so serving
   * the raw path would push the cloud's 3000 sentinel into a characteristic HAP caps at 100
   * and log "supplied illegal value" every update. Last-known-good, as in outdoorTemp.ts.
   */
  getCurrentTemperature(): CharacteristicValue {
    const temp = this.platform.controller.getZoneTemperature(this.zoneIndex)
    if (temp !== undefined)
      this.lastGoodTemp = temp
    return this.lastGoodTemp ?? 0
  }

  getCurrentHumidity(): CharacteristicValue {
    const humidity = this.platform.controller.getZoneHumidity(this.zoneIndex)
    if (humidity !== undefined)
      this.lastGoodHumidity = humidity
    return this.lastGoodHumidity ?? 0
  }

  // HeaterCooler-specific methods — zones follow the master unit and cannot set its mode.
  async setActiveState(value: CharacteristicValue): Promise<void> {
    const enable = value === this.platform.Characteristic.Active.ACTIVE
    await runHapControl(this.platform, () => this.platform.controller.setZoneEnabled(this.zoneIndex, enable))
    this.platform.log.debug(`Set Zone ${this.zoneName()} Active State -> `, value)
  }

  getActiveState(): CharacteristicValue {
    return this.platform.controller.isZoneActive(this.zoneIndex)
      ? this.platform.Characteristic.Active.ACTIVE
      : this.platform.Characteristic.Active.INACTIVE
  }

  getCurrentHeaterCoolerState(): CharacteristicValue {
    const { INACTIVE, IDLE, HEATING, COOLING } = this.platform.Characteristic.CurrentHeaterCoolerState
    switch (this.platform.controller.getZoneOperatingState(this.zoneIndex)) {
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

  /**
   * Read-only mirror of the master's mode. FAN gets the same treatment MasterAccessory gives it
   * — hold the last heat/cool/auto value — rather than being flattened to AUTO: fan-only is not
   * "auto", and reporting it as such made every zone tile contradict the master's own tile the
   * moment the system went fan-only.
   */
  getTargetHeaterCoolerState(): CharacteristicValue {
    const { target } = this.platform.controller.resolveMasterClimateTarget(this.allowedClimateModes)
    return this.toHapClimateTarget(target)
  }

  getHeatingThresholdTemperature(): CharacteristicValue {
    return clampToRange(this.platform.controller.getZoneHeatSetpoint(this.zoneIndex), this.heatRange)
  }

  async setHeatingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    const target = await runHapControl(
      this.platform,
      () => this.platform.controller.setZoneHeatSetpoint(this.zoneIndex, value as number),
    )
    this.platform.log.debug(`Set Zone ${this.zoneName()} Heating Temperature -> `, target)
  }

  getCoolingThresholdTemperature(): CharacteristicValue {
    return clampToRange(this.platform.controller.getZoneCoolSetpoint(this.zoneIndex), this.coolRange)
  }

  async setCoolingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    const target = await runHapControl(
      this.platform,
      () => this.platform.controller.setZoneCoolSetpoint(this.zoneIndex, value as number),
    )
    this.platform.log.debug(`Set Zone ${this.zoneName()} Cooling Temperature -> `, target)
  }
}
