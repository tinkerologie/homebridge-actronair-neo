import { z } from 'zod'
import { normalizeDeltaPath } from './paths.js'

/**
 * Schemas describe ONLY the fields the plugin consumes; everything else passes through.
 * New upstream fields never break us, but a field we depend on going missing fails loudly
 * with a precise path.
 */

/**
 * A numeric field the cloud sometimes sends as a string. Coercion of string digits is
 * deliberate (see the field comments below), but the cloud ALSO uses `"NA"` for an absent
 * numeric — the captured fixture contains 64 of them, four at
 * `AirconSystem.Peripherals[N].RSSI.Remote`, the immediate sibling of the coerced
 * `RSSI.Local`. `z.coerce.number()` turns `"NA"` into NaN and fails, and since these live
 * inside the one status tree, a single "NA" would fail the ENTIRE parse: no state update,
 * every accessory frozen on stale values, every control "No Response". `null`/`""` were
 * worse still — they coerce to a silent, wrong `0`.
 *
 * So: absent-numeric sentinels map to `undefined` (the same thing the field simply being
 * missing means, which every consumer already handles), everything else coerces as before.
 */
const ABSENT_NUMERIC = new Set<unknown>(['NA', null, ''])
const numeric = z.preprocess(
  v => (ABSENT_NUMERIC.has(v)
    ? undefined
    : v),
  z.coerce.number().optional(),
)

/**
 * An identifier the cloud sends as a string on most units but as a bare number on some (a model
 * number of `561`, a numeric family/serial, bus designator, or numeric zone title). A strict
 * `z.string()` would fail the whole status parse over a label (see `numeric` above for why
 * that is so costly), while `z.coerce.string()` silently turns `null` into `"null"`. Accepting
 * only `string | number` and stringifying rejects `null`, booleans, and objects identically
 * across REST snapshots and MQTT deltas. Mirrors upstream ActronAirAPI 6411d4c / fd92a1d.
 */
const identifierLeaf = z.union([
  z.string(),
  z.number(),
]).transform(String)
const identifier = identifierLeaf.optional()

/**
 * RemoteZoneInfo[i].Sensors is keyed by the *system serial* (same key repeats across every
 * zone) — never a sensor id. Identity lives in NV_Kind: "ZS: <serial>" for a wireless zone
 * sensor (joined against AirconSystem.Peripherals by serial), or a bus designator like "C1"
 * for a wired sensor (joined against AirconSystem.Sensors by designator). See neo/sensors.ts.
 */
const ZoneSensorEntrySchema = z.looseObject({
  NV_Kind: z.string().optional(),
})

export const ZoneInfoSchema = z.looseObject({
  NV_Exists: z.boolean().optional(),
  NV_Title: identifier,
  // All `numeric`: a zone's live reading is the field most likely to go absent (the sensor
  // drops out), and one "NA" on a plain numeric would otherwise fail the whole status parse.
  LiveTemp_oC: numeric,
  LiveHumidity_pc: numeric,
  MaxHeatSetpoint: numeric,
  MinHeatSetpoint: numeric,
  MaxCoolSetpoint: numeric,
  MinCoolSetpoint: numeric,
  TemperatureSetpoint_Heat_oC: numeric,
  TemperatureSetpoint_Cool_oC: numeric,
  Sensors: z.record(z.string(), ZoneSensorEntrySchema).optional(),
})

export const UserAirconSettingsSchema = z.looseObject({
  isOn: z.boolean(),
  Mode: z.string(),
  FanMode: z.string(),
  AwayMode: z.boolean().optional(),
  QuietMode: z.boolean().optional(),
  EnabledZones: z.array(z.boolean()).default([]),
  TemperatureSetpoint_Cool_oC: numeric,
  TemperatureSetpoint_Heat_oC: numeric,
  /**
   * How far (either way) a zone setpoint may sit from the master's on Neo. The Neo app
   * constrains zones with this, not with NV_Limits' VarianceAbove/BelowMaster* keys, which Neo
   * reports as 0 (they are meaningful on Que). See resolveZoneVariance() in capabilities.ts.
   */
  ZoneTemperatureSetpointVariance_oC: numeric,
  AfterHours: z.looseObject({
    Enabled: z.boolean().optional(),
    // Coerced consistent with NV_Limits: this feeds a write path (the duration
    // characteristic's clamped range), so a silent string-concat bug is not acceptable.
    Duration: numeric,
  }).optional(),
  TurboMode: z.looseObject({
    // Capability gate — the accessory is only registered when this is true. See
    // isTurboModeSupported() in neo/capabilities.ts.
    Supported: z.boolean().optional(),
    Enabled: z.boolean().optional(),
  }).optional(),
  // Capability gate consumed by neo/capabilities.ts (NeoCapabilities.supportsVft).
  VFT: z.looseObject({
    Supported: z.boolean().optional(),
  }).optional(),
  // Capability gate consumed by neo/capabilities.ts (NeoCapabilities.quietModeAvailable) —
  // distinct from QuietMode, which is the on/off state ModeSwitchAccessory reads/writes.
  QuietModeEnabled: z.boolean().optional(),
  // Capability gate consumed by neo/capabilities.ts (deriveModeSupport) — which climate modes
  // the unit will accept. Absent on older firmware, which is why every field is optional.
  ModeSupport: z.looseObject({
    Cool: z.boolean().optional(),
    Heat: z.boolean().optional(),
    Auto: z.boolean().optional(),
    Fan: z.boolean().optional(),
    Dry: z.boolean().optional(),
  }).optional(),
})

