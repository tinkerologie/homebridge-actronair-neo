import type { MatterAccessory } from 'homebridge'
import type { ActronAirNeoPlatform, Discovered } from '../platform.js'
import type { CachedThermostatAttributes } from './thermostat.js'
import type { MatterBinding } from './types.js'
import { NEO_PATHS, zonePath } from '../neo/schemas.js'
import { ClimateMode } from '../neo/types.js'
import { changedLimits, clampSetpoint, thermostatLimits } from './thermostat.js'
import { matterString, runMatterControl } from './types.js'

type MatterAccessoryPart = NonNullable<MatterAccessory['parts']>[number]

enum MatterSystemMode {
  Off = 0,
  Auto = 1,
  Cool = 3,
  Heat = 4,
}

export function buildZoneMatterAccessory(
  platform: ActronAirNeoPlatform,
  device: Discovered,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = platform.api.matter!
  const controller = platform.controller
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

  function getZoneSystemMode(intent?: boolean): MatterSystemMode {
    if (!controller.isZoneActive(zi, intent))
      return MatterSystemMode.Off

    switch (controller.getMasterClimateMode()) {
      case ClimateMode.HEAT:
        return MatterSystemMode.Heat
      case ClimateMode.COOL:
        return MatterSystemMode.Cool
      case ClimateMode.AUTO:
      default:
        return MatterSystemMode.Auto
    }
  }

  function getBatteryState(): { batPercentRemaining: number, batChargeLevel: number } | undefined {
    const sensorInfo = controller.getZoneSensor(zi)
    if (sensorInfo.kind === 'wireless' && sensorInfo.batteryPct !== undefined) {
      const pct = Math.min(100, Math.max(0, sensorInfo.batteryPct))
      return {
        batPercentRemaining: Math.round(pct * 2), // 0-200 in Matter
        batChargeLevel: pct < 15
          ? 2
          : pct < 30
            ? 1
            : 0, // 0=Ok, 1=Warning, 2=Critical
      }
    }
    return undefined
  }

  const liveTemp = controller.getZoneTemperature(zi)
  const initialTemp = liveTemp !== undefined
    ? Math.round(liveTemp * 100)
    : null
  const initialHeat = clampSetpoint(controller.getZoneHeatSetpoint(zi) ?? 20, limits.heat)
  const initialCool = clampSetpoint(controller.getZoneCoolSetpoint(zi) ?? 24, limits.cool)
  // Clusters and parts are fixed at registration: update() may only target those added here.
  const batteryState = getBatteryState()
  // A restored endpoint is reused as cached whenever device type, parts and features match
  // (Homebridge's AccessoryManager), so a powerSource cluster the cache lacks would never be
  // created and every battery update would fail. Follow the cache: a sensor that joins later
  // gets no battery reading rather than an error on every update. Re-registering to add the
  // cluster would cost the user the accessory's room and automations in their Matter apps.
  const cached = platform.matterAccessories?.get(uuid)
  const hasPowerSource = batteryState !== undefined
    && (cached === undefined || cached.clusters?.powerSource !== undefined)
  let hasTemperaturePart = false
  let hasHumidityPart = false

  let accessory: MatterAccessory

  if (platform.cfg.zonesAsHeaterCoolers) {
    const clusters: Record<string, Record<string, unknown>> = {
      thermostat: {
        systemMode: getZoneSystemMode(),
        occupiedHeatingSetpoint: initialHeat,
        occupiedCoolingSetpoint: initialCool,
        localTemperature: initialTemp,
        ...limits.attributes,
        minSetpointDeadBand: 0,
        controlSequenceOfOperation: 4,
      },
    }

    if (hasPowerSource && batteryState) {
      clusters.powerSource = batteryState
    }

    accessory = {
      UUID: uuid,
      displayName: matterString(device.displayName),
      deviceType: matter.deviceTypes.Thermostat,
      manufacturer: 'Actron',
      model: matterString(`${platform.capabilities?.model ?? 'ActronAir Neo'} Zone`),
      serialNumber: `${platform.serial}-zone-${zi}`,
      context: { device },
      clusters,
      handlers: {
        thermostat: {
          systemModeChange: async ({ systemMode }: { systemMode: number }) => {
            const enable = systemMode !== MatterSystemMode.Off
            await runMatterControl(platform, () => controller.setZoneEnabled(zi, enable))
            platform.log.debug(`Matter set Zone ${zi} (${device.displayName}) mode -> ${systemMode} (enable: ${enable})`)
            platform.api.matter?.updateAccessoryState(uuid, 'thermostat', {
              systemMode: getZoneSystemMode(enable),
            }).catch((err) => {
              platform.log.debug(`Failed to reconcile Matter zone ${zi} systemMode: ${(err as Error).message}`)
            })
          },
          occupiedHeatingSetpointChange: async ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) => {
            const target = await runMatterControl(
              platform,
              () => controller.setZoneHeatSetpoint(zi, occupiedHeatingSetpoint / 100),
            )
            platform.log.debug(`Matter set Zone ${zi} Heating Setpoint -> ${target}`)
          },
          occupiedCoolingSetpointChange: async ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) => {
            const target = await runMatterControl(
              platform,
              () => controller.setZoneCoolSetpoint(zi, occupiedCoolingSetpoint / 100),
            )
            platform.log.debug(`Matter set Zone ${zi} Cooling Setpoint -> ${target}`)
          },
        },
      },
    }
  }
  else {
    // Switch mode reflects damper enablement directly even when Master is off (matching HAP).
    const clusters: Record<string, Record<string, unknown>> = {
      onOff: {
        onOff: controller.isZoneEnabled(zi),
      },
    }

    if (hasPowerSource && batteryState) {
      clusters.powerSource = batteryState
    }

    const parts: MatterAccessoryPart[] = []

    if (liveTemp !== undefined) {
      hasTemperaturePart = true
      parts.push({
        id: 'temperature',
        displayName: matterString(`${device.displayName} Temperature`),
        deviceType: matter.deviceTypes.TemperatureSensor,
        clusters: {
          temperatureMeasurement: {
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
          relativeHumidityMeasurement: {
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
      model: matterString(`${platform.capabilities?.model ?? 'ActronAir Neo'} Zone`),
      serialNumber: `${platform.serial}-zone-${zi}`,
      context: { device },
      clusters,
      handlers: {
        onOff: {
          on: async () => {
            await runMatterControl(platform, () => controller.setZoneEnabled(zi, true))
            platform.log.debug(`Matter set Zone ${zi} (${device.displayName}) -> On`)
          },
          off: async () => {
            await runMatterControl(platform, () => controller.setZoneEnabled(zi, false))
            platform.log.debug(`Matter set Zone ${zi} (${device.displayName}) -> Off`)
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
      const enabledChanged = all || [...changed].some(p => p.startsWith(NEO_PATHS.user.enabledZones))
      const masterChanged = changed.has(NEO_PATHS.user.isOn) || changed.has(NEO_PATHS.user.mode)
      const sensorChanged = [...changed].some(p => p.startsWith(NEO_PATHS.system.peripherals) || p.startsWith(NEO_PATHS.system.sensors))
      const zoneChanged = [...changed].some(p => p.startsWith(prefix))

      if (!all && !enabledChanged && !masterChanged && !sensorChanged && !zoneChanged)
        return

      if (platform.cfg.zonesAsHeaterCoolers) {
        const update: Record<string, unknown> = {}
        if (all || enabledChanged || masterChanged) {
          update.systemMode = getZoneSystemMode()
        }
        if (all || changed.has(paths.heatSetpoint)) {
          const heat = controller.getZoneHeatSetpoint(zi)
          if (heat !== undefined)
            update.occupiedHeatingSetpoint = clampSetpoint(heat, limits.heat)
        }
        if (all || changed.has(paths.coolSetpoint)) {
          const cool = controller.getZoneCoolSetpoint(zi)
          if (cool !== undefined)
            update.occupiedCoolingSetpoint = clampSetpoint(cool, limits.cool)
        }
        if (all || changed.has(paths.liveTemp)) {
          const currentTemp = controller.getZoneTemperature(zi)
          update.localTemperature = currentTemp !== undefined
            ? Math.round(currentTemp * 100)
            : null
        }

        // Limits ride in the same write as the setpoints: one transaction, nothing to race.
        if (restoredFrom)
          Object.assign(update, changedLimits(restoredFrom, limits.attributes))
        if (Object.keys(update).length > 0) {
          platform.api.matter?.updateAccessoryState(uuid, 'thermostat', update).catch((err) => {
            platform.log.debug(`Failed to update Matter zone ${zi} thermostat state: ${(err as Error).message}`)
          })
        }
      }
      else {
        // Switch mode
        if (all || enabledChanged) {
          platform.api.matter?.updateAccessoryState(uuid, 'onOff', {
            onOff: controller.isZoneEnabled(zi),
          }).catch((err) => {
            platform.log.debug(`Failed to update Matter zone ${zi} switch state: ${(err as Error).message}`)
          })
        }
        if (hasTemperaturePart && (all || changed.has(paths.liveTemp))) {
          const currentTemp = controller.getZoneTemperature(zi)
          platform.api.matter?.updateAccessoryState(
            uuid,
            'temperatureMeasurement',
            {
              measuredValue: currentTemp !== undefined
                ? Math.round(currentTemp * 100)
                : null,
            },
            'temperature',
          ).catch((err) => {
            platform.log.debug(`Failed to update Matter zone ${zi} temperature: ${(err as Error).message}`)
          })
        }
        if (hasHumidityPart && (all || changed.has(paths.liveHumidity))) {
          const currentHum = controller.getZoneHumidity(zi)
          platform.api.matter?.updateAccessoryState(
            uuid,
            'relativeHumidityMeasurement',
            {
              measuredValue: currentHum !== undefined
                ? Math.round(currentHum * 100)
                : null,
            },
            'humidity',
          ).catch((err) => {
            platform.log.debug(`Failed to update Matter zone ${zi} humidity: ${(err as Error).message}`)
          })
        }
      }

      if (hasPowerSource && (all || sensorChanged)) {
        const bat = getBatteryState()
        if (bat) {
          platform.api.matter?.updateAccessoryState(uuid, 'powerSource', bat).catch((err) => {
            platform.log.debug(`Failed to update Matter zone ${zi} powerSource state: ${(err as Error).message}`)
          })
        }
      }
    },
  }

  return { accessory, binding }
}
