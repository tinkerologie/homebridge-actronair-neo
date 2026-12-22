import type { MatterAccessory } from 'homebridge'
import type { Discovered } from '../discovered.js'
import type { MatterBinding, MatterBridgeHost } from './types.js'
import { getUsableOutdoorTemp } from '../neo/capabilities.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { matterClusterNames, matterString, pushClusterState } from './types.js'

export function buildOutdoorTempMatterAccessory(
  host: MatterBridgeHost,
  device: Discovered,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = host.api.matter!
  const clusters = matterClusterNames(matter)
  const uuid = matter.uuid.generate(`matter:${device.id}`)

  const initialTemp = getUsableOutdoorTemp(host.state)

  const accessory: MatterAccessory = {
    UUID: uuid,
    displayName: matterString(device.displayName),
    deviceType: matter.deviceTypes.TemperatureSensor,
    manufacturer: 'Actron',
    model: matterString(host.capabilities?.model ?? 'ActronAir Neo Outdoor Temperature'),
    serialNumber: matterString(`${host.serial}-outdoor`),
    context: { device },
    clusters: {
      [clusters.temperatureMeasurement]: {
        measuredValue: initialTemp !== undefined
          ? Math.round(initialTemp * 100)
          : null,
      },
    },
  }

  const binding: MatterBinding = {
    uuid,
    accessory,
    update: (changed: Set<string>) => {
      const all = changed.has('*')
      if (all || changed.has(NEO_PATHS.master.liveOutdoorTemp) || changed.has(NEO_PATHS.live.outdoorAmbientSensErr)) {
        const temp = getUsableOutdoorTemp(host.state)
        pushClusterState(
          host,
          uuid,
          clusters.temperatureMeasurement,
          {
            measuredValue: temp !== undefined
              ? Math.round(temp * 100)
              : null,
          },
          'outdoor temperature state',
        )
      }
    },
  }

  return { accessory, binding }
}
