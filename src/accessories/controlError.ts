import type { ActronAirNeoPlatform } from '../platform.js'
import { NeoControlError } from '../neo/controller.js'

/**
 * Translates domain control failures from `NeoHvacController` into HomeKit's
 * `SERVICE_COMMUNICATION_FAILURE` HAP status error. Non-control errors propagate untouched.
 */
export async function runHapControl<T>(
  platform: Pick<ActronAirNeoPlatform, 'api' | 'log'>,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action()
  }
  catch (error) {
    if (error instanceof NeoControlError) {
      if (error.reason === 'offline')
        platform.log.error('Master Controller is offline. Check Master Controller Internet/Wifi connection')
      throw new platform.api.hap.HapStatusError(platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    throw error
  }
}
