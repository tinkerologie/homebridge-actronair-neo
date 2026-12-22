import type { API, Logging, MatterAccessory, MatterAPI } from 'homebridge'
import type { NeoConfig } from '../config.js'
import type { NeoCapabilities } from '../neo/capabilities.js'
import type { NeoHvacController } from '../neo/controller.js'
import type { NeoState } from '../neo/state.js'
import type { CachedThermostatAttributes } from './thermostat.js'
import { NeoControlError } from '../neo/controller.js'

/**
 * Host contract required by `MatterBridge` and its device builders.
 * Satisfied directly by `ActronAirNeoPlatform` as well as test hosts without
 * coupling Matter builders to HAP or platform internals.
 */
export interface MatterBridgeHost {
  readonly api: API
  readonly log: Logging
  readonly state: NeoState
  readonly cfg: NeoConfig
  readonly serial: string
  readonly controller: NeoHvacController
  readonly capabilities?: NeoCapabilities
}

export interface MatterBinding {
  readonly uuid: string
  readonly accessory: MatterAccessory
  /**
   * Push the paths in `changed` (`'*'` for everything). `restoredFrom` is passed only for an
   * endpoint that outlived its build (restored from cache, or updated in place): a thermostat
   * then folds any changed limits into the same write as its setpoints. See changedLimits().
   */
  update: (changed: Set<string>, restoredFrom?: CachedThermostatAttributes) => void
}

export const MATTER_STRING_MAX = 32

export function matterString(value: string, max = MATTER_STRING_MAX): string {
  const trimmed = value.trim()
  return trimmed.length <= max
    ? trimmed
    : trimmed.slice(0, max).trimEnd()
}

/**
 * Resolves Matter cluster names through `api.matter.clusterNames` with safe fallbacks
 * for earlier Homebridge 2.x builds, keeping zero runtime imports from `homebridge`.
 */
export function matterClusterNames(matter: MatterAPI | undefined) {
  const names = matter?.clusterNames
  return {
    thermostat: names?.Thermostat ?? 'thermostat',
    fanControl: names?.FanControl ?? 'fanControl',
    relativeHumidityMeasurement: names?.RelativeHumidityMeasurement ?? 'relativeHumidityMeasurement',
    temperatureMeasurement: names?.TemperatureMeasurement ?? 'temperatureMeasurement',
    onOff: names?.OnOff ?? 'onOff',
    powerSource: names?.PowerSource ?? 'powerSource',
    valveConfigurationAndControl: names?.ValveConfigurationAndControl ?? 'valveConfigurationAndControl',
  } as const
}

/**
 * Resolves Matter cluster enums through `api.matter.types` with safe fallbacks
 * for earlier Homebridge 2.x builds, keeping zero runtime imports from `homebridge`.
 */
export function matterEnums(matter: MatterAPI | undefined) {
  const types = matter?.types
  return {
    systemMode: {
      Off: types?.Thermostat?.SystemMode?.Off ?? 0,
      Auto: types?.Thermostat?.SystemMode?.Auto ?? 1,
      Cool: types?.Thermostat?.SystemMode?.Cool ?? 3,
      Heat: types?.Thermostat?.SystemMode?.Heat ?? 4,
      FanOnly: types?.Thermostat?.SystemMode?.FanOnly ?? 7,
    },
    controlSequence: {
      CoolingAndHeating: types?.Thermostat?.ControlSequenceOfOperation?.CoolingAndHeating ?? 4,
    },
    fanMode: {
      Off: types?.FanControl?.FanMode?.Off ?? 0,
      Low: types?.FanControl?.FanMode?.Low ?? 1,
      Medium: types?.FanControl?.FanMode?.Medium ?? 2,
      High: types?.FanControl?.FanMode?.High ?? 3,
      Auto: types?.FanControl?.FanMode?.Auto ?? 5,
    },
    fanModeSequence: {
      OffLowMedHigh: types?.FanControl?.FanModeSequence?.OffLowMedHigh ?? 0,
      OffLowHigh: types?.FanControl?.FanModeSequence?.OffLowHigh ?? 1,
      OffLowMedHighAuto: types?.FanControl?.FanModeSequence?.OffLowMedHighAuto ?? 2,
      OffLowHighAuto: types?.FanControl?.FanModeSequence?.OffLowHighAuto ?? 3,
    },
    batChargeLevel: {
      Ok: types?.PowerSource?.BatChargeLevel?.Ok ?? 0,
      Warning: types?.PowerSource?.BatChargeLevel?.Warning ?? 1,
      Critical: types?.PowerSource?.BatChargeLevel?.Critical ?? 2,
    },
    valveState: {
      Closed: types?.ValveConfigurationAndControl?.ValveState?.Closed ?? 0,
      Open: types?.ValveConfigurationAndControl?.ValveState?.Open ?? 1,
    },
  } as const
}

/**
 * Pushes a cluster state update through `api.matter.updateAccessoryState`, catching and
 * logging asynchronous rejections at debug level so state notifications never produce
 * unhandled rejections.
 */
export function pushClusterState(
  host: Pick<MatterBridgeHost, 'api' | 'log'>,
  uuid: string,
  cluster: string,
  state: Record<string, unknown>,
  label: string,
  partId?: string,
): void {
  const promise = partId !== undefined
    ? host.api.matter?.updateAccessoryState(uuid, cluster, state, partId)
    : host.api.matter?.updateAccessoryState(uuid, cluster, state)
  promise?.catch((error: unknown) => {
    host.log.debug(`Failed to update Matter ${label}: ${(error as Error).message}`)
  })
}

/**
 * Translates a `NeoControlError` into a Homebridge 2.5+ Matter protocol status error via
 * `api.matter.status` (accessed dynamically with zero value imports from `homebridge`),
 * falling back safely to a plain `Error` on Homebridge 2.0–2.4.
 */
export function toMatterControlError(
  host: Pick<MatterBridgeHost, 'api'>,
  error: NeoControlError,
): Error {
  const status = host.api.matter?.status
  switch (error.reason) {
    case 'timeout':
      if (status?.Timeout)
        return new status.Timeout(error.message)
      break
    case 'invalid-state':
      if (status?.InvalidInState)
        return new status.InvalidInState(error.message)
      break
    case 'invalid-value':
      if (status?.InvalidAction)
        return new status.InvalidAction(error.message)
      break
    case 'offline':
    case 'rejected':
    case 'failed':
      break
  }
  if (status?.Failure)
    return new status.Failure(error.message)
  return new Error(error.message)
}

/**
 * Executes a `NeoHvacController` action from a Matter handler and translates any
 * `NeoControlError` into a Matter protocol status error.
 */
export async function runMatterControl<T>(
  host: Pick<MatterBridgeHost, 'api'>,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action()
  }
  catch (error) {
    if (error instanceof NeoControlError)
      throw toMatterControlError(host, error)
    throw error
  }
}
