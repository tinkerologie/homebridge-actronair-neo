import type { CharacteristicValue, PlatformAccessory } from 'homebridge'
import type { HapAccessoryContext, HapBinding } from './types.js'
import { AFTER_HOURS_LIMITS } from '../neo/controller.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { runHapControl } from './types.js'

const MIN_DURATION_SEC = AFTER_HOURS_LIMITS.minMinutes * AFTER_HOURS_LIMITS.secondsPerMinute
const MAX_DURATION_SEC = AFTER_HOURS_LIMITS.maxMinutes * AFTER_HOURS_LIMITS.secondsPerMinute
const STEP_DURATION_SEC = AFTER_HOURS_LIMITS.stepMinutes * AFTER_HOURS_LIMITS.secondsPerMinute

export type AfterHoursAccessoryContext = Pick<
  HapAccessoryContext,
  'api' | 'log' | 'Service' | 'Characteristic' | 'controller' | 'serial' | 'capabilities'
>

/**
 * HomeKit Valve adapter for After-Hours mode. Valve's `SetDuration` is UINT32 seconds by HAP
 * definition, while clamping and minutes<->seconds conversion live in `NeoHvacController`.
 */
export class AfterHoursAccessory implements HapBinding {
  private readonly unsubscribeState: () => void

  dispose(): void {
    this.unsubscribeState()
  }

  constructor(
    private readonly platform: AfterHoursAccessoryContext,
    private readonly accessory: PlatformAccessory,
  ) {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Actron')
      .setCharacteristic(this.platform.Characteristic.Model, `${this.platform.capabilities?.model ?? 'ActronAir Neo'} After Hours`)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, `${this.platform.serial}-after-hours`)

    const service = this.accessory.getService(this.platform.Service.Valve)
      ?? this.accessory.addService(this.platform.Service.Valve)

    service.setCharacteristic(this.platform.Characteristic.Name, accessory.displayName)
    service.setCharacteristic(this.platform.Characteristic.ValveType, 0 /* GENERIC_VALVE */)

    service.getCharacteristic(this.platform.Characteristic.Active)
      .onGet(() => this.getActive())
      .onSet(value => this.setActive(value))

    service.getCharacteristic(this.platform.Characteristic.InUse)
      .onGet(() => this.getActive())

    service.getCharacteristic(this.platform.Characteristic.SetDuration)
      .setProps({ minValue: MIN_DURATION_SEC, maxValue: MAX_DURATION_SEC, minStep: STEP_DURATION_SEC })
      .updateValue(this.getDuration())
      .onGet(() => this.getDuration())
      .onSet(value => this.setDuration(value))

    this.unsubscribeState = this.platform.controller.onStateChange((changed) => {
      if (changed.has('*') || changed.has(NEO_PATHS.user.afterHoursEnabled)) {
        service.updateCharacteristic(this.platform.Characteristic.Active, this.getActive())
        service.updateCharacteristic(this.platform.Characteristic.InUse, this.getActive())
      }
      if (changed.has('*') || changed.has(NEO_PATHS.user.afterHoursDuration))
        service.updateCharacteristic(this.platform.Characteristic.SetDuration, this.getDuration())
    })
  }

  getActive(): CharacteristicValue {
    return this.platform.controller.isAfterHoursEnabled()
      ? 1
      : 0
  }

  getDuration(): CharacteristicValue {
    return this.platform.controller.getAfterHoursDurationSeconds()
  }

  async setActive(value: CharacteristicValue): Promise<void> {
    const on = Boolean(value)
    await runHapControl(this.platform, () => this.platform.controller.setAfterHoursEnabled(on))
    this.platform.log.debug(`Set after-hours mode -> ${on}`)
  }

  async setDuration(value: CharacteristicValue): Promise<void> {
    const duration = await runHapControl(
      this.platform,
      () => this.platform.controller.setAfterHoursDurationSeconds(Number(value)),
    )
    this.platform.log.debug(`Set after-hours duration -> ${duration}`)
  }
}
