import type { ConsumedPath, ConsumedPathValue } from '../src/neo/schemas.js'
import { readFileSync } from 'node:fs'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { getPath, setPath } from '../src/neo/paths.js'
import {
  AcSystemsSchema,
  busSensorPath,
  CommandResponseSchema,
  ConnectionDetailsSchema,
  CONSUMED_LEAF_PATHS,
  DeviceCodeSchema,
  FullStatusPushSchema,
  isConsumedAncestorPath,
  NEO_PATHS,
  peripheralPath,
  StatusChangeSchema,
  StatusResponseSchema,
  TokenSchema,
  validateDeltaValue,
  zonePath,
} from '../src/neo/schemas.js'

const fixture = (n: string) => JSON.parse(readFileSync(`test/fixtures/${n}.json`, 'utf8'))

describe('neo schemas', () => {
  it('parses a REST status response', () => {
    const parsed = StatusResponseSchema.parse(fixture('rest-status'))
    expect(parsed.isOnline).toBe(true)
    expect(parsed.lastKnownState.UserAirconSettings.Mode).toBeTypeOf('string')
    expect(Array.isArray(parsed.lastKnownState.RemoteZoneInfo)).toBe(true)
  })

  it('unwraps the MQTT full-status envelope', () => {
    const parsed = FullStatusPushSchema.parse(fixture('full-status'))
    expect(parsed.event.UserAirconSettings).toBeDefined()
  })

  it('parses a status-change delta as flat dotted keys', () => {
    const parsed = StatusChangeSchema.parse(fixture('status-change'))
    expect(parsed.event['UserAirconSettings.TemperatureSetpoint_Cool_oC']).toBe(22.5)
    expect(parsed.event.type).toBe('status-change-broadcast')
  })

  it('coerces NV_Limits.UserSetpoint_oC fields from string to number', () => {
    const raw = fixture('rest-status')
    raw.lastKnownState.NV_Limits.UserSetpoint_oC.setCool_Max = '30'
    raw.lastKnownState.NV_Limits.UserSetpoint_oC.VarianceAboveMasterCool = '2'

    const parsed = StatusResponseSchema.parse(raw)
    const limits = parsed.lastKnownState.NV_Limits!.UserSetpoint_oC!
    expect(limits.setCool_Max).toBe(30)
    expect(limits.VarianceAboveMasterCool).toBe(2)
  })

  it('parses a status response with NV_Limits entirely absent', () => {
    const raw = fixture('rest-status')
    delete raw.lastKnownState.NV_Limits

    const parsed = StatusResponseSchema.parse(raw)
    expect(parsed.lastKnownState.NV_Limits).toBeUndefined()
  })

  it('coerces connection detail Port from string to number', () => {
    const parsed = ConnectionDetailsSchema.parse(fixture('connection-details'))
    expect(parsed.Port).toBe(8883)
    expect(parsed.Endpoint).toBe('203.0.113.10')
  })

  it('parses the systems list', () => {
    const parsed = AcSystemsSchema.parse(fixture('ac-systems'))
    expect(parsed._embedded['ac-system'][0].serial).toBe('neo000000')
  })

  it('accepts numeric wcFirmware envelope metadata as a string on push payloads', () => {
    const full = {
      ...fixture('full-status'),
      wcFirmware: 2,
    }
    expect(FullStatusPushSchema.parse(full).wcFirmware).toBe('2')

    const delta = {
      ...fixture('status-change'),
      wcFirmware: 42,
    }
    expect(StatusChangeSchema.parse(delta).wcFirmware).toBe('42')
  })

  it('tolerates unknown extra fields', () => {
    const raw = fixture('connection-details')
    raw.SomeNewFieldActronAdded = 'whatever'
    expect(() => ConnectionDetailsSchema.parse(raw)).not.toThrow()
  })

  it('fails with a path when a consumed field is missing', () => {
    const raw = fixture('rest-status')
    delete raw.lastKnownState.UserAirconSettings
    expect(() => StatusResponseSchema.parse(raw)).toThrow(/UserAirconSettings/)
  })

  it('parses a device code response', () => {
    expect(DeviceCodeSchema.parse({
      device_code: 'd',
      user_code: 'ABCD-EFGH',
      verification_uri: 'https://x/connect',
      verification_uri_complete: 'https://x/connect?userCode=ABCD-EFGH',
      interval: 5,
      expires_in: 1800,
    }).user_code).toBe('ABCD-EFGH')
  })

  it('parses a token response without a refresh token', () => {
    const t = TokenSchema.parse({ access_token: 'a', token_type: 'bearer', expires_in: 259199 })
    expect(t.refresh_token).toBeUndefined()
  })

  it('recognises a command ack', () => {
    expect(CommandResponseSchema.parse({ type: 'ack', correlationId: 'x', value: {} }).type).toBe('ack')
  })

  it('parses AirconSystem model/capability identity fields (owner\'s real fixture)', () => {
    const parsed = StatusResponseSchema.parse(fixture('rest-status'))
    const system = parsed.lastKnownState.AirconSystem
    expect(system.MasterWCModel).toBe('NTW-1000')
    expect(system.IndoorUnit?.NV_ModelNumber).toBe('EVA150S')
    expect(system.IndoorUnit?.NV_SupportedFanModes).toBe(3)
    expect(system.IndoorUnit?.NV_AutoFanEnabled).toBe(false)
    expect(system.OutdoorUnit?.Family).toBe('Fixed Speed: Classic')
    expect(system.OutdoorUnit?.Capacity_kW).toBe(15)
  })

  it('defaults AirconSystem to an empty object when entirely absent', () => {
    const raw = fixture('rest-status')
    delete raw.lastKnownState.AirconSystem
    const parsed = StatusResponseSchema.parse(raw)
    expect(parsed.lastKnownState.AirconSystem).toEqual({})
  })

  it('coerces AirconSystem numeric fields from string to number', () => {
    const raw = fixture('rest-status')
    raw.lastKnownState.AirconSystem.IndoorUnit.NV_SupportedFanModes = '7'
    raw.lastKnownState.AirconSystem.OutdoorUnit.Capacity_kW = '18'
    const parsed = StatusResponseSchema.parse(raw)
    expect(parsed.lastKnownState.AirconSystem.IndoorUnit?.NV_SupportedFanModes).toBe(7)
    expect(parsed.lastKnownState.AirconSystem.OutdoorUnit?.Capacity_kW).toBe(18)
  })
})

