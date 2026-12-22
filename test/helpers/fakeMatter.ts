import { vi } from 'vitest'

/**
 * Shared fake Homebridge Matter host adapter for unit tests.
 *
 * Intentionally carries zero runtime imports from `homebridge` so Matter tests stay
 * deterministic, fast, and decoupled from Homebridge startup while modelling Homebridge
 * 2.5+/2.6+ (`isMatterExternalsOnly`, `clusterNames`, `types`, `status`) and 2.0–2.4 fallbacks.
 */

export class FakeMatterFailure extends Error {
  readonly code = 'Failure'
}

export class FakeMatterTimeout extends Error {
  readonly code = 'Timeout'
}

export class FakeMatterInvalidInState extends Error {
  readonly code = 'InvalidInState'
}

export class FakeMatterInvalidAction extends Error {
  readonly code = 'InvalidAction'
}

export const FakeMatterClusterNames = {
  OnOff: 'onOff',
  Thermostat: 'thermostat',
  FanControl: 'fanControl',
  TemperatureMeasurement: 'temperatureMeasurement',
  RelativeHumidityMeasurement: 'relativeHumidityMeasurement',
  PowerSource: 'powerSource',
  ValveConfigurationAndControl: 'valveConfigurationAndControl',
} as const

export const FakeMatterTypes = {
  Thermostat: {
    SystemMode: {
      Off: 0,
      Auto: 1,
      Cool: 3,
      Heat: 4,
      FanOnly: 7,
    },
    ControlSequenceOfOperation: {
      CoolingOnly: 0,
      CoolingWithReheat: 1,
      HeatingOnly: 2,
      HeatingWithReheat: 3,
      CoolingAndHeating: 4,
      CoolingAndHeatingWithReheat: 5,
    },
  },
  FanControl: {
    FanMode: {
      Off: 0,
      Low: 1,
      Medium: 2,
      High: 3,
      On: 4,
      Auto: 5,
    },
    FanModeSequence: {
      OffLowMedHigh: 0,
      OffLowHigh: 1,
      OffLowMedHighAuto: 2,
      OffLowHighAuto: 3,
    },
  },
  PowerSource: {
    BatChargeLevel: {
      Ok: 0,
      Warning: 1,
      Critical: 2,
    },
  },
  ValveConfigurationAndControl: {
    ValveState: {
      Closed: 0,
      Open: 1,
      Transitioning: 2,
    },
  },
} as const

export const FakeMatterStatus = {
  Failure: FakeMatterFailure,
  Timeout: FakeMatterTimeout,
  InvalidInState: FakeMatterInvalidInState,
  InvalidAction: FakeMatterInvalidAction,
} as const

export interface FakeMatterApiOptions {
  /** Whether Homebridge reports Matter as available (`isMatterAvailable`). Default: true. */
  available?: boolean
  /** Whether Matter is enabled for this bridge (`isMatterEnabled`). Default: true. */
  enabled?: boolean
  /** Whether Matter is externals-only (`isMatterExternalsOnly`). Omit (`undefined`) to simulate Homebridge 2.0–2.4. */
  externalsOnly?: boolean
  /** Whether `api.matter` is populated. Defaults to `available && enabled`. */
  withMatterObject?: boolean
  /** Whether Homebridge 2.5+ `api.matter.status` error classes are present. Default: true. */
  withStatus?: boolean
  /** Whether `api.matter.clusterNames` and `api.matter.types` are present. Default: true. */
  withClusterMetadata?: boolean
}

export function createFakeMatterHostApi(options: FakeMatterApiOptions = {}) {
  const available = options.available ?? true
  const enabled = options.enabled ?? true
  const withMatterObject = options.withMatterObject ?? (available && enabled)
  const withStatus = options.withStatus ?? true
  const withClusterMetadata = options.withClusterMetadata ?? true

  const updateAccessoryState = vi.fn().mockResolvedValue(undefined)
  const registerPlatformAccessories = vi.fn().mockResolvedValue(undefined)
  const unregisterPlatformAccessories = vi.fn().mockResolvedValue(undefined)
  const updatePlatformAccessories = vi.fn().mockResolvedValue(undefined)

  const matterApi = withMatterObject
    ? {
        uuid: {
          generate: vi.fn((s: string) => `matter-uuid-${s}`),
        },
        deviceTypes: {
          Thermostat: { name: 'Thermostat' },
          Fan: { name: 'Fan' },
          HumiditySensor: { name: 'HumiditySensor' },
          TemperatureSensor: { name: 'TemperatureSensor' },
          OnOffSwitch: { name: 'OnOffSwitch' },
          WaterValve: { name: 'WaterValve' },
        },
        ...(withClusterMetadata
          ? {
              clusterNames: FakeMatterClusterNames,
              types: FakeMatterTypes,
              clusters: FakeMatterTypes,
            }
          : {}),
        ...(withStatus
          ? { status: FakeMatterStatus }
          : {}),
        updateAccessoryState,
        registerPlatformAccessories,
        unregisterPlatformAccessories,
        updatePlatformAccessories,
      }
    : undefined

  const api = {
    matter: matterApi,
    hap: {
      Service: {},
      Characteristic: {},
      uuid: {
        generate: (s: string) => `uuid-${s}`,
      },
    },
    isMatterAvailable: vi.fn().mockReturnValue(available),
    isMatterEnabled: vi.fn().mockReturnValue(enabled),
    ...(options.externalsOnly !== undefined
      ? {
          isMatterExternalsOnly: vi.fn().mockReturnValue(options.externalsOnly),
        }
      : {}),
  }

  return {
    api,
    matterApi,
    spies: {
      updateAccessoryState,
      registerPlatformAccessories,
      unregisterPlatformAccessories,
      updatePlatformAccessories,
    },
  }
}
