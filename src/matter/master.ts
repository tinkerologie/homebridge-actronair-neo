import type { MatterAccessory } from 'homebridge'
import type { ActronAirNeoPlatform, Discovered } from '../platform.js'
import type { CachedThermostatAttributes } from './thermostat.js'
import type { MatterBinding } from './types.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { ClimateMode, FanMode } from '../neo/types.js'
import { changedLimits, clampSetpoint, thermostatLimits } from './thermostat.js'
import { matterString, runMatterControl } from './types.js'

type MatterAccessoryPart = NonNullable<MatterAccessory['parts']>[number]

/**
 * Matter Thermostat SystemMode enum values:
 * 0 = Off, 1 = Auto, 3 = Cool, 4 = Heat, 7 = FanOnly
 */
enum MatterSystemMode {
  Off = 0,
  Auto = 1,
  Cool = 3,
  Heat = 4,
  FanOnly = 7,
}

/**
 * Matter FanControl FanMode enum values:
 * 0 = Off, 1 = Low, 2 = Medium, 3 = High, 5 = Auto
 */
enum MatterFanMode {
  Off = 0,
  Low = 1,
  Medium = 2,
  High = 3,
  Auto = 5,
}

function resolveFanModeSequence(speeds: FanMode[]): number {
  const hasAuto = speeds.includes(FanMode.AUTO)
  const hasMed = speeds.includes(FanMode.MEDIUM)
  if (hasAuto) {
    return hasMed ? 2 /* OffLowMedHighAuto */ : 3 /* OffLowHighAuto */
  }
  return hasMed ? 0 /* OffLowMedHigh */ : 1 /* OffLowHigh */
}

