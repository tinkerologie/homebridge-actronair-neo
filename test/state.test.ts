import { readFileSync } from 'node:fs'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { NEO_PATHS, StatusResponseSchema, zonePath } from '../src/neo/schemas.js'
import { NeoState } from '../src/neo/state.js'

function tree() {
  return StatusResponseSchema.parse(JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8'))).lastKnownState
}

describe('neoState', () => {
  it('starts empty and reports not ready', () => {
    expect(new NeoState().ready).toBe(false)
  })

  it('becomes ready after replace and exposes values by path', () => {
    const s = new NeoState()
    s.replace(tree())
    expect(s.ready).toBe(true)
    expect(s.get('UserAirconSettings.Mode')).toBeTypeOf('string')
  })

  describe('an optional subtree appearing or disappearing', () => {
    // diffPaths can't recurse into `undefined`, so it used to report only the parent path.
    // Every accessory watches leaf paths (Alerts.CleanFilter, LiveAircon.OutdoorUnit
    // .AmbientSensErr, UserAirconSettings.AfterHours.Enabled), so they all silently missed the
    // change and stayed on their previous value.
    it('reports the leaf paths beneath it, not just the parent', () => {
      const s = new NeoState()
      const without = tree() as Record<string, unknown>
      delete without.Alerts
      s.replace(without as never)
      let seen = new Set<string>()
      s.onChange((paths) => {
        seen = paths
      })

      const withAlerts = tree() as Record<string, unknown>
      withAlerts.Alerts = { CleanFilter: true, Defrosting: false }
      s.replace(withAlerts as never)

      expect(seen).toContain('Alerts.CleanFilter')
      expect(seen).toContain('Alerts')
    })

    it('reports them on the way out too, so a watcher is told the value is gone', () => {
      const s = new NeoState()
      const withUnit = tree() as Record<string, unknown>
      withUnit.LiveAircon = {
        ...(withUnit.LiveAircon as object),
        OutdoorUnit: { AmbientSensErr: true },
      }
      s.replace(withUnit as never)
      let seen = new Set<string>()
      s.onChange((paths) => {
        seen = paths
      })

      const withoutUnit = tree() as Record<string, unknown>
      const liveAircon = { ...(withUnit.LiveAircon as Record<string, unknown>) }
      delete liveAircon.OutdoorUnit
      withoutUnit.LiveAircon = liveAircon
      s.replace(withoutUnit as never)

      expect(seen).toContain('LiveAircon.OutdoorUnit.AmbientSensErr')
    })

    it('still reports a plain scalar change as just that path', () => {
      const s = new NeoState()
      s.replace(tree())
      let seen = new Set<string>()
      s.onChange((paths) => {
        seen = paths
      })

      const next = tree()
      next.UserAirconSettings.Mode = 'FAN'
      s.replace(next)

      expect([...seen]).toEqual(['UserAirconSettings.Mode'])
    })
  })

  it('applies a dotted delta and notifies listeners with changed paths', () => {
    const s = new NeoState()
    s.replace(tree())
    const seen: Array<Set<string>> = []
    s.onChange(paths => seen.push(paths))

    const applied = s.applyDelta({
      'type': 'status-change-broadcast',
      'UserAirconSettings.TemperatureSetpoint_Cool_oC': 24,
    })

    expect(applied.ok).toBe(true)
    expect(applied.rejected).toHaveLength(0)
    expect(s.get('UserAirconSettings.TemperatureSetpoint_Cool_oC')).toBe(24)
    expect(seen).toHaveLength(1)
    expect(seen[0].has('UserAirconSettings.TemperatureSetpoint_Cool_oC')).toBe(true)
  })

  it('ignores the type key and does not notify when nothing changed', () => {
    const s = new NeoState()
    s.replace(tree())
    const current = s.get<number>('UserAirconSettings.TemperatureSetpoint_Cool_oC')
    const listener = vi.fn()
    s.onChange(listener)

    s.applyDelta({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': current })
    expect(listener).not.toHaveBeenCalled()
  })

  // Fix round 1: live broker capture shows real status-change broadcasts routinely bundle
  // fields this plugin doesn't consume (damper position, outdoor room temp, ...) alongside
  // ones it does, in the SAME message. An unknown path is normal cloud traffic, not a
  // malformed message — it must be skipped and reported separately, not treated as a reason
  // to reject the whole delta (that was round 0's bug: it made MQTT reject nearly every
  // broadcast and resync from REST on almost every message).
  it('ignores an unrecognized path without rejecting the delta or triggering a resync signal', () => {
    const s = new NeoState()
    s.replace(tree())
    const result = s.applyDelta({ 'NoSuchSection.Whatever': 1 })
    expect(result.ok).toBe(true)
    expect(result.rejected).toHaveLength(0)
    expect(result.ignored).toEqual(['NoSuchSection.Whatever'])
  })

  it('applies a verbatim captured broadcast: writes the known field, ignores the unknown ones', () => {
    const s = new NeoState()
    s.replace(tree())
    const seen: Array<Set<string>> = []
    s.onChange(paths => seen.push(paths))

    // Captured from the live broker after toggling a zone.
    const result = s.applyDelta({
      'type': 'status-change-broadcast',
      'RemoteZoneInfo[1].ZonePosition': 5, // damper position — not read anywhere
      'LiveAircon.OutdoorUnit.RoomTemp': 23.8, // not read anywhere
      'MasterInfo.LiveHumidity_pc': 53.8, // read by master.ts / outdoorTemp.ts's WATCHED table
    })

    expect(result.ok).toBe(true)
    expect(result.rejected).toHaveLength(0)
    expect(result.ignored.sort()).toEqual(['LiveAircon.OutdoorUnit.RoomTemp', 'RemoteZoneInfo[1].ZonePosition'])
    expect(s.get('MasterInfo.LiveHumidity_pc')).toBe(53.8)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual(new Set(['MasterInfo.LiveHumidity_pc']))
  })

  it('a delta of only unknown paths is a no-op: ok true, nothing written, no notification', () => {
    const s = new NeoState()
    s.replace(tree())
    const listener = vi.fn()
    s.onChange(listener)

    const result = s.applyDelta({
      'RemoteZoneInfo[1].ZonePosition': 5,
      'LiveAircon.OutdoorUnit.RoomTemp': 23.8,
    })

    expect(result.ok).toBe(true)
    expect(result.rejected).toHaveLength(0)
    expect(result.ignored).toHaveLength(2)
    expect(listener).not.toHaveBeenCalled()
  })

  it('rejects a wrong-typed value on a known path instead of storing it', () => {
    const s = new NeoState()
    s.replace(tree())
    const result = s.applyDelta({ 'UserAirconSettings.isOn': 'true' })
    expect(result.ok).toBe(false)
    expect(result.rejected).toHaveLength(1)
    expect(result.rejected[0].path).toBe('UserAirconSettings.isOn')
    // Unchanged: booleans are never coerced from strings (unlike the documented numeric
    // coercions), so the original value survives.
    expect(s.get('UserAirconSettings.isOn')).not.toBe('true')
  })

  it('applies bracket-index zone deltas', () => {
    const s = new NeoState()
    s.replace(tree())
    expect(s.applyDelta({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 19 }).ok).toBe(true)
    expect(s.get('RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC')).toBe(19)
  })

  // Contract: a KNOWN path with a bad value still rejects the whole delta atomically — this
  // is the case atomicity exists for, distinct from the "unknown path" case above. A partial
  // apply here could leave correlated HVAC fields inconsistent (mode from one snapshot,
  // setpoints from another).
  it('leaves the tree completely unchanged when a known path in the delta has an invalid value', () => {
    const s = new NeoState()
    s.replace(tree())
    const originalMode = s.get('UserAirconSettings.Mode')
    const seen: Array<Set<string>> = []
    s.onChange(paths => seen.push(paths))

    const applied = s.applyDelta({
      'UserAirconSettings.Mode': 'COOL',
      'UserAirconSettings.isOn': 'not-a-boolean',
    })

    expect(applied.ok).toBe(false)
    expect(applied.rejected.map(r => r.path)).toEqual(['UserAirconSettings.isOn'])
    expect(s.get('UserAirconSettings.Mode')).toBe(originalMode)
    expect(seen).toHaveLength(0)
  })

  // Regression guard: an unknown-looking prototype-pollution path is rejected by the
  // allowlist itself (it was never a path this plugin reads), so it never even reaches
  // setPath's UNSAFE_KEYS guard — belt and suspenders.
  it('treats a prototype-pollution path as unrecognized, never writes it', () => {
    const s = new NeoState()
    s.replace(tree())
    const result = s.applyDelta({ '__proto__.polluted': 'PWNED' })
    expect(result.ok).toBe(true)
    expect(result.ignored).toEqual(['__proto__.polluted'])
    expect((({}) as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('does not notify when a delta sets an array to a deep-equal array', () => {
    const s = new NeoState()
    s.replace(tree())
    const current = s.get<boolean[]>('UserAirconSettings.EnabledZones')
    const listener = vi.fn()
    s.onChange(listener)

    const applied = s.applyDelta({
      'UserAirconSettings.EnabledZones': [...current!],
    })
    expect(applied.ok).toBe(true)
    expect(listener).not.toHaveBeenCalled()
  })

  it('notifies when a delta sets an array to a genuinely different array', () => {
    const s = new NeoState()
    s.replace(tree())
    const current = s.get<boolean[]>('UserAirconSettings.EnabledZones')
    const changedArray = current!.map(v => !v)
    const seen: Array<Set<string>> = []
    s.onChange(paths => seen.push(paths))

    const applied = s.applyDelta({ 'UserAirconSettings.EnabledZones': changedArray })
    expect(applied.ok).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0].has('UserAirconSettings.EnabledZones')).toBe(true)
  })

  it('notifies remaining listeners even when one listener throws', () => {
    const s = new NeoState()
    s.replace(tree())
    const goodListener = vi.fn()
    s.onChange(() => {
      throw new Error('boom')
    })
    s.onChange(goodListener)

    s.applyDelta({ 'UserAirconSettings.Mode': 'COOL' })
    expect(goodListener).toHaveBeenCalledTimes(1)
  })

  it('reports changed sections on replace', () => {
    const s = new NeoState()
    s.replace(tree())
    const seen: Array<Set<string>> = []
    s.onChange(p => seen.push(p))

    const next = tree()
    next.UserAirconSettings.Mode = 'COOL'
    s.replace(next)

    expect(seen[0].has('UserAirconSettings.Mode')).toBe(true)
  })

  it('rejects null on identifier and string deltas for REST resync instead of coercing to "null"', () => {
    const s = new NeoState()
    s.replace(tree())
    const originalTitle = s.get<string>('RemoteZoneInfo[0].NV_Title')
    const originalModel = s.get<string>('AirconSystem.MasterWCModel')

    const r1 = s.applyDelta({ 'RemoteZoneInfo[0].NV_Title': null })
    expect(r1.ok).toBe(false)
    expect(r1.rejected.map(r => r.path)).toEqual(['RemoteZoneInfo[0].NV_Title'])
    expect(s.get('RemoteZoneInfo[0].NV_Title')).toBe(originalTitle)

    const r2 = s.applyDelta({ 'AirconSystem.MasterWCModel': null })
    expect(r2.ok).toBe(false)
    expect(r2.rejected.map(r => r.path)).toEqual(['AirconSystem.MasterWCModel'])
    expect(s.get('AirconSystem.MasterWCModel')).toBe(originalModel)

    const r3 = s.applyDelta({ 'AirconSystem.Peripherals[0].ConnectionState': null })
    expect(r3.ok).toBe(false)
    expect(r3.rejected.map(r => r.path)).toEqual(['AirconSystem.Peripherals[0].ConnectionState'])
  })

  it('applies live UserAirconSettings.ModeSupport leaf deltas and notifies listeners', () => {
    const s = new NeoState()
    s.replace(tree())
    const seen: Array<Set<string>> = []
    s.onChange(paths => seen.push(paths))

    const applied = s.applyDelta({ 'UserAirconSettings.ModeSupport.Fan': false })
    expect(applied.ok).toBe(true)
    expect(applied.rejected).toHaveLength(0)
    expect(applied.ignored).toHaveLength(0)
    expect(s.get('UserAirconSettings.ModeSupport.Fan')).toBe(false)
    expect(seen).toHaveLength(1)
    expect(seen[0].has('UserAirconSettings.ModeSupport.Fan')).toBe(true)
  })

  it('emits ModeSupport leaf paths when the optional ModeSupport subtree appears or disappears', () => {
    const s = new NeoState()
    const without = tree()
    delete without.UserAirconSettings.ModeSupport
    s.replace(without)

    let seen = new Set<string>()
    s.onChange((paths) => {
      seen = paths
    })

    const withModeSupport = tree()
    s.replace(withModeSupport)
    expect(seen).toContain('UserAirconSettings.ModeSupport.Cool')
    expect(seen).toContain('UserAirconSettings.ModeSupport.Fan')

    const removedAgain = tree()
    delete removedAgain.UserAirconSettings.ModeSupport
    s.replace(removedAgain)
    expect(seen).toContain('UserAirconSettings.ModeSupport.Cool')
    expect(seen).toContain('UserAirconSettings.ModeSupport.Dry')
  })

  it('reads typed consumed paths via read() and rejects phantom paths at compile time', () => {
    const s = new NeoState()
    expect(s.read(NEO_PATHS.user.isOn)).toBeUndefined()

    s.replace(tree())
    const isOn = s.read(NEO_PATHS.user.isOn)
    const mode = s.read(NEO_PATHS.user.mode)
    const zoneTemp = s.read(zonePath(0, 'LiveTemp_oC'))
    const limits = s.read(NEO_PATHS.limits.userSetpoint)

    expectTypeOf(isOn).toEqualTypeOf<boolean | undefined>()
    expectTypeOf(mode).toEqualTypeOf<string | undefined>()
    expectTypeOf(zoneTemp).toEqualTypeOf<number | undefined>()
    expect(isOn).toBeTypeOf('boolean')
    expect(mode).toBeTypeOf('string')
    expect(zoneTemp).toBeTypeOf('number')
    expect(limits).toBeDefined()

    // @ts-expect-error unconsumed path must fail typecheck on read()
    const _bad = () => s.read('RemoteZoneInfo[0].ZonePosition')
    expect(_bad).toBeDefined()
  })

  it('handles deep-equal vs changed plain-object deltas on RemoteZoneInfo[].Sensors', () => {
    const s = new NeoState()
    s.replace(tree())
    const path = zonePath(0, 'Sensors')
    const current = s.read(path)
    expect(current).toBeDefined()

    const listener = vi.fn()
    s.onChange(listener)

    const same = s.applyDelta({
      [path]: structuredClone(current),
    })
    expect(same.ok).toBe(true)
    expect(listener).not.toHaveBeenCalled()

    const updated = {
      ...structuredClone(current),
      extra: { NV_Kind: 'C1' },
    }
    const changed = s.applyDelta({ [path]: updated })
    expect(changed.ok).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(s.read(path)).toEqual(updated)
  })
})
