import type { MatterAccessory } from 'homebridge'
import type { Discovered } from '../discovered.js'
import type { CachedThermostatAttributes, ThermostatStatePatch } from './thermostat.js'
import type { MatterBinding, MatterBridgeHost } from './types.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { ClimateMode, FanMode } from '../neo/types.js'
import { buildThermostatClusterState, clampSetpoint, pushThermostatState, thermostatLimits } from './thermostat.js'
import { matterClusterNames, matterEnums, matterString, pushClusterState, runMatterControl } from './types.js'

type MatterAccessoryPart = NonNullable<MatterAccessory['parts']>[number]

function resolveFanModeSequence(
  speeds: FanMode[],
  sequence: ReturnType<typeof matterEnums>['fanModeSequence'],
): number {
  const hasAuto = speeds.includes(FanMode.AUTO)
  const hasMed = speeds.includes(FanMode.MEDIUM)
  if (hasAuto) {
    return hasMed ? sequence.OffLowMedHighAuto : sequence.OffLowHighAuto
  }
  return hasMed ? sequence.OffLowMedHigh : sequence.OffLowHigh
}

export function buildMasterMatterAccessory(
  host: MatterBridgeHost,
  device: Discovered,
): { accessory: MatterAccessory, binding: MatterBinding } {
  const matter = host.api.matter!
  const clusters = matterClusterNames(matter)
  const enums = matterEnums(matter)
  const controller = host.controller
  const uuid = matter.uuid.generate(`matter:${device.id}`)

  const limits = thermostatLimits(
    controller.getMasterSetpointBounds('heat'),
    controller.getMasterSetpointBounds('cool'),
  )
  // FanControl's Auto mode is feature-gated: Homebridge only adds the feature for a
  // fanModeSequence offering Auto, and matter.js rejects fanMode Auto without it - at
  // registration that fails the whole endpoint.
  const fanSpeeds = host.capabilities?.fanSpeeds ?? []
  const autoFan = fanSpeeds.includes(FanMode.AUTO)

  function getSystemMode(): number {
    if (!controller.isMasterOn())
      return enums.systemMode.Off

    switch (controller.getMasterClimateMode()) {
      case ClimateMode.HEAT:
        return enums.systemMode.Heat
      case ClimateMode.COOL:
        return enums.systemMode.Cool
      case ClimateMode.AUTO:
        return enums.systemMode.Auto
      case ClimateMode.FAN:
        return enums.systemMode.FanOnly
      default:
        return enums.systemMode.Off
    }
  }

  function getFanState(): { fanMode: number, percentSetting: number, percentCurrent: number } {
    if (!controller.isMasterOn()) {
      return { fanMode: enums.fanMode.Off, percentSetting: 0, percentCurrent: 0 }
    }

    switch (controller.getBaseFanSpeed()) {
      case FanMode.LOW:
        return { fanMode: enums.fanMode.Low, percentSetting: 33, percentCurrent: 33 }
      case FanMode.MEDIUM:
        return { fanMode: enums.fanMode.Medium, percentSetting: 66, percentCurrent: 66 }
      case FanMode.HIGH:
        return { fanMode: enums.fanMode.High, percentSetting: 100, percentCurrent: 100 }
      case FanMode.AUTO:
      default:
        return autoFan
          ? { fanMode: enums.fanMode.Auto, percentSetting: 100, percentCurrent: 100 }
          : { fanMode: enums.fanMode.High, percentSetting: 100, percentCurrent: 100 }
    }
  }

  const parts: MatterAccessoryPart[] = []

  // Fan child part
  const initialFanState = getFanState()
  parts.push({
    id: 'fan',
    displayName: matterString(`${device.displayName} Fan`),
    deviceType: matter.deviceTypes.Fan,
    clusters: {
      [clusters.fanControl]: {
        fanMode: initialFanState.fanMode,
        fanModeSequence: resolveFanModeSequence(fanSpeeds, enums.fanModeSequence),
        percentSetting: initialFanState.percentSetting,
        percentCurrent: initialFanState.percentCurrent,
        speedMax: 3,
      },
    },
    handlers: {
      [clusters.fanControl]: {
        fanModeChange: async ({ fanMode }: { fanMode: number }) => {
          await runMatterControl(host, async () => {
            switch (fanMode) {
              case enums.fanMode.Off:
                await controller.turnFanOff()
                break
              case enums.fanMode.Low:
                await controller.setMasterFanSpeed(FanMode.LOW)
                break
              case enums.fanMode.Medium:
                await controller.setMasterFanSpeed(FanMode.MEDIUM)
                break
              case enums.fanMode.High:
                await controller.setMasterFanSpeed(FanMode.HIGH)
                break
              case enums.fanMode.Auto:
              default:
                await controller.setMasterFanSpeed(FanMode.AUTO)
                break
            }
          })
          host.log.debug(`Matter set Master Fan Mode -> ${fanMode}`)
        },
        percentSettingChange: async ({ percentSetting }: { percentSetting: number | null }) => {
          await runMatterControl(host, async () => {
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
          host.log.debug(`Matter set Master Fan Percent -> ${percentSetting}`)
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
        [clusters.relativeHumidityMeasurement]: {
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
    model: matterString(host.capabilities?.model ?? 'ActronAir Neo Master Controller'),
    serialNumber: matterString(host.serial),
    context: { device },
    clusters: {
      [clusters.thermostat]: buildThermostatClusterState({
        matter,
        systemMode: getSystemMode(),
        heatSetpointC: controller.getMasterHeatSetpoint() ?? 20,
        coolSetpointC: controller.getMasterCoolSetpoint() ?? 24,
        localTemperatureC: controller.getMasterTemperature(),
        limits,
      }),
    },
    handlers: {
      [clusters.thermostat]: {
        systemModeChange: async ({ systemMode }: { systemMode: number }) => {
          await runMatterControl(host, async () => {
            switch (systemMode) {
              case enums.systemMode.Off:
                await controller.setMasterPower(false)
                break
              case enums.systemMode.Auto:
                await controller.setMasterClimateMode(ClimateMode.AUTO, { ensureOn: true })
                break
              case enums.systemMode.Cool:
                await controller.setMasterClimateMode(ClimateMode.COOL, { ensureOn: true })
                break
              case enums.systemMode.Heat:
                await controller.setMasterClimateMode(ClimateMode.HEAT, { ensureOn: true })
                break
              case enums.systemMode.FanOnly:
                await controller.setFanOnly(true)
                break
              default:
                host.log.debug(`Matter unsupported systemMode: ${systemMode}`)
            }
          })
          host.log.debug(`Matter set Master SystemMode -> ${systemMode}`)
        },
        occupiedHeatingSetpointChange: async ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) => {
          const heatTemp = clampSetpoint(occupiedHeatingSetpoint / 100, limits.heat) / 100
          await runMatterControl(host, () => controller.setMasterHeatSetpoint(heatTemp))
          host.log.debug(`Matter set Master Heating Setpoint -> ${heatTemp}`)
        },
        occupiedCoolingSetpointChange: async ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) => {
          const coolTemp = clampSetpoint(occupiedCoolingSetpoint / 100, limits.cool) / 100
          await runMatterControl(host, () => controller.setMasterCoolSetpoint(coolTemp))
          host.log.debug(`Matter set Master Cooling Setpoint -> ${coolTemp}`)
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
      const patch: ThermostatStatePatch = {}

      if (all || changed.has(NEO_PATHS.user.isOn) || changed.has(NEO_PATHS.user.mode)) {
        patch.systemMode = getSystemMode()
      }
      if (all || changed.has(NEO_PATHS.user.heatSetpoint)) {
        patch.heatSetpointC = controller.getMasterHeatSetpoint()
      }
      if (all || changed.has(NEO_PATHS.user.coolSetpoint)) {
        patch.coolSetpointC = controller.getMasterCoolSetpoint()
      }
      if (all || changed.has(NEO_PATHS.master.liveTemp)) {
        patch.localTemperatureC = controller.getMasterTemperature() ?? null
      }

      pushThermostatState({
        host,
        uuid,
        limits,
        patch,
        restoredFrom,
        label: 'master thermostat state',
      })

      if (all || changed.has(NEO_PATHS.user.fanMode) || changed.has(NEO_PATHS.user.isOn)) {
        pushClusterState(host, uuid, clusters.fanControl, getFanState(), 'master fan state', 'fan')
      }

      if (hasHumidityPart && (all || changed.has(NEO_PATHS.master.liveHumidity))) {
        const hum = controller.getMasterHumidity()
        pushClusterState(
          host,
          uuid,
          clusters.relativeHumidityMeasurement,
          {
            measuredValue: hum !== undefined
              ? Math.round(hum * 100)
              : null,
          },
          'master humidity state',
          'humidity',
        )
      }
    },
  }

  return { accessory, binding }
}