export function buildMasterMatterAccessory(
  platform: ActronAirNeoPlatform,
  device: Discovered,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = platform.api.matter!
  const controller = platform.controller
  const uuid = matter.uuid.generate(`matter:${device.id}`)

  const limits = thermostatLimits(
    controller.getMasterSetpointBounds('heat'),
    controller.getMasterSetpointBounds('cool'),
  )
  // FanControl's Auto mode is feature-gated: Homebridge only adds the feature for a
  // fanModeSequence offering Auto, and matter.js rejects fanMode Auto without it - at
  // registration that fails the whole endpoint.
  const fanSpeeds = platform.capabilities?.fanSpeeds ?? []
  const autoFan = fanSpeeds.includes(FanMode.AUTO)

  function getSystemMode(): MatterSystemMode {
    if (!controller.isMasterOn())
      return MatterSystemMode.Off

    switch (controller.getMasterClimateMode()) {
      case ClimateMode.HEAT:
        return MatterSystemMode.Heat
      case ClimateMode.COOL:
        return MatterSystemMode.Cool
      case ClimateMode.AUTO:
        return MatterSystemMode.Auto
      case ClimateMode.FAN:
        return MatterSystemMode.FanOnly
      default:
        return MatterSystemMode.Off
    }
  }

  function getFanState(): { fanMode: MatterFanMode, percentSetting: number, percentCurrent: number } {
    if (!controller.isMasterOn()) {
      return { fanMode: MatterFanMode.Off, percentSetting: 0, percentCurrent: 0 }
    }

    switch (controller.getBaseFanSpeed()) {
      case FanMode.LOW:
        return { fanMode: MatterFanMode.Low, percentSetting: 33, percentCurrent: 33 }
      case FanMode.MEDIUM:
        return { fanMode: MatterFanMode.Medium, percentSetting: 66, percentCurrent: 66 }
      case FanMode.HIGH:
        return { fanMode: MatterFanMode.High, percentSetting: 100, percentCurrent: 100 }
      case FanMode.AUTO:
      default:
        return autoFan
          ? { fanMode: MatterFanMode.Auto, percentSetting: 100, percentCurrent: 100 }
          : { fanMode: MatterFanMode.High, percentSetting: 100, percentCurrent: 100 }
    }
  }

  const liveTemp = controller.getMasterTemperature()
  const initialTemp = liveTemp !== undefined
    ? Math.round(liveTemp * 100)
    : null
  const initialHeatSetpoint = clampSetpoint(controller.getMasterHeatSetpoint() ?? 20, limits.heat)
  const initialCoolSetpoint = clampSetpoint(controller.getMasterCoolSetpoint() ?? 24, limits.cool)

  const parts: MatterAccessoryPart[] = []

  // Fan child part
  const initialFanState = getFanState()
  parts.push({
    id: 'fan',
    displayName: matterString(`${device.displayName} Fan`),
    deviceType: matter.deviceTypes.Fan,
    clusters: {
      fanControl: {
        fanMode: initialFanState.fanMode,
        fanModeSequence: resolveFanModeSequence(fanSpeeds),
        percentSetting: initialFanState.percentSetting,
        percentCurrent: initialFanState.percentCurrent,
        speedMax: 3,
      },
    },
    handlers: {
      fanControl: {
        fanModeChange: async ({ fanMode }: { fanMode: number }) => {
          await runMatterControl(platform, async () => {
            switch (fanMode) {
              case MatterFanMode.Off:
                await controller.turnFanOff()
                break
              case MatterFanMode.Low:
                await controller.setMasterFanSpeed(FanMode.LOW)
                break
              case MatterFanMode.Medium:
                await controller.setMasterFanSpeed(FanMode.MEDIUM)
                break
              case MatterFanMode.High:
                await controller.setMasterFanSpeed(FanMode.HIGH)
                break
              case MatterFanMode.Auto:
              default:
                await controller.setMasterFanSpeed(FanMode.AUTO)
                break
            }
          })
          platform.log.debug(`Matter set Master Fan Mode -> ${fanMode}`)
        },
        percentSettingChange: async ({ percentSetting }: { percentSetting: number | null }) => {
          await runMatterControl(platform, async () => {
            if (percentSetting === 0) {
              await controller.turnFanOff()
            }
            else if (percentSetting === null || percentSetting === undefined) {
              await controller.setMasterFanSpeed(FanMode.AUTO)
            }
            else if (percentSetting <= 33) {
              await controller.setMasterFanSpeed(FanMode.LOW)
            }
            else if (percentSetting <= 66) {
              await controller.setMasterFanSpeed(FanMode.MEDIUM)
            }
            else {
              await controller.setMasterFanSpeed(FanMode.HIGH)
            }
          })
          platform.log.debug(`Matter set Master Fan Percent -> ${percentSetting}`)
        },
      },
    },
  })

  // Humidity child part
  // Parts are fixed at registration: one added here is the only one update() may target.
  const liveHumidity = controller.getMasterHumidity()
  const hasHumidityPart = liveHumidity !== undefined
  if (liveHumidity !== undefined) {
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

  const accessory: MatterAccessory = {
    UUID: uuid,
    displayName: matterString(device.displayName),
    deviceType: matter.deviceTypes.Thermostat,
    manufacturer: 'Actron',
    model: matterString(platform.capabilities?.model ?? 'ActronAir Neo Master Controller'),
    serialNumber: platform.serial,
    context: { device },
    clusters: {
      thermostat: {
        systemMode: getSystemMode(),
        occupiedHeatingSetpoint: initialHeatSetpoint,
        occupiedCoolingSetpoint: initialCoolSetpoint,
        localTemperature: initialTemp,
        ...limits.attributes,
        minSetpointDeadBand: 0,
        controlSequenceOfOperation: 4,
      },
    },
    handlers: {
      thermostat: {
        systemModeChange: async ({ systemMode }: { systemMode: number }) => {
          await runMatterControl(platform, async () => {
            switch (systemMode) {
              case MatterSystemMode.Off:
                await controller.setMasterPower(false)
                break
              case MatterSystemMode.Auto:
                await controller.setMasterClimateMode(ClimateMode.AUTO, { ensureOn: true })
                break
              case MatterSystemMode.Cool:
                await controller.setMasterClimateMode(ClimateMode.COOL, { ensureOn: true })
                break
              case MatterSystemMode.Heat:
                await controller.setMasterClimateMode(ClimateMode.HEAT, { ensureOn: true })
                break
              case MatterSystemMode.FanOnly:
                await controller.setFanOnly(true)
                break
              default:
                platform.log.debug(`Matter unsupported systemMode: ${systemMode}`)
            }
          })
          platform.log.debug(`Matter set Master SystemMode -> ${systemMode}`)
        },
        occupiedHeatingSetpointChange: async ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) => {
          const heatTemp = clampSetpoint(occupiedHeatingSetpoint / 100, limits.heat) / 100
          await runMatterControl(platform, () => controller.setMasterHeatSetpoint(heatTemp))
          platform.log.debug(`Matter set Master Heating Setpoint -> ${heatTemp}`)
        },
        occupiedCoolingSetpointChange: async ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) => {
          const coolTemp = clampSetpoint(occupiedCoolingSetpoint / 100, limits.cool) / 100
          await runMatterControl(platform, () => controller.setMasterCoolSetpoint(coolTemp))
          platform.log.debug(`Matter set Master Cooling Setpoint -> ${coolTemp}`)
        },
      },
    },
    parts,
  }

  const binding: MatterBinding = {
    uuid,
    accessory,
    update: (changed: Set<string>, restoredFrom?: CachedThermostatAttributes) => {
      const all = changed.has('*')
      const thermostatUpdate: Record<string, unknown> = {}

      if (all || changed.has(NEO_PATHS.user.isOn) || changed.has(NEO_PATHS.user.mode)) {
        thermostatUpdate.systemMode = getSystemMode()
      }
      if (all || changed.has(NEO_PATHS.user.heatSetpoint)) {
        const heat = controller.getMasterHeatSetpoint()
        if (heat !== undefined)
          thermostatUpdate.occupiedHeatingSetpoint = clampSetpoint(heat, limits.heat)
      }
      if (all || changed.has(NEO_PATHS.user.coolSetpoint)) {
        const cool = controller.getMasterCoolSetpoint()
        if (cool !== undefined)
          thermostatUpdate.occupiedCoolingSetpoint = clampSetpoint(cool, limits.cool)
      }
      if (all || changed.has(NEO_PATHS.master.liveTemp)) {
        const temp = controller.getMasterTemperature()
        thermostatUpdate.localTemperature = temp !== undefined
          ? Math.round(temp * 100)
          : null
      }

      // Limits ride in the same write as the setpoints: one transaction, nothing to race.
      if (restoredFrom)
        Object.assign(thermostatUpdate, changedLimits(restoredFrom, limits.attributes))
      if (Object.keys(thermostatUpdate).length > 0) {
        platform.api.matter?.updateAccessoryState(uuid, 'thermostat', thermostatUpdate).catch((err) => {
          platform.log.debug(`Failed to update Matter master thermostat state: ${(err as Error).message}`)
        })
      }

      if (all || changed.has(NEO_PATHS.user.fanMode) || changed.has(NEO_PATHS.user.isOn)) {
        const fanUpdate = getFanState()
        platform.api.matter?.updateAccessoryState(uuid, 'fanControl', fanUpdate, 'fan').catch((err) => {
          platform.log.debug(`Failed to update Matter master fan state: ${(err as Error).message}`)
        })
      }

      if (hasHumidityPart && (all || changed.has(NEO_PATHS.master.liveHumidity))) {
        const hum = controller.getMasterHumidity()
        platform.api.matter?.updateAccessoryState(
          uuid,
          'relativeHumidityMeasurement',
          {
            measuredValue: hum !== undefined
              ? Math.round(hum * 100)
              : null,
          },
          'humidity',
        ).catch((err) => {
          platform.log.debug(`Failed to update Matter master humidity state: ${(err as Error).message}`)
        })
      }
    },
  }

  return { accessory, binding }
}
