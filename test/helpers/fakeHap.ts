import { vi } from 'vitest'

/**
 * Shared fake HomeKit (HAP) test adapter for unit tests.
 *
 * Intentionally carries zero runtime imports from `homebridge` or `hap-nodejs` so
 * accessory test suites stay fast, deterministic, and decoupled from Homebridge startup.
 */

export const FakeHAPStatus = {
  SUCCESS: 0,
  INSUFFICIENT_PRIVILEGES: -70401,
  SERVICE_COMMUNICATION_FAILURE: -70402,
  RESOURCE_BUSY: -70403,
  READ_ONLY_CHARACTERISTIC: -70404,
  WRITE_ONLY_CHARACTERISTIC: -70405,
  NOTIFICATION_NOT_SUPPORTED: -70406,
  OUT_OF_RESOURCE: -70407,
  OPERATION_TIMED_OUT: -70408,
  RESOURCE_DOES_NOT_EXIST: -70409,
  INVALID_VALUE_IN_REQUEST: -70410,
  INSUFFICIENT_AUTHORIZATION: -70411,
  NOT_ALLOWED_IN_CURRENT_STATE: -70412,
} as const

export type FakeHAPStatusCode = typeof FakeHAPStatus[keyof typeof FakeHAPStatus]

export class FakeHapStatusError extends Error {
  constructor(public readonly hapStatus: number) {
    super(`HAP ${hapStatus}`)
  }
}

export const FakePerms = {
  PAIRED_READ: 'pr',
  PAIRED_WRITE: 'pw',
  NOTIFY: 'ev',
} as const

export const FakeServiceTokens = {
  AccessoryInformation: 'AccessoryInformation',
  HeaterCooler: 'HeaterCooler',
  HumiditySensor: 'HumiditySensor',
  TemperatureSensor: 'TemperatureSensor',
  Fanv2: 'Fanv2',
  FilterMaintenance: 'FilterMaintenance',
  Switch: 'Switch',
  Valve: 'Valve',
  Battery: 'Battery',
} as const

export const FakeCharacteristicTokens = {
  Manufacturer: 'Manufacturer',
  Model: 'Model',
  SerialNumber: 'SerialNumber',
  Name: 'Name',
  ConfiguredName: 'ConfiguredName',
  On: 'On',
  Active: { ACTIVE: 1, INACTIVE: 0 },
  InUse: { NOT_IN_USE: 0, IN_USE: 1 },
  ValveType: { GENERIC_VALVE: 0 },
  SetDuration: 'SetDuration',
  CurrentRelativeHumidity: 'CurrentRelativeHumidity',
  CurrentHeaterCoolerState: {
    INACTIVE: 0,
    IDLE: 1,
    HEATING: 2,
    COOLING: 3,
  },
  TargetHeaterCoolerState: { AUTO: 0, HEAT: 1, COOL: 2 },
  CurrentTemperature: 'CurrentTemperature',
  HeatingThresholdTemperature: 'HeatingThresholdTemperature',
  CoolingThresholdTemperature: 'CoolingThresholdTemperature',
  RotationSpeed: 'RotationSpeed',
  CurrentFanState: { INACTIVE: 0, IDLE: 1, BLOWING_AIR: 2 },
  FilterChangeIndication: { FILTER_OK: 0, CHANGE_FILTER: 1 },
  StatusActive: 'StatusActive',
  StatusFault: { NO_FAULT: 0, GENERAL_FAULT: 1 },
  BatteryLevel: 'BatteryLevel',
  ChargingState: { NOT_CHARGEABLE: 0 },
  StatusLowBattery: { BATTERY_LEVEL_NORMAL: 0, BATTERY_LEVEL_LOW: 1 },
} as const

export class FakeCharacteristic {
  value: unknown
  props: Record<string, unknown> = {}
  private getter?: () => unknown
  private setter?: (value: unknown) => unknown

  onGet(fn: () => unknown): this {
    this.getter = fn
    return this
  }

  onSet(fn: (value: unknown) => unknown): this {
    this.setter = fn
    return this
  }

  setProps(props: Record<string, unknown>): this {
    Object.assign(this.props, props)
    return this
  }

  updateValue(value: unknown): this {
    this.value = value
    return this
  }

  invokeGet(): unknown {
    return this.getter?.()
  }

  async invokeSet(value: unknown): Promise<unknown> {
    return this.setter?.(value)
  }
}

export class FakeService {
  characteristics = new Map<unknown, FakeCharacteristic>()
  updates: Array<{ id: unknown, value: unknown }> = []
  declaredOptional: unknown[] = []

  constructor(public readonly type?: unknown) {}

  addOptionalCharacteristic(id: unknown): void {
    this.declaredOptional.push(id)
  }

  testCharacteristic(id: unknown): boolean {
    return this.characteristics.has(id)
  }

