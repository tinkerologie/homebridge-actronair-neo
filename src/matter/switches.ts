import type { MatterAccessory } from 'homebridge'
import type { ModeSwitchMode } from '../neo/controller.js'
import type { ActronAirNeoPlatform, Discovered } from '../platform.js'
import type { MatterBinding } from './types.js'
import { MODE_SWITCH_PATHS } from '../neo/controller.js'
import { matterString, runMatterControl } from './types.js'

export type { ModeSwitchMode }

export function buildSwitchMatterAccessory(
  platform: ActronAirNeoPlatform,
  device: Discovered,
  mode: ModeSwitchMode,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = platform.api.matter!
  const controller = platform.controller
  const uuid = matter.uuid.generate(`matter:${device.id}`)
  const path = MODE_SWITCH_PATHS[mode]

  const accessory: MatterAccessory = {
    UUID: uuid,
    displayName: matterString(device.displayName),
    deviceType: matter.deviceTypes.OnOffSwitch,
    manufacturer: 'Actron',
    model: matterString(`${platform.capabilities?.model ?? 'ActronAir Neo'} ${mode}`),
    serialNumber: `${platform.serial}-${mode}`,
    context: { device },
    clusters: {
      onOff: {
        onOff: controller.getModeSwitch(mode),
      },
    },
    handlers: {
      onOff: {
        on: async () => {
          await runMatterControl(platform, () => controller.setModeSwitch(mode, true))
          platform.log.debug(`Matter set ${mode} switch -> On`)
        },
        off: async () => {
          await runMatterControl(platform, () => controller.setModeSwitch(mode, false))
          platform.log.debug(`Matter set ${mode} switch -> Off`)
        },
      },
    },
  }

  const binding: MatterBinding = {
    uuid,
    accessory,
    update: (changed: Set<string>) => {
      if (changed.has('*') || changed.has(path)) {
        platform.api.matter?.updateAccessoryState(uuid, 'onOff', {
          onOff: controller.getModeSwitch(mode),
        }).catch((err) => {
          platform.log.debug(`Failed to update Matter ${mode} switch state: ${(err as Error).message}`)
        })
      }
    },
  }

  return { accessory, binding }
}