/**
 * The cloud uses "NA" for an absent numeric — the real fixture contains 64 of them, four at
 * AirconSystem.Peripherals[N].RSSI.Remote, the immediate sibling of the coerced RSSI.Local.
 * z.coerce.number() cannot parse "NA", so one of these on a coerced field would fail the
 * WHOLE status parse (freezing every accessory on stale state), while null/"" silently
 * coerced to 0.
 */
describe('absent-numeric sentinels on coerced fields', () => {
  const COERCED_PATHS = [
    // The live-reading fields, most likely to go absent when a sensor drops out.
    'RemoteZoneInfo[0].LiveTemp_oC',
    'RemoteZoneInfo[0].LiveHumidity_pc',
    'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC',
    'MasterInfo.LiveTemp_oC',
    'MasterInfo.LiveHumidity_pc',
    'UserAirconSettings.TemperatureSetpoint_Cool_oC',
    'AirconSystem.Peripherals[0].RemainingBatteryCapacity_pc',
    'AirconSystem.Peripherals[0].RSSI.Local',
    'AirconSystem.IndoorUnit.NV_SupportedFanModes',
    'AirconSystem.OutdoorUnit.Capacity_kW',
    'MasterInfo.LiveOutdoorTemp_oC',
    'NV_Limits.UserSetpoint_oC.setCool_Max',
    'UserAirconSettings.AfterHours.Duration',
  ]

  for (const path of COERCED_PATHS) {
    for (const sentinel of ['NA', null, '']) {
      it(`treats ${JSON.stringify(sentinel)} at ${path} as absent, without failing the status parse`, () => {
        const raw = fixture('rest-status')
        expect(setPath(raw.lastKnownState, path, sentinel)).toBe(true)

        const parsed = StatusResponseSchema.parse(raw)

        expect(getPath(parsed.lastKnownState, path)).toBeUndefined()
      })
    }
  }

  it('treats a sentinel on an optional field the fixture omits as absent too (MinCoolSetpoint)', () => {
    const raw = fixture('rest-status')
    raw.lastKnownState.RemoteZoneInfo[0].MinCoolSetpoint = 'NA'
    const parsed = StatusResponseSchema.parse(raw)
    expect(parsed.lastKnownState.RemoteZoneInfo[0].MinCoolSetpoint).toBeUndefined()
  })

  it('still coerces genuine string digits (the documented behaviour these sentinels sit alongside)', () => {
    const raw = fixture('rest-status')
    setPath(raw.lastKnownState, 'MasterInfo.LiveOutdoorTemp_oC', '21.5')
    expect(StatusResponseSchema.parse(raw).lastKnownState.MasterInfo.LiveOutdoorTemp_oC).toBe(21.5)
  })

  it('accepts the same sentinels on a status-change delta rather than rejecting the whole delta', () => {
    expect(validateDeltaValue('AirconSystem.Peripherals[0].RSSI.Local', 'NA')).toEqual({ ok: true, value: undefined })
    expect(validateDeltaValue('RemoteZoneInfo[2].LiveTemp_oC', 'NA')).toEqual({ ok: true, value: undefined })
    expect(validateDeltaValue('MasterInfo.LiveOutdoorTemp_oC', '19')).toEqual({ ok: true, value: 19 })
  })
})