  getCharacteristic(id: unknown): FakeCharacteristic {
    let c = this.characteristics.get(id)
    if (!c) {
      c = new FakeCharacteristic()
      this.characteristics.set(id, c)
    }
    return c
  }

  setCharacteristic(id: unknown, value: unknown): this {
    this.getCharacteristic(id).value = value
    return this
  }

  updateCharacteristic(id: unknown, value: unknown): this {
    this.updates.push({ id, value })
    this.getCharacteristic(id).value = value
    return this
  }
}

export interface FakeAccessoryOptions {
  /** Services already present on a cached accessory before construction. */
  cachedServices?: unknown[]
  /** Applied to each cached service before construction (e.g. a stored ConfiguredName). */
  seedCached?: (service: FakeService, token: unknown) => void
}

export class FakeAccessory {
  services = new Map<unknown, FakeService>()
  removedServices: unknown[] = []
  context: Record<string, unknown> = {}

  constructor(public displayName: string, options: FakeAccessoryOptions = {}) {
    // Real PlatformAccessory instances always carry a pre-created AccessoryInformation service.
    this.services.set(
      FakeServiceTokens.AccessoryInformation,
      new FakeService(FakeServiceTokens.AccessoryInformation),
    )
    for (const token of options.cachedServices ?? []) {
      const cached = new FakeService(token)
      options.seedCached?.(cached, token)
      this.services.set(token, cached)
    }
  }

  getService(type: unknown): FakeService | undefined {
    return this.services.get(type)
  }

  addService(type: unknown): FakeService {
    const service = new FakeService(type)
    this.services.set(type, service)
    return service
  }

  removeService(service: FakeService): void {
    for (const [token, candidate] of this.services) {
      if (candidate === service) {
        this.services.delete(token)
        this.removedServices.push(token)
      }
    }
  }
}

export class FakePlatformAccessory {
  services: FakeService[] = []
  removedServices: unknown[] = []
  context: Record<string, unknown> = {}

  constructor(
    public displayName: string,
    public UUID: string,
    options: FakeAccessoryOptions = {},
  ) {
    this.services.push(new FakeService(FakeServiceTokens.AccessoryInformation))
    for (const token of options.cachedServices ?? []) {
      const cached = new FakeService(token)
      options.seedCached?.(cached, token)
      this.services.push(cached)
    }
  }

  getService(type: unknown): FakeService | undefined {
    return this.services.find(s => s.type === type)
  }

  addService(type: unknown): FakeService {
    const service = new FakeService(type)
    this.services.push(service)
    return service
  }

  removeService(service: FakeService): void {
    const index = this.services.indexOf(service)
    if (index !== -1) {
      this.services.splice(index, 1)
      this.removedServices.push(service.type)
    }
  }
}

export function createFakeHapApi() {
  return {
    hap: {
      HAPStatus: FakeHAPStatus,
      HapStatusError: FakeHapStatusError,
      Perms: FakePerms,
    },
  }
}

export interface FakeHapHostApiOptions {
  /** Whether Homebridge reports HAP enabled (`isHapEnabled`). Omit to simulate Homebridge 2.0–2.4. */
  hapEnabled?: boolean
  /** Whether Homebridge reports HAP externals-only (`isHapExternalsOnly`). Omit to simulate Homebridge 2.0–2.4. */
  hapExternalsOnly?: boolean
  /** Optional UUID generator override (e.g. to simulate identity collisions). */
  uuidGenerate?: (id: string) => string
}

export function createFakeHapHostApi(options: FakeHapHostApiOptions = {}) {
  const registerPlatformAccessories = vi.fn()
  const unregisterPlatformAccessories = vi.fn()
  const updatePlatformAccessories = vi.fn()
  const generateUuid = vi.fn(options.uuidGenerate ?? ((s: string) => `uuid-${s}`))

  const api = {
    hap: {
      Service: FakeServiceTokens,
      Characteristic: FakeCharacteristicTokens,
      HAPStatus: FakeHAPStatus,
      HapStatusError: FakeHapStatusError,
      Perms: FakePerms,
      uuid: {
        generate: generateUuid,
      },
    },
    platformAccessory: FakePlatformAccessory,
    registerPlatformAccessories,
    unregisterPlatformAccessories,
    updatePlatformAccessories,
    ...(options.hapEnabled !== undefined
      ? {
          isHapEnabled: vi.fn().mockReturnValue(options.hapEnabled),
        }
      : {}),
    ...(options.hapExternalsOnly !== undefined
      ? {
          isHapExternalsOnly: vi.fn().mockReturnValue(options.hapExternalsOnly),
        }
      : {}),
  }

  return {
    api,
    spies: {
      registerPlatformAccessories,
      unregisterPlatformAccessories,
      updatePlatformAccessories,
      generateUuid,
    },
  }
}