const PeripheralSchema = z.looseObject({
  SerialNumber: identifier,
  ConnectionState: z.string().optional(),
  // Coerced consistent with NV_Limits/OutdoorUnit — cloud numerics have arrived as
  // strings elsewhere, and this feeds the zone Battery service directly.
  RemainingBatteryCapacity_pc: numeric,
  RSSI: z.looseObject({
    Local: numeric,
  }).optional(),
})

const BusSensorSchema = z.looseObject({
  Designator: identifier,
  Detected: z.boolean().optional(),
})

/**
 * Model/capability identity, consumed by neo/capabilities.ts to derive NeoCapabilities
 * (fan speeds, AUTO support, model label for AccessoryInformation, etc).
 */
export const AirconSystemSchema = z.looseObject({
  MasterWCModel: identifier,
  IndoorUnit: z.looseObject({
    NV_ModelNumber: identifier,
    // Bitmap: 1=LOW, 2=MED, 4=HIGH, 8=AUTO. Coerced — cloud numerics have arrived as
    // strings elsewhere (see ConnectionDetailsSchema.Port), and this feeds fan-speed
    // capability detection directly.
    NV_SupportedFanModes: numeric,
    NV_AutoFanEnabled: z.boolean().optional(),
  }).optional(),
  OutdoorUnit: z.looseObject({
    Family: identifier,
    Capacity_kW: numeric,
  }).optional(),
  /**
   * Wireless zone sensors. Joined against RemoteZoneInfo[i].Sensors[key].NV_Kind ("ZS:
   * <SerialNumber>") by neo/sensors.ts to resolve real per-zone battery/RSSI/connection —
   * NOT read directly by any accessory.
   */
  Peripherals: z.array(PeripheralSchema).optional(),
  /**
   * Wired bus sensors (C1-C3, RS1-RS3). Joined against RemoteZoneInfo[i].Sensors[key].NV_Kind
   * by neo/sensors.ts to resolve wired-zone connection state — these sensors have no battery.
   */
  Sensors: z.array(BusSensorSchema).optional(),
})

export const StatusTreeSchema = z.looseObject({
  UserAirconSettings: UserAirconSettingsSchema,
  AirconSystem: AirconSystemSchema.default({}),
  /**
   * System alerts. Only CleanFilter is consumed (accessories/master.ts, the FilterMaintenance
   * service); Defrosting is real but has no HomeKit equivalent worth faking a service for.
   */
  Alerts: z.looseObject({
    CleanFilter: z.boolean().optional(),
  }).optional(),
  /**
   * Device-reported zone setpoint bounds. Coerced — the live API has sent numbers as
   * strings elsewhere (see ConnectionDetailsSchema.Port), and these values feed a write
   * path (zone setpoint clamping/push), so a silent string-concat bug is not acceptable.
   */
  NV_Limits: z.looseObject({
    UserSetpoint_oC: z.looseObject({
      setCool_Min: numeric,
      setCool_Max: numeric,
      setHeat_Min: numeric,
      setHeat_Max: numeric,
      VarianceAboveMasterCool: numeric,
      VarianceBelowMasterCool: numeric,
      VarianceAboveMasterHeat: numeric,
      VarianceBelowMasterHeat: numeric,
    }).optional(),
  }).optional(),
  MasterInfo: z.looseObject({
    LiveTemp_oC: numeric,
    LiveHumidity_pc: numeric,
    // Coerced consistent with NV_Limits: this is a sentinel-bearing numeric (3000 = "no
    // reading") consumed directly by the outdoor temperature sensor gating logic.
    LiveOutdoorTemp_oC: numeric,
  }).default({}),
  LiveAircon: z.looseObject({
    CompressorMode: z.string().optional(),
    AmRunningFan: z.boolean().optional(),
    OutdoorUnit: z.looseObject({
      AmbientSensErr: z.boolean().optional(),
    }).optional(),
  }).default({}),
  RemoteZoneInfo: z.array(ZoneInfoSchema).default([]),
})

