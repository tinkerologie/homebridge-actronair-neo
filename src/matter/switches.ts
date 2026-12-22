import type { MatterAccessory } from 'homebridge'
import type { Discovered } from '../discovered.js'
import type { ModeSwitchMode } from '../neo/controller.js'
import type { MatterBinding, MatterBridgeHost } from './types.js'
import { MODE_SWITCH_PATHS } from '../neo/controller.js'
import { matterClusterNames, matterString, pushClusterState, runMatterControl } from './types.js'

export type { ModeSwitchMode }

export function buildSwitchMatterAccessory(
  host: MatterBridgeHost,
  device: Discovered,
  mode: ModeSwitchMode,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = host.api.matter!
  const clusters = matterClusterNames(matter)
  const controller = host.controller
  const uuid = matter.uuid.generate(`matter:${device.id}`)
  const path = MODE_SWITCH_PATHS[mode]

  const accessory: MatterAccessory = {
    UUID: uuid,
    displayName: matterString(device.displayName),
    deviceType: matter.deviceTypes.OnOffSwitch,
    manufacturer: 'Actron',
    model: matterString(`${host.capabilities?.model ?? 'ActronAir Neo'} ${mode}`),
    serialNumber: matterString(`${host.serial}-${mode}`),
    context: { device },
    clusters: {
      [clusters.onOff]: {
        onOff: controller.getModeSwitch(mode),
      },
    },
    handlers: {
      [clusters.onOff]: {
        on: async () => {
          await runMatterControl(host, () => controller.setModeSwitch(mode, true))
          host.log.debug(`Matter set ${mode} switch -> On`)
        },
        off: async () => {
          await runMatterControl(host, () => controller.setModeSwitch(mode, false))
          host.log.debug(`Matter set ${mode} switch -> Off`)
        },
      },
    },
  }

  const binding: MatterBinding = {
    uuid,
    accessory,
    update: (changed: Set<string>) => {
      if (changed.has('*') || changed.has(path)) {
        pushClusterState(
          host,
          uuid,
          clusters.onOff,
          {
            onOff: controller.getModeSwitch(mode),
          },
          `${mode} switch state`,
        )
      }
    },
  }

  return { accessory, binding }
}
