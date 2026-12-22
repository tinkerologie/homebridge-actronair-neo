import type { MatterAccessory } from 'homebridge'
import type { Discovered } from '../discovered.js'
import type { CachedThermostatAttributes, ThermostatStatePatch } from './thermostat.js'
import type { MatterBinding, MatterBridgeHost } from './types.js'
import { NEO_PATHS, zonePath } from '../neo/schemas.js'
import { ClimateMode } from '../neo/types.js'
import { buildThermostatClusterState, pushThermostatState, thermostatLimits } from './thermostat.js'
import { matterClusterNames, matterEnums, matterString, pushClusterState, runMatterControl } from './types.js'

type MatterAccessoryPart = NonNullable<MatterAccessory['parts']>[number]

export function buildZoneMatterAccessory(
  host: MatterBridgeHost,
  device: Discovered,
  cached?: MatterAccessory,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = host.api.matter!
  const clusters = matterClusterNames(matter)
  const enums = matterEnums(matter)
  const controller = host.controller
  const zi = device.zoneIndex!
  const uuid = matter.uuid.generate(`matter:${device.id}`)

  const limits = thermostatLimits(
    controller.getZoneSetpointBounds(zi, 'heat'),
    controller.getZoneSetpointBounds(zi, 'cool'),
  )

  const paths = {
    coolSetpoint: zonePath(zi, 'TemperatureSetpoint_Cool_oC'),
    heatSetpoint: zonePath(zi, 'TemperatureSetpoint_Heat_oC'),
    liveTemp: zonePath(zi, 'LiveTemp_oC'),
    liveHumidity: zonePath(zi, 'LiveHumidity_pc'),
  }

  function getZoneSystemMode(intent?: boolean): number {
    if (!controller.isZoneActive(zi, intent))
      return enums.systemMode.Off

    switch (controller.getMasterClimateMode()) {
      case ClimateMode.HEAT:
        return enums.systemMode.Heat
      case ClimateMode.COOL:
        return enums.systemMode.Cool
      case ClimateMode.AUTO:
      default:
        return enums.systemMode.Auto
    }
  }

  function getBatteryState(): { batPercentRemaining: number, batChargeLevel: number } | undefined {
    const sensorInfo = controller.getZoneSensor(zi)
    if (sensorInfo.kind === 'wireless' && sensorInfo.batteryPct !== undefined) {
      const pct = Math.min(100, Math.max(0, sensorInfo.batteryPct))
      return {
        batPercentRemaining: Math.round(pct * 2), // 0-200 in Matter
        batChargeLevel: pct < 15
          ? enums.batChargeLevel.Critical
          : pct < 30
            ? enums.batChargeLevel.Warning
            : enums.batChargeLevel.Ok,
      }
    }
    return undefined
  }

  const liveTemp = controller.getZoneTemperature(zi)
  // Clusters and parts are fixed at registration: update() may only target those added here.
  const batteryState = getBatteryState()
  // A restored endpoint is reused as cached whenever device type, parts and features match
  // (Homebridge's AccessoryManager), so a powerSource cluster the cache lacks would never be
  // created and every battery update would fail. Follow the cache: a sensor that joins later
  // gets no battery reading rather than an error on every update. Re-registering to add the
  // cluster would cost the user the accessory's room and automations in their Matter apps.
  const hasPowerSource = batteryState !== undefined
    && (cached === undefined || cached.clusters?.[clusters.powerSource] !== undefined)
  let hasTemperaturePart = false
  let hasHumidityPart = false

  let accessory: MatterAccessory

  if (host.cfg.zonesAsHeaterCoolers) {
    const clusterMap: Record<string, Record<string, unknown>> = {
      [clusters.thermostat]: buildThermostatClusterState({
        matter,
        systemMode: getZoneSystemMode(),
        heatSetpointC: controller.getZoneHeatSetpoint(zi) ?? 20,
        coolSetpointC: controller.getZoneCoolSetpoint(zi) ?? 24,
        localTemperatureC: liveTemp,
        limits,
      }),
    }

    if (hasPowerSource && batteryState) {
      clusterMap[clusters.powerSource] = batteryState
    }

    accessory = {
      UUID: uuid,
      displayName: matterString(device.displayName),
      deviceType: matter.deviceTypes.Thermostat,
      manufacturer: 'Actron',
      model: matterString(`${host.capabilities?.model ?? 'ActronAir Neo'} Zone`),
      serialNumber: matterString(`${host.serial}-zone-${zi}`),
      context: { device },
      clusters: clusterMap,
      handlers: {
        [clusters.thermostat]: {
          systemModeChange: async ({ systemMode }: { systemMode: number }) => {
            const enable = systemMode !== enums.systemMode.Off
            await runMatterControl(host, () => controller.setZoneEnabled(zi, enable))
            host.log.debug(`Matter set Zone ${zi} (${device.displayName}) mode -> ${systemMode} (enable: ${enable})`)
            pushClusterState(
              host,
              uuid,
              clusters.thermostat,
              {
                systemMode: getZoneSystemMode(enable),
              },
              `zone ${zi} systemMode`,
            )
          },
          occupiedHeatingSetpointChange: async ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) => {
            const target = await runMatterControl(
              host,
              () => controller.setZoneHeatSetpoint(zi, occupiedHeatingSetpoint / 100),
            )
            host.log.debug(`Matter set Zone ${zi} Heating Setpoint -> ${target}`)
          },
          occupiedCoolingSetpointChange: async ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) => {
            const target = await runMatterControl(
              host,
              () => controller.setZoneCoolSetpoint(zi, occupiedCoolingSetpoint / 100),
            )
            host.log.debug(`Matter set Zone ${zi} Cooling Setpoint -> ${target}`)
          },
        },
      },
    }
  }
  else {
    // Switch mode reflects damper enablement directly even when Master is off (matching HAP).
    const clusterMap: Record<string, Record<string, unknown>> = {
      [clusters.onOff]: {
        onOff: controller.isZoneEnabled(zi),
      },
    }

    if (hasPowerSource && batteryState) {
      clusterMap[clusters.powerSource] = batteryState
    }

    const parts: MatterAccessoryPart[] = []

    if (liveTemp !== undefined) {
      hasTemperaturePart = true
      parts.push({
        id: 'temperature',
        displayName: matterString(`${device.displayName} Temperature`),
        deviceType: matter.deviceTypes.TemperatureSensor,
        clusters: {
          [clusters.temperatureMeasurement]: {
            measuredValue: Math.round(liveTemp * 100),
          },
        },
      })
    }

    const liveHumidity = controller.getZoneHumidity(zi)
    if (liveHumidity !== undefined) {
      hasHumidityPart = true
      parts.push({
        id: 'humidity',
        displayName: matterString(`${device.displayName} Humidity`),
        deviceType: matter.deviceTypes.HumiditySensor,
        clusters: {
          [clusters.relativeHumidityMeasurement]: {
            measuredValue: Math.round(liveHumidity * 100),
          },
        },
      })
    }

    accessory = {
      UUID: uuid,
      displayName: matterString(device.displayName),
      deviceType: matter.deviceTypes.OnOffSwitch,
      manufacturer: 'Actron',
      model: matterString(`${host.capabilities?.model ?? 'ActronAir Neo'} Zone`),
      serialNumber: matterString(`${host.serial}-zone-${zi}`),
      context: { device },
      clusters: clusterMap,
      handlers: {
        [clusters.onOff]: {
          on: async () => {
            await runMatterControl(host, () => controller.setZoneEnabled(zi, true))
            host.log.debug(`Matter set Zone ${zi} (${device.displayName}) -> On`)
          },
          off: async () => {
            await runMatterControl(host, () => controller.setZoneEnabled(zi, false))
            host.log.debug(`Matter set Zone ${zi} (${device.displayName}) -> Off`)
          },
        },
      },
      parts,
    }
  }

  const binding: MatterBinding = {
    uuid,
    accessory,
    update: (changed: Set<string>, restoredFrom?: CachedThermostatAttributes) => {
      const all = changed.has('*')
      const prefix = `${NEO_PATHS.zones}[${zi}].`
      const enabledChanged = all
        || changed.has(NEO_PATHS.user.enabledZones)
        || changed.has(`${NEO_PATHS.user.enabledZones}[${zi}]`)
      const masterChanged = changed.has(NEO_PATHS.user.isOn) || changed.has(NEO_PATHS.user.mode)
      let sensorChanged = false
      let zoneChanged = false
      if (!all) {
        for (const p of changed) {
          if (p.startsWith(NEO_PATHS.system.peripherals) || p.startsWith(NEO_PATHS.system.sensors))
            sensorChanged = true
          else if (p.startsWith(prefix))
            zoneChanged = true
        }
      }

      if (!all && !enabledChanged && !masterChanged && !sensorChanged && !zoneChanged)
        return

      if (host.cfg.zonesAsHeaterCoolers) {
        const patch: ThermostatStatePatch = {}
        if (all || enabledChanged || masterChanged) {
          patch.systemMode = getZoneSystemMode()
        }
        if (all || changed.has(paths.heatSetpoint)) {
          patch.heatSetpointC = controller.getZoneHeatSetpoint(zi)
        }
        if (all || changed.has(paths.coolSetpoint)) {
          patch.coolSetpointC = controller.getZoneCoolSetpoint(zi)
        }
        if (all || changed.has(paths.liveTemp)) {
          patch.localTemperatureC = controller.getZoneTemperature(zi) ?? null
        }

        pushThermostatState({
          host,
          uuid,
          limits,
          patch,
          restoredFrom,
          label: `zone ${zi} thermostat state`,
        })
      }
      else {
        // Switch mode
        if (all || enabledChanged) {
          pushClusterState(
            host,
            uuid,
            clusters.onOff,
            {
              onOff: controller.isZoneEnabled(zi),
            },
            `zone ${zi} switch state`,
          )
        }
        if (hasTemperaturePart && (all || changed.has(paths.liveTemp))) {
          const currentTemp = controller.getZoneTemperature(zi)
          pushClusterState(
            host,
            uuid,
            clusters.temperatureMeasurement,
            {
              measuredValue: currentTemp !== undefined
                ? Math.round(currentTemp * 100)
                : null,
            },
            `zone ${zi} temperature`,
            'temperature',
          )
        }
        if (hasHumidityPart && (all || changed.has(paths.liveHumidity))) {
          const currentHum = controller.getZoneHumidity(zi)
          pushClusterState(
            host,
            uuid,
            clusters.relativeHumidityMeasurement,
            {
              measuredValue: currentHum !== undefined
                ? Math.round(currentHum * 100)
                : null,
            },
            `zone ${zi} humidity`,
            'humidity',
          )
        }
      }

      if (hasPowerSource && (all || sensorChanged)) {
        const bat = getBatteryState()
        if (bat) {
          pushClusterState(host, uuid, clusters.powerSource, bat, `zone ${zi} powerSource state`)
        }
      }
    },
  }

  return { accessory, binding }
}