describe('consumed-field REST/MQTT schema parity', () => {
  const IDENTIFIER_CASES: Array<{ path: string, sampleNumber: number }> = [
    { path: 'AirconSystem.MasterWCModel', sampleNumber: 1000 },
    { path: 'AirconSystem.IndoorUnit.NV_ModelNumber', sampleNumber: 561 },
    { path: 'AirconSystem.OutdoorUnit.Family', sampleNumber: 7 },
    { path: 'AirconSystem.Peripherals[0].SerialNumber', sampleNumber: 12345 },
    { path: 'AirconSystem.Sensors[0].Designator', sampleNumber: 1 },
    { path: 'RemoteZoneInfo[0].NV_Title', sampleNumber: 101 },
  ]

  for (const { path, sampleNumber } of IDENTIFIER_CASES) {
    it(`accepts strings and stringifies finite numbers identically across REST and MQTT for ${path}`, () => {
      const raw = fixture('rest-status')
      expect(setPath(raw.lastKnownState, path, sampleNumber)).toBe(true)
      const parsed = StatusResponseSchema.parse(raw)
      expect(getPath(parsed.lastKnownState, path)).toBe(String(sampleNumber))

      expect(validateDeltaValue(path, sampleNumber)).toEqual({
        ok: true,
        value: String(sampleNumber),
      })
      expect(validateDeltaValue(path, 'valid-label')).toEqual({ ok: true, value: 'valid-label' })
    })

    it(`rejects null, booleans, and objects identically across REST and MQTT for ${path} (never coerces null to "null")`, () => {
      for (const bad of [
        null,
        true,
        { nested: 1 },
      ]) {
        const raw = fixture('rest-status')
        expect(setPath(raw.lastKnownState, path, bad)).toBe(true)
        expect(() => StatusResponseSchema.parse(raw)).toThrow()

        const delta = validateDeltaValue(path, bad)
        expect(delta.ok).toBe(false)
        if (!delta.ok)
          expect(delta.kind).toBe('invalid-value')
      }
    })
  }

  const STRICT_STRING_PATHS = [
    'UserAirconSettings.Mode',
    'UserAirconSettings.FanMode',
    'LiveAircon.CompressorMode',
    'AirconSystem.Peripherals[0].ConnectionState',
  ]

  for (const path of STRICT_STRING_PATHS) {
    it(`rejects null and numeric values identically across REST and MQTT for strict string field ${path}`, () => {
      for (const bad of [null, 42, false]) {
        const raw = fixture('rest-status')
        expect(setPath(raw.lastKnownState, path, bad)).toBe(true)
        expect(() => StatusResponseSchema.parse(raw)).toThrow()

        const delta = validateDeltaValue(path, bad)
        expect(delta.ok).toBe(false)
        if (!delta.ok)
          expect(delta.kind).toBe('invalid-value')
      }
      expect(validateDeltaValue(path, 'Connected')).toEqual({ ok: true, value: 'Connected' })
    })
  }

  it('validates UserAirconSettings.ModeSupport leaf paths on MQTT deltas identically to REST snapshots', () => {
    for (const key of ['Cool', 'Heat', 'Auto', 'Fan', 'Dry']) {
      const path = `UserAirconSettings.ModeSupport.${key}`
      expect(validateDeltaValue(path, true)).toEqual({ ok: true, value: true })
      expect(validateDeltaValue(path, false)).toEqual({ ok: true, value: false })

      const bad = validateDeltaValue(path, 'true')
      expect(bad.ok).toBe(false)
      if (!bad.ok)
        expect(bad.kind).toBe('invalid-value')

      const badNull = validateDeltaValue(path, null)
      expect(badNull.ok).toBe(false)
      if (!badNull.ok)
        expect(badNull.kind).toBe('invalid-value')
    }
    expect(isConsumedAncestorPath('UserAirconSettings.ModeSupport')).toBe(true)
  })

  it('removes the three unread snapshot fields from validation while preserving unknown-field pass-through', () => {
    const unreadFields = [
      'MasterInfo.ControlAllZones',
      'LiveAircon.CompressorChasingTemperature',
      'LiveAircon.CompressorLiveTemperature',
    ]

    for (const path of unreadFields) {
      // Invalid/unexpected values on unread fields pass through REST parsing untouched.
      const raw = fixture('rest-status')
      if (path === 'MasterInfo.ControlAllZones')
        raw.lastKnownState.MasterInfo.ControlAllZones = 'not-a-boolean'
      else
        expect(setPath(raw.lastKnownState, path, 'not-a-number')).toBe(true)

      const parsed = StatusResponseSchema.parse(raw)
      expect(getPath(parsed.lastKnownState, path)).toBe(
        path === 'MasterInfo.ControlAllZones'
          ? 'not-a-boolean'
          : 'not-a-number',
      )

      // Unread fields are absent from the consumed registry and ignored quietly on MQTT deltas.
      expect(CONSUMED_LEAF_PATHS).not.toContain(path)
      const delta = validateDeltaValue(path, 22)
      expect(delta.ok).toBe(false)
      if (!delta.ok)
        expect(delta.kind).toBe('unknown-path')
    }
  })

  it('validates every registered consumed leaf path through validateDeltaValue with REST parity', () => {
    const parsed = StatusResponseSchema.parse(fixture('rest-status')).lastKnownState
    expect(CONSUMED_LEAF_PATHS.length).toBeGreaterThan(50)

    for (const normalizedPath of CONSUMED_LEAF_PATHS) {
      const concretePath = normalizedPath.replace(/\[\]/g, '[0]')
      const fixtureValue = getPath(parsed, concretePath)
      if (fixtureValue !== undefined) {
        const result = validateDeltaValue(concretePath, fixtureValue)
        expect(result, `${concretePath} should validate its own REST fixture value`).toEqual({
          ok: true,
          value: fixtureValue,
        })
      }
      else {
        // Optional fields omitted by the fixture (e.g. MinCoolSetpoint) are still recognized
        // as known paths rather than unknown-path.
        const probe = validateDeltaValue(concretePath, Symbol('invalid'))
        expect(probe.ok).toBe(false)
        if (!probe.ok)
          expect(probe.kind, `${concretePath} must be registered`).toBe('invalid-value')
      }
    }
  })

  it('validates RemoteZoneInfo[].Sensors deltas identically to REST snapshots', () => {
    const valid = {
      '25G00001': { NV_Kind: 'ZS: 999' },
    }
    expect(validateDeltaValue(zonePath(0, 'Sensors'), valid)).toEqual({ ok: true, value: valid })

    for (const bad of [
      null,
      'C1',
      {
        '25G00001': { NV_Kind: 123 },
      },
    ]) {
      const result = validateDeltaValue(zonePath(0, 'Sensors'), bad)
      expect(result.ok).toBe(false)
      if (!result.ok)
        expect(result.kind).toBe('invalid-value')
    }
  })

  it('exports typed path constants and bounded index path builders', () => {
    expect(NEO_PATHS.user.isOn).toBe('UserAirconSettings.isOn')
    expect(NEO_PATHS.user.modeSupportFan).toBe('UserAirconSettings.ModeSupport.Fan')
    expect(NEO_PATHS.master.liveOutdoorTemp).toBe('MasterInfo.LiveOutdoorTemp_oC')
    expect(NEO_PATHS.live.outdoorAmbientSensErr).toBe('LiveAircon.OutdoorUnit.AmbientSensErr')
    expect(NEO_PATHS.limits.userSetpoint).toBe('NV_Limits.UserSetpoint_oC')

    expect(zonePath(2, 'LiveTemp_oC')).toBe('RemoteZoneInfo[2].LiveTemp_oC')
    expect(peripheralPath(1, 'RSSI.Local')).toBe('AirconSystem.Peripherals[1].RSSI.Local')
    expect(busSensorPath(0, 'Detected')).toBe('AirconSystem.Sensors[0].Detected')

    expect(() => zonePath(-1, 'LiveTemp_oC')).toThrow(RangeError)
    expect(() => zonePath(1.5, 'LiveTemp_oC')).toThrow(RangeError)
    expect(() => peripheralPath(-1, 'SerialNumber')).toThrow(RangeError)
    expect(() => busSensorPath(Number.NaN, 'Designator')).toThrow(RangeError)

    // Compile-time guarantees: valid consumed paths typecheck and resolve exact value types,
    // while unconsumed or misspelled paths fail typecheck.
    const validStatic: ConsumedPath = NEO_PATHS.user.isOn
    const validZone: ConsumedPath = zonePath(0, 'LiveTemp_oC')
    expect(validStatic).toBe('UserAirconSettings.isOn')
    expect(validZone).toBe('RemoteZoneInfo[0].LiveTemp_oC')

    expectTypeOf<ConsumedPathValue<'UserAirconSettings.isOn'>>().toEqualTypeOf<boolean>()
    expectTypeOf<ConsumedPathValue<'UserAirconSettings.Mode'>>().toEqualTypeOf<string>()
    expectTypeOf<ConsumedPathValue<'UserAirconSettings.EnabledZones'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<ConsumedPathValue<`RemoteZoneInfo[${number}].LiveTemp_oC`>>().toEqualTypeOf<number>()

    // @ts-expect-error unconsumed field ZonePosition must not be assignable to ConsumedPath
    const _phantomZone: ConsumedPath = 'RemoteZoneInfo[0].ZonePosition'
    // @ts-expect-error removed unread field ControlAllZones must not be assignable to ConsumedPath
    const _unreadMaster: ConsumedPath = 'MasterInfo.ControlAllZones'
    // @ts-expect-error removed unread field CompressorLiveTemperature must not be assignable to ConsumedPath
    const _unreadLive: ConsumedPath = 'LiveAircon.CompressorLiveTemperature'
    // @ts-expect-error misspelled path must not be assignable to ConsumedPath
    const _typo: ConsumedPath = 'UserAirconSettings.isOnn'
    // @ts-expect-error unconsumed zone field must be rejected by zonePath()
    const _badZoneField = () => zonePath(0, 'ZonePosition')
    expect([
      _phantomZone,
      _unreadMaster,
      _unreadLive,
      _typo,
      _badZoneField,
    ]).toBeDefined()
  })

  it('classifies strict ancestors of consumed delta paths via isConsumedAncestorPath', () => {
    // True for ancestors of allowlisted leaves (including bracket-indexed parents)
    expect(isConsumedAncestorPath('UserAirconSettings.AfterHours')).toBe(true)
    expect(isConsumedAncestorPath('UserAirconSettings.ModeSupport')).toBe(true)
    expect(isConsumedAncestorPath('LiveAircon.OutdoorUnit')).toBe(true)
    expect(isConsumedAncestorPath('NV_Limits.UserSetpoint_oC')).toBe(true)
    expect(isConsumedAncestorPath('RemoteZoneInfo[0]')).toBe(true)
    expect(isConsumedAncestorPath('RemoteZoneInfo')).toBe(true)

    // False for unread subtrees
    expect(isConsumedAncestorPath('NV_Schedule')).toBe(false)
    expect(isConsumedAncestorPath('NV_Schedule.Events')).toBe(false)
    expect(isConsumedAncestorPath('SomeUnreadSubtree')).toBe(false)

    // False for an allowlisted leaf itself (not a strict ancestor)
    expect(isConsumedAncestorPath('UserAirconSettings.EnabledZones')).toBe(false)

    // False for a partial-segment prefix
    expect(isConsumedAncestorPath('UserAirconSettings.After')).toBe(false)
    expect(isConsumedAncestorPath('')).toBe(false)
  })
})

