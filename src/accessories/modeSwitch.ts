import type { CharacteristicValue, PlatformAccessory } from 'homebridge'
import type { ModeSwitchMode } from '../neo/controller.js'
import type { HapAccessoryContext, HapBinding } from './types.js'
import { MODE_SWITCH_PATHS } from '../neo/controller.js'
import { runHapControl } from './types.js'

export type { ModeSwitchMode }

export type ModeSwitchAccessoryContext = Pick<
  HapAccessoryContext,
  'api' | 'log' | 'Service' | 'Characteristic' | 'controller' | 'serial' | 'capabilities'
>

/**
 * HomeKit Switch adapter for Away, Quiet, Continuous Mode, and Turbo mode switches.
 * Domain semantics (including speed-preserving Continuous Mode toggles) live in
 * `NeoHvacController`.
 */
export class ModeSwitchAccessory implements HapBinding {
  private readonly unsubscribeState: () => void

  dispose(): void {
    this.unsubscribeState()
  }

  constructor(
    private readonly platform: ModeSwitchAccessoryContext,
    private readonly accessory: PlatformAccessory,
    private readonly mode: ModeSwitchMode,
  ) {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Actron')
      .setCharacteristic(this.platform.Characteristic.Model, `${this.platform.capabilities?.model ?? 'ActronAir Neo'} ${mode} Switch`)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, `${this.platform.serial}-${mode}`)

    const service = this.accessory.getService(this.platform.Service.Switch)
      ?? this.accessory.addService(this.platform.Service.Switch)

    service.setCharacteristic(this.platform.Characteristic.Name, accessory.displayName)
    service.getCharacteristic(this.platform.Characteristic.On)
      .onGet(() => this.getOn())
      .onSet(value => this.setOn(value))

    const path = MODE_SWITCH_PATHS[this.mode]
    this.unsubscribeState = this.platform.controller.onStateChange((changed) => {
      if (changed.has('*') || changed.has(path))
        service.updateCharacteristic(this.platform.Characteristic.On, this.getOn())
    })
  }

  /** Boolean, matching Switch.On's HAP format. */
  getOn(): CharacteristicValue {
    return this.platform.controller.getModeSwitch(this.mode)
  }

  async setOn(value: CharacteristicValue): Promise<void> {
    const on = Boolean(value)
    await runHapControl(this.platform, () => this.platform.controller.setModeSwitch(this.mode, on))
    this.platform.log.debug(`Set ${this.mode} mode -> ${on}`)
  }
}
