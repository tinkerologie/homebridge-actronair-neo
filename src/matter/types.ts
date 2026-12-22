import type { MatterAccessory } from 'homebridge'
import type { ActronAirNeoPlatform } from '../platform.js'
import type { CachedThermostatAttributes } from './thermostat.js'
import { NeoControlError } from '../neo/controller.js'

export interface MatterBinding {
  readonly uuid: string
  readonly accessory: MatterAccessory
  /**
   * Push the paths in `changed` (`'*'` for everything). `restoredFrom` is passed only for an
   * endpoint that outlived its build (restored from cache, or updated in place): a thermostat
   * then folds any changed limits into the same write as its setpoints. See changedLimits().
   */
  update: (changed: Set<string>, restoredFrom?: CachedThermostatAttributes) => void | Promise<void>
}

export const MATTER_STRING_MAX = 32

export function matterString(value: string, max = MATTER_STRING_MAX): string {
  const trimmed = value.trim()
  return trimmed.length <= max
    ? trimmed
    : trimmed.slice(0, max).trimEnd()
}

/**
 * Translates a `NeoControlError` into a Homebridge 2.5+ Matter protocol status error via
 * `api.matter.status` (accessed dynamically with zero value imports from `homebridge`),
 * falling back safely to a plain `Error` on Homebridge 2.0–2.4.
 */
export function toMatterControlError(
  platform: Pick<ActronAirNeoPlatform, 'api'>,
  error: NeoControlError,
): Error {
  const status = platform.api.matter?.status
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
  platform: Pick<ActronAirNeoPlatform, 'api'>,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action()
  }
  catch (error) {
    if (error instanceof NeoControlError)
      throw toMatterControlError(platform, error)
    throw error
  }
}