export type StatusTree = z.infer<typeof StatusTreeSchema>

/** REST: GET /api/v0/client/ac-systems/status/latest */
export const StatusResponseSchema = z.looseObject({
  isOnline: z.boolean().default(false),
  lastKnownState: StatusTreeSchema,
})

/**
 * The wire shape of the same response: `lastKnownState` is `null` for a system that no longer
 * reports (e.g. a replaced controller still linked to the account). Only NeoRest sees this; it
 * turns `null` into NeoNoStatusError, so everything downstream keeps StatusResponseSchema's
 * non-null tree.
 */
export const RawStatusResponseSchema = StatusResponseSchema.extend({
  lastKnownState: StatusTreeSchema.nullable(),
})

/** MQTT full-status — same tree, nested under `event`, `lastKnownState`, or at the root. */
export const FullStatusPushSchema = z.preprocess((val) => {
  if (typeof val !== 'object' || val === null)
    return val
  const obj = val as Record<string, unknown>
  if (typeof obj.event === 'object' && obj.event !== null)
    return obj
  if (typeof obj.lastKnownState === 'object' && obj.lastKnownState !== null)
    return { event: obj.lastKnownState, wcFirmware: obj.wcFirmware }
  return { event: obj, wcFirmware: obj.wcFirmware }
}, z.looseObject({
  event: StatusTreeSchema,
  wcFirmware: identifier,
}))

/** MQTT status-change — a flat delta of dotted/bracketed paths, nested under `event` or at the root. */
export const StatusChangeSchema = z.preprocess((val) => {
  if (typeof val !== 'object' || val === null)
    return val
  const obj = val as Record<string, unknown>
  if (typeof obj.event === 'object' && obj.event !== null)
    return obj
  return { event: obj, wcFirmware: obj.wcFirmware }
}, z.looseObject({
  event: z.record(z.string(), z.unknown()),
  wcFirmware: identifier,
}))

/**
 * Single source of truth for MQTT delta validation and consumed-ancestor detection: derived
 * directly by walking `StatusTreeSchema`, so REST snapshot schemas and MQTT status-change
 * deltas can never drift in which paths are consumed or how each leaf is validated.
 *
 * Bracketed array-of-object paths (`RemoteZoneInfo[]`, `AirconSystem.Peripherals[]`,
 * `AirconSystem.Sensors[]`) collapse to `[]` to match `normalizeDeltaPath()`. Wrapper layers
 * (`optional` / `default`) are unwrapped at each leaf so optional snapshot fields still reject
 * `undefined` and `null` on MQTT deltas (while `numeric` keeps its documented absent-numeric
 * sentinel preprocessing across both REST and MQTT).
 */
function unwrapOptionalOrDefault(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault)
    return unwrapOptionalOrDefault(schema.unwrap() as z.ZodType)
  return schema
}

function collectConsumedLeaves(
  schema: z.ZodType,
  prefix: string,
  out: Record<string, z.ZodType>,
): void {
  const inner = unwrapOptionalOrDefault(schema)

  if (inner instanceof z.ZodObject) {
    for (const [key, child] of Object.entries(inner.shape as Record<string, z.ZodType>)) {
      const next = prefix
        ? `${prefix}.${key}`
        : key
      collectConsumedLeaves(child, next, out)
    }
    return
  }

  if (inner instanceof z.ZodArray) {
    const element = unwrapOptionalOrDefault(inner.element as z.ZodType)
    if (element instanceof z.ZodObject) {
      collectConsumedLeaves(element, `${prefix}[]`, out)
      return
    }
  }

  out[prefix] = inner
}

const ALLOWED_DELTA_PATHS: Record<string, z.ZodType> = {}
collectConsumedLeaves(StatusTreeSchema, '', ALLOWED_DELTA_PATHS)

