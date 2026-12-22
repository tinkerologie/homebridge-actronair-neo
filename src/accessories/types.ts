import type { API, Characteristic, Logging, Service } from 'homebridge'
import type { NeoConfig } from '../config.js'
import type { NeoCapabilities } from '../neo/capabilities.js'
import type { NeoHvacController } from '../neo/controller.js'
import type { NeoState } from '../neo/state.js'
import { NeoControlError } from '../neo/controller.js'

/**
 * Narrow context contract required by `HapBridge` and every HomeKit (HAP) accessory adapter.
 * Satisfied directly by `ActronAirNeoPlatform` as well as lightweight test contexts without
 * creating circular imports back to `platform.ts`.
 */
export interface HapAccessoryContext {
  readonly api: API
  readonly log: Logging
  readonly Service: typeof Service
  readonly Characteristic: typeof Characteristic
  readonly state: NeoState
  readonly controller: NeoHvacController
  readonly cfg: NeoConfig
  readonly serial: string
  readonly capabilities?: NeoCapabilities
}

/** A live HAP accessory binding owns its state subscription until replaced, removed, or shut down. */
export interface HapBinding {
  dispose: () => void
}

/**
 * Translates domain control failures from `NeoHvacController` into HomeKit's
 * `SERVICE_COMMUNICATION_FAILURE` HAP status error. Non-control errors propagate untouched.
 */
export async function runHapControl<T>(
  ctx: Pick<HapAccessoryContext, 'api' | 'log'>,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action()
  }
  catch (error) {
    if (error instanceof NeoControlError) {
      if (error.reason === 'offline')
        ctx.log.error('Master Controller is offline. Check Master Controller Internet/Wifi connection')
      throw new ctx.api.hap.HapStatusError(ctx.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    throw error
  }
}
