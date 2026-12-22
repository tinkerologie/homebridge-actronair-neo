import type { MatterAccessory } from 'homebridge'
import type { ActronAirNeoPlatform, Discovered } from '../platform.js'
import type { MatterBinding } from './types.js'
import { AFTER_HOURS_LIMITS } from '../neo/controller.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { matterString, runMatterControl } from './types.js'

const DEFAULT_DURATION_SEC = AFTER_HOURS_LIMITS.defaultMinutes * AFTER_HOURS_LIMITS.secondsPerMinute

export function buildAfterHoursMatterAccessory(
  platform: ActronAirNeoPlatform,
  device: Discovered,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = platform.api.matter!
  const controller = platform.controller
  const uuid = matter.uuid.generate(`matter:${device.id}`)

  const initialActive = controller.isAfterHoursEnabled()
  const initialDuration = controller.getAfterHoursDurationSeconds()

  const accessory: MatterAccessory = {
    UUID: uuid,
    displayName: matterString(device.displayName),
    deviceType: matter.deviceTypes.WaterValve,
    manufacturer: 'Actron',
    model: matterString(`${platform.capabilities?.model ?? 'ActronAir Neo'} After Hours`),
    serialNumber: `${platform.serial}-after-hours`,
    context: { device },
    clusters: {
      valveConfigurationAndControl: {
        currentState: initialActive ? 1 : 0,
        targetState: initialActive ? 1 : 0,
        openDuration: initialDuration,
        defaultOpenDuration: DEFAULT_DURATION_SEC,
      },
    },
    handlers: {
      valveConfigurationAndControl: {
        open: async (args?: { openDuration?: number | null }) => {
          await runMatterControl(platform, () => controller.openAfterHours(args?.openDuration))
          platform.log.debug(`Matter set After Hours -> On`)
        },
        close: async () => {
          await runMatterControl(platform, () => controller.setAfterHoursEnabled(false))
          platform.log.debug(`Matter set After Hours -> Off`)
        },
      },
    },
  }

  const binding: MatterBinding = {
    uuid,
    accessory,
    update: (changed: Set<string>) => {
      const all = changed.has('*')
      if (all || changed.has(NEO_PATHS.user.afterHoursEnabled) || changed.has(NEO_PATHS.user.afterHoursDuration)) {
        const active = controller.isAfterHoursEnabled()
        const duration = controller.getAfterHoursDurationSeconds()
        platform.api.matter?.updateAccessoryState(uuid, 'valveConfigurationAndControl', {
          currentState: active ? 1 : 0,
          targetState: active ? 1 : 0,
          openDuration: duration,
        }).catch((err) => {
          platform.log.debug(`Failed to update Matter after-hours state: ${(err as Error).message}`)
        })
      }
    },
  }

  return { accessory, binding }
}
