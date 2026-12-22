import type { MatterAccessory } from 'homebridge'
import type { Discovered } from '../discovered.js'
import type { MatterBinding, MatterBridgeHost } from './types.js'
import { AFTER_HOURS_LIMITS } from '../neo/controller.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { matterClusterNames, matterEnums, matterString, pushClusterState, runMatterControl } from './types.js'

const DEFAULT_DURATION_SEC = AFTER_HOURS_LIMITS.defaultMinutes * AFTER_HOURS_LIMITS.secondsPerMinute

export function buildAfterHoursMatterAccessory(
  host: MatterBridgeHost,
  device: Discovered,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = host.api.matter!
  const clusters = matterClusterNames(matter)
  const enums = matterEnums(matter)
  const controller = host.controller
  const uuid = matter.uuid.generate(`matter:${device.id}`)

  const initialActive = controller.isAfterHoursEnabled()
  const initialDuration = controller.getAfterHoursDurationSeconds()
  const toValveState = (active: boolean): number => active ? enums.valveState.Open : enums.valveState.Closed

  const accessory: MatterAccessory = {
    UUID: uuid,
    displayName: matterString(device.displayName),
    deviceType: matter.deviceTypes.WaterValve,
    manufacturer: 'Actron',
    model: matterString(`${host.capabilities?.model ?? 'ActronAir Neo'} After Hours`),
    serialNumber: matterString(`${host.serial}-after-hours`),
    context: { device },
    clusters: {
      [clusters.valveConfigurationAndControl]: {
        currentState: toValveState(initialActive),
        targetState: toValveState(initialActive),
        openDuration: initialDuration,
        defaultOpenDuration: DEFAULT_DURATION_SEC,
      },
    },
    handlers: {
      [clusters.valveConfigurationAndControl]: {
        open: async (args?: { openDuration?: number | null }) => {
          await runMatterControl(host, () => controller.openAfterHours(args?.openDuration))
          host.log.debug('Matter set After Hours -> On')
        },
        close: async () => {
          await runMatterControl(host, () => controller.setAfterHoursEnabled(false))
          host.log.debug('Matter set After Hours -> Off')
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
        const state = toValveState(active)
        pushClusterState(
          host,
          uuid,
          clusters.valveConfigurationAndControl,
          {
            currentState: state,
            targetState: state,
            openDuration: duration,
          },
          'after-hours state',
        )
      }
    },
  }

  return { accessory, binding }
}