type UnwrapSchema<T>
  = T extends z.ZodOptional<infer Inner>
    ? UnwrapSchema<Inner>
    : T extends z.ZodDefault<infer Inner>
      ? UnwrapSchema<Inner>
      : T

type ShapeLeafPaths<T, Index extends string | number>
  = UnwrapSchema<T> extends z.ZodObject<infer Shape>
    ? {
        [K in keyof Shape & string]:
        UnwrapSchema<Shape[K]> extends z.ZodObject<infer _Child>
          ? `${K}.${ShapeLeafPaths<Shape[K], Index>}`
          : UnwrapSchema<Shape[K]> extends z.ZodArray<infer El>
            ? UnwrapSchema<El> extends z.ZodObject<infer _ElChild>
              ? `${K}[${Index}].${ShapeLeafPaths<El, Index>}`
              : K
            : K
      }[keyof Shape & string]
    : never

type SchemaPathValue<S, P extends string>
  = UnwrapSchema<S> extends z.ZodObject<infer Shape>
    ? P extends `${infer Head}[${number}].${infer Rest}`
      ? Head extends keyof Shape
        ? UnwrapSchema<Shape[Head]> extends z.ZodArray<infer El>
          ? SchemaPathValue<El, Rest>
          : never
        : never
      : P extends `${infer Head}.${infer Rest}`
        ? Head extends keyof Shape
          ? SchemaPathValue<Shape[Head], Rest>
          : never
        : P extends keyof Shape
          ? Shape[P] extends z.ZodType
            ? Exclude<z.infer<Shape[P]>, undefined>
            : never
          : never
    : never

/** Bracket-normalized consumed leaf path keys derived from `StatusTreeSchema`. */
export type NormalizedConsumedPath = ShapeLeafPaths<typeof StatusTreeSchema, ''>

/** Concrete consumed leaf paths (with numeric array indices) derived from `StatusTreeSchema`. */
export type ConsumedLeafPath = ShapeLeafPaths<typeof StatusTreeSchema, number>

/** Consumed fields on an element of `RemoteZoneInfo`. */
export type ZoneField = ShapeLeafPaths<typeof ZoneInfoSchema, number>

/** Consumed fields on an element of `AirconSystem.Peripherals`. */
export type PeripheralField = ShapeLeafPaths<typeof PeripheralSchema, number>

/** Consumed fields on an element of `AirconSystem.Sensors`. */
export type BusSensorField = ShapeLeafPaths<typeof BusSensorSchema, number>

/** Consumed container paths read directly by capability/sensor resolvers. */
export type ConsumedSubtreePath
  = | 'NV_Limits.UserSetpoint_oC'
    | 'UserAirconSettings.ModeSupport'
    | 'AirconSystem.Peripherals'
    | 'AirconSystem.Sensors'
    | 'RemoteZoneInfo'

/** Every path the plugin is allowed to read from `NeoState`. Unconsumed or misspelled paths fail typecheck. */
export type ConsumedPath = ConsumedLeafPath | ConsumedSubtreePath

/** Resolved non-undefined runtime value type for a consumed path `P`. */
export type ConsumedPathValue<P extends ConsumedPath> = SchemaPathValue<typeof StatusTreeSchema, P>

/**
 * Typed catalog of all static consumed paths and consumed subtrees. Every value is verified
 * at compile time against `ConsumedPath` derived from `StatusTreeSchema`.
 */
