import type { Characteristic, CharacteristicValue, Logging, Service } from 'homebridge'
import type { NeoModeSupport } from '../neo/capabilities.js'
import type { MasterClimateTarget, MasterOperatingState } from '../neo/controller.js'
import { ClimateMode } from '../neo/types.js'

export interface HapSetpointBounds {
  readonly min: number
  readonly max: number
}

const DEFAULT_CLIMATE_TARGETS: readonly MasterClimateTarget[] = [
  ClimateMode.AUTO,
  ClimateMode.HEAT,
  ClimateMode.COOL,
]

/**
 * Keep a setpoint inside the range HAP was told about. A device that reports no setpoint (or
 * reports one outside its own limits) must not produce a value HAP rejects — the alternative
 * is an "illegal value" warning on every update and a characteristic HomeKit won't display.
 */
export function clampHapSetpoint(value: number | undefined, bounds: HapSetpointBounds): number {
  if (value === undefined || !Number.isFinite(value))
    return bounds.min
  return Math.min(bounds.max, Math.max(bounds.min, value))
}

/**
 * Enforces HomeKit's 10°C floor on `HeatingThresholdTemperature` while preserving the device's
 * reported upper bound.
 */
export function resolveHapHeatBounds(bounds: HapSetpointBounds): HapSetpointBounds {
  return {
    min: Math.max(10, bounds.min),
    max: bounds.max,
  }
}

/**
 * Resolves the `TargetHeaterCoolerState` modes offered to HomeKit from device capabilities.
 * AUTO is placed first so it stays the default HAP picks. When a unit reports no cool, heat,
 * or auto mode at all, HomeKit still requires a non-empty `validValues` list, so all three are
 * offered as a fallback (logging a warning once when a logger is provided).
 */
export function resolveAllowedHapClimateModes(
  modes: NeoModeSupport | undefined,
  log?: Pick<Logging, 'warn'>,
): readonly MasterClimateTarget[] {
  if (!modes)
    return DEFAULT_CLIMATE_TARGETS

  const reported: MasterClimateTarget[] = []
  if (modes.auto)
    reported.push(ClimateMode.AUTO)
  if (modes.heat)
    reported.push(ClimateMode.HEAT)
  if (modes.cool)
    reported.push(ClimateMode.COOL)

  if (reported.length === 0) {
    log?.warn(
      'This unit reports no cooling, heating or auto mode. HomeKit cannot show a thermostat without one, so all three are being offered — expect the unit to ignore them.',
    )
    return DEFAULT_CLIMATE_TARGETS
  }
  return reported
}

/** Maps a domain climate target (`AUTO`/`HEAT`/`COOL`) to HAP's `TargetHeaterCoolerState`. */
export function toHapClimateTarget(
  HapCharacteristic: typeof Characteristic,
  mode: MasterClimateTarget,
): number {
  const { AUTO, HEAT, COOL } = HapCharacteristic.TargetHeaterCoolerState
  switch (mode) {
    case ClimateMode.AUTO:
      return AUTO
    case ClimateMode.HEAT:
      return HEAT
    case ClimateMode.COOL:
      return COOL
  }
}

/** Maps a HAP `TargetHeaterCoolerState` value back to a domain climate target, if recognized. */
export function fromHapClimateTarget(
  HapCharacteristic: typeof Characteristic,
  value: CharacteristicValue,
): MasterClimateTarget | undefined {
  const { AUTO, HEAT, COOL } = HapCharacteristic.TargetHeaterCoolerState
  if (value === AUTO)
    return ClimateMode.AUTO
  if (value === HEAT)
    return ClimateMode.HEAT
  if (value === COOL)
    return ClimateMode.COOL
  return undefined
}

/** Maps a domain operating state (`inactive`/`idle`/`heating`/`cooling`) to HAP's `CurrentHeaterCoolerState`. */
export function toHapCurrentHeaterCoolerState(
  HapCharacteristic: typeof Characteristic,
  state: MasterOperatingState,
): number {
  const { INACTIVE, IDLE, HEATING, COOLING } = HapCharacteristic.CurrentHeaterCoolerState
  switch (state) {
    case 'inactive':
      return INACTIVE
    case 'heating':
      return HEATING
    case 'cooling':
      return COOLING
    case 'idle':
      return IDLE
  }
}

/**
 * Configures a HeaterCooler threshold characteristic (`HeatingThresholdTemperature` or
 * `CoolingThresholdTemperature`) with device bounds, 0.5°C step, an initial legal value
 * seeded inside those bounds (so HAP's stored default never triggers an illegal-value warning),
 * and its get/set handlers.
 */
export function configureHapThresholdCharacteristic(
  service: Service,
  characteristicType:
    | typeof Characteristic.HeatingThresholdTemperature
    | typeof Characteristic.CoolingThresholdTemperature,
  bounds: HapSetpointBounds,
  get: () => CharacteristicValue,
  set: (value: CharacteristicValue) => Promise<void>,
): void {
  service.getCharacteristic(characteristicType)
    .setProps({
      minValue: bounds.min,
      maxValue: bounds.max,
      minStep: 0.5,
    })
    .updateValue(get())
    .onGet(get)
    .onSet(set)
}