describe('envelope and connection detail schemas', () => {
  it('parses connection details with RTCDetails envelope and camelCase keys', () => {
    const wrapped = {
      RTCDetails: {
        endpoint: 'broker.example.com',
        port: '8883',
        protocol: 'ssl',
        userId: 'user-123',
      },
    }
    const parsed = ConnectionDetailsSchema.parse(wrapped)
    expect(parsed.Endpoint).toBe('broker.example.com')
    expect(parsed.Port).toBe(8883)
    expect(parsed.Protocol).toBe('ssl')
    expect(parsed.UserId).toBe('user-123')
  })

  it('parses connection details with defaults for missing optional port and protocol', () => {
    const minimal = {
      endpoint: 'broker.minimal.com',
      userId: 'user-min',
    }
    const parsed = ConnectionDetailsSchema.parse(minimal)
    expect(parsed.Endpoint).toBe('broker.minimal.com')
    expect(parsed.Port).toBe(8883)
    expect(parsed.Protocol).toBe('TLS')
    expect(parsed.UserId).toBe('user-min')
  })

  it('fails validation when UserId is missing from connection details', () => {
    const missingUser = {
      endpoint: 'broker.minimal.com',
    }
    expect(() => ConnectionDetailsSchema.parse(missingUser)).toThrow(/UserId/)
  })

  it('unwraps full-status when payload is nested under lastKnownState or provided directly', () => {
    const raw = fixture('rest-status')
    const parsedLastKnown = FullStatusPushSchema.parse(raw)
    expect(parsedLastKnown.event.UserAirconSettings).toBeDefined()

    const parsedDirect = FullStatusPushSchema.parse(raw.lastKnownState)
    expect(parsedDirect.event.UserAirconSettings).toBeDefined()
  })

  it('unwraps status-change when deltas are at root of payload', () => {
    const directDeltas = {
      'UserAirconSettings.isOn': true,
      'RemoteZoneInfo[0].ZonePosition': 100,
    }
    const parsed = StatusChangeSchema.parse(directDeltas)
    expect(parsed.event['UserAirconSettings.isOn']).toBe(true)
  })
})