export const NEO_PATHS = {
  user: {
    isOn: 'UserAirconSettings.isOn',
    mode: 'UserAirconSettings.Mode',
    fanMode: 'UserAirconSettings.FanMode',
    awayMode: 'UserAirconSettings.AwayMode',
    quietMode: 'UserAirconSettings.QuietMode',
    enabledZones: 'UserAirconSettings.EnabledZones',
    coolSetpoint: 'UserAirconSettings.TemperatureSetpoint_Cool_oC',
    heatSetpoint: 'UserAirconSettings.TemperatureSetpoint_Heat_oC',
    zoneVariance: 'UserAirconSettings.ZoneTemperatureSetpointVariance_oC',
    afterHoursEnabled: 'UserAirconSettings.AfterHours.Enabled',
    afterHoursDuration: 'UserAirconSettings.AfterHours.Duration',
    turboSupported: 'UserAirconSettings.TurboMode.Supported',
    turboEnabled: 'UserAirconSettings.TurboMode.Enabled',
    vftSupported: 'UserAirconSettings.VFT.Supported',
    quietModeEnabled: 'UserAirconSettings.QuietModeEnabled',
    modeSupport: 'UserAirconSettings.ModeSupport',
    modeSupportCool: 'UserAirconSettings.ModeSupport.Cool',
    modeSupportHeat: 'UserAirconSettings.ModeSupport.Heat',
    modeSupportAuto: 'UserAirconSettings.ModeSupport.Auto',
    modeSupportFan: 'UserAirconSettings.ModeSupport.Fan',
    modeSupportDry: 'UserAirconSettings.ModeSupport.Dry',
  },
  system: {
    masterWcModel: 'AirconSystem.MasterWCModel',
    indoorModelNumber: 'AirconSystem.IndoorUnit.NV_ModelNumber',
    supportedFanModes: 'AirconSystem.IndoorUnit.NV_SupportedFanModes',
    autoFanEnabled: 'AirconSystem.IndoorUnit.NV_AutoFanEnabled',
    outdoorFamily: 'AirconSystem.OutdoorUnit.Family',
    outdoorCapacityKw: 'AirconSystem.OutdoorUnit.Capacity_kW',
    peripherals: 'AirconSystem.Peripherals',
    sensors: 'AirconSystem.Sensors',
  },
  alerts: {
    cleanFilter: 'Alerts.CleanFilter',
  },
  limits: {
    userSetpoint: 'NV_Limits.UserSetpoint_oC',
    coolMin: 'NV_Limits.UserSetpoint_oC.setCool_Min',
    coolMax: 'NV_Limits.UserSetpoint_oC.setCool_Max',
    heatMin: 'NV_Limits.UserSetpoint_oC.setHeat_Min',
    heatMax: 'NV_Limits.UserSetpoint_oC.setHeat_Max',
    varianceAboveMasterCool: 'NV_Limits.UserSetpoint_oC.VarianceAboveMasterCool',
    varianceBelowMasterCool: 'NV_Limits.UserSetpoint_oC.VarianceBelowMasterCool',
    varianceAboveMasterHeat: 'NV_Limits.UserSetpoint_oC.VarianceAboveMasterHeat',
    varianceBelowMasterHeat: 'NV_Limits.UserSetpoint_oC.VarianceBelowMasterHeat',
  },
  master: {
    liveTemp: 'MasterInfo.LiveTemp_oC',
    liveHumidity: 'MasterInfo.LiveHumidity_pc',
    liveOutdoorTemp: 'MasterInfo.LiveOutdoorTemp_oC',
  },
  live: {
    compressorMode: 'LiveAircon.CompressorMode',
    amRunningFan: 'LiveAircon.AmRunningFan',
    outdoorAmbientSensErr: 'LiveAircon.OutdoorUnit.AmbientSensErr',
  },
  zones: 'RemoteZoneInfo',
} as const satisfies Record<string, ConsumedPath | Record<string, ConsumedPath>>

function assertNonNegativeInt(index: number, label: string): void {
  if (!Number.isInteger(index) || index < 0)
    throw new RangeError(`${label} must be a non-negative integer, got ${index}`)
}

export function zonePath<F extends ZoneField>(zoneIndex: number, field: F): `RemoteZoneInfo[${number}].${F}` {
  assertNonNegativeInt(zoneIndex, 'zoneIndex')
  return `RemoteZoneInfo[${zoneIndex}].${field}`
}

export function peripheralPath<F extends PeripheralField>(index: number, field: F): `AirconSystem.Peripherals[${number}].${F}` {
  assertNonNegativeInt(index, 'peripheralIndex')
  return `AirconSystem.Peripherals[${index}].${field}`
}

export function busSensorPath<F extends BusSensorField>(index: number, field: F): `AirconSystem.Sensors[${number}].${F}` {
  assertNonNegativeInt(index, 'sensorIndex')
  return `AirconSystem.Sensors[${index}].${field}`
}

export type DeltaValidation
  = | { ok: true, value: unknown }
    /**
     * Path isn't one this plugin reads. Live broker capture (see state.ts applyDelta) shows
     * the cloud routinely bundles fields we don't consume (e.g. ZonePosition, OutdoorUnit.
     * RoomTemp) alongside ones we do in the same broadcast — this is normal traffic, not a
     * malformed message, so the caller must not treat it as a reason to reject the delta.
     */
    | { ok: false, kind: 'unknown-path', reason: string }
    /** Path is allowlisted but the value doesn't fit its expected type — a real problem. */
    | { ok: false, kind: 'invalid-value', reason: string }

/** Readonly list of every normalized leaf path registered in `StatusTreeSchema`. */
export const CONSUMED_LEAF_PATHS: readonly NormalizedConsumedPath[] = Object.freeze(
  Object.keys(ALLOWED_DELTA_PATHS) as NormalizedConsumedPath[],
)

/**
 * True when `path` (after bracket-index normalization) is a strict ancestor of at least one
 * consumed path derived from `StatusTreeSchema`. That is, an allowlisted path starts with the
 * normalized `path` immediately followed by `.` or `[`.
 *
 * Used by `NeoMqtt.handleMessage()` to distinguish an ignored object-valued entry on an
 * unread subtree (e.g. `NV_Schedule.Events`, which can be ignored quietly at debug level)
 * from one that wraps consumed leaves (e.g. `UserAirconSettings.AfterHours`, which requires
 * a REST resync so those nested leaves do not remain stale).
 */
export function isConsumedAncestorPath(path: string): boolean {
  const normalized = normalizeDeltaPath(path)
  if (!normalized)
    return false
  return CONSUMED_LEAF_PATHS.some((allowed) => {
    if (!allowed.startsWith(normalized) || allowed.length <= normalized.length)
      return false
    const nextChar = allowed[normalized.length]
    return nextChar === '.' || nextChar === '['
  })
}

/**
 * Validate a single status-change path/value pair against the allowlist above. Returns the
 * parsed (possibly coerced) value on success so the caller writes what was actually
 * validated, not the raw wire value.
 */
export function validateDeltaValue(path: string, value: unknown): DeltaValidation {
  const schema = ALLOWED_DELTA_PATHS[normalizeDeltaPath(path)]
  if (!schema)
    return { ok: false, kind: 'unknown-path', reason: 'not a path this plugin reads' }

  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    return {
      ok: false,
      kind: 'invalid-value',
      reason: parsed.error.issues.map(issue => issue.message).join('; '),
    }
  }

  return { ok: true, value: parsed.data }
}

/**
 * GET /api/v0/messaging/connection/details.
 * Handles PascalCase, camelCase, lowercase, and optional `RTCDetails` envelope wrapper.
 */
export const ConnectionDetailsSchema = z.preprocess((val) => {
  if (typeof val !== 'object' || val === null)
    return val

  const obj = val as Record<string, unknown>
  const candidate = (typeof obj.RTCDetails === 'object' && obj.RTCDetails !== null)
    ? obj.RTCDetails as Record<string, unknown>
    : (typeof obj.rtcDetails === 'object' && obj.rtcDetails !== null)
        ? obj.rtcDetails as Record<string, unknown>
        : obj

  const endpoint = candidate.Endpoint ?? candidate.endpoint ?? candidate.endPoint ?? candidate.host ?? candidate.server
  const port = candidate.Port ?? candidate.port ?? 8883
  const protocol = candidate.Protocol ?? candidate.protocol ?? candidate.scheme ?? 'TLS'
  const userId = candidate.UserId ?? candidate.userId ?? candidate.user_id ?? candidate.username

  return {
    Endpoint: endpoint === undefined || endpoint === null
      ? undefined
      : String(endpoint).trim(),
    Port: port,
    Protocol: protocol === undefined || protocol === null
      ? 'TLS'
      : String(protocol).trim(),
    UserId: userId === undefined || userId === null
      ? undefined
      : String(userId).trim(),
  }
}, z.looseObject({
  Endpoint: z.string().min(1),
  Port: z.coerce.number().int().positive().default(8883),
  Protocol: z.string().min(1).default('TLS'),
  UserId: z.string().min(1),
}))

export const AcSystemsSchema = z.looseObject({
  _embedded: z.object({
    'ac-system': z.array(z.looseObject({
      serial: z.string(),
      id: z.string().optional(),
      type: z.string().optional(),
      description: z.string().optional(),
    })),
  }),
})

export const DeviceCodeSchema = z.looseObject({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  verification_uri_complete: z.string().optional(),
  interval: z.number().int().positive().default(5),
  expires_in: z.number().int().positive().default(1800),
})

/** Refresh does NOT return a new refresh_token, so it is optional. */
export const TokenSchema = z.looseObject({
  access_token: z.string(),
  token_type: z.string().optional(),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().optional(),
})

export const AccountSchema = z.looseObject({
  id: z.string().optional(),
  email: z.string().optional(),
  fullName: z.string().optional(),
})

export const CommandResponseSchema = z.looseObject({
  type: z.string(),
  correlationId: z.string().optional(),
  value: z.unknown().optional(),
})
