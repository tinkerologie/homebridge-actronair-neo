import type { StatusTree } from '../src/neo/schemas.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { AfterHoursAccessory } from '../src/accessories/afterHours.js'
import { NeoHvacController } from '../src/neo/controller.js'
import { StatusResponseSchema } from '../src/neo/schemas.js'
import { NeoState } from '../src/neo/state.js'
import { NeoCommand } from '../src/neo/types.js'
import {
  createFakeHapApi,
  FakeAccessory,
  FakeCharacteristicTokens,
  FakeServiceTokens,
} from './helpers/fakeHap.js'

const baseTree = StatusResponseSchema.parse(
  JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8')),
).lastKnownState

function tree(overrides: { Enabled?: boolean, Duration?: number } = {}): StatusTree {
  return {
    ...baseTree,
    UserAirconSettings: {
      ...baseTree.UserAirconSettings,
      AfterHours: {
        ...baseTree.UserAirconSettings.AfterHours,
        ...overrides,
      },
    },
  }
}

function makePlatform(initialTree: StatusTree, cloudConnected = true) {
  const state = new NeoState()
  state.replace(initialTree)
  state.setCloudConnected(cloudConnected)
  const commands = {
    run: vi.fn(async () => 'SUCCESS'),
  }
  const controller = new NeoHvacController({ state, commands: commands as never })
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  return {
    state,
    commands,
    controller,
    log,
    serial: 'NEO000000',
    cfg: {},
    Service: FakeServiceTokens,
    Characteristic: FakeCharacteristicTokens,
    api: createFakeHapApi(),
  } as never
}

function build(initialTree: StatusTree, cloudConnected = true) {
  const platform = makePlatform(initialTree, cloudConnected)
  const accessory = new FakeAccessory('After Hours')
  const afterHours = new AfterHoursAccessory(platform, accessory as never)
  const service = accessory.getService(FakeServiceTokens.Valve)!
  return {
    platform: platform as unknown as { state: NeoState, commands: { run: ReturnType<typeof vi.fn> } },
    accessory,
    afterHours,
    service,
    active: service.getCharacteristic(FakeCharacteristicTokens.Active),
    duration: service.getCharacteristic(FakeCharacteristicTokens.SetDuration),
  }
}

describe('afterHoursAccessory', () => {
  it('has a unique serial number matching its Matter counterpart', () => {
    const { accessory } = build(tree({} as never))
    const info = accessory.getService(FakeServiceTokens.AccessoryInformation)!
    expect(info.getCharacteristic(FakeCharacteristicTokens.SerialNumber).value).toBe('NEO000000-after-hours')
  })

  it('reads AfterHours.Enabled via Active and InUse characteristics', () => {
    const { active, service } = build(tree({ Enabled: true }))
    expect(active.invokeGet()).toBe(1)
    expect(service.getCharacteristic(FakeCharacteristicTokens.InUse).invokeGet()).toBe(1)
  })

  it('sends AFTER_HOURS_ON / AFTER_HOURS_OFF via Active characteristic', async () => {
    const { active, platform } = build(tree({ Enabled: false }))
    await active.invokeSet(1)
    expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_ON)
    await active.invokeSet(0)
    expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_OFF)
  })

  it('reads AfterHours.Duration converted from wire minutes to HomeKit seconds via SetDuration', () => {
    const { duration } = build(tree({ Duration: 120 }))
    expect(duration.invokeGet()).toBe(7200)
  })

  it('exposes the SetDuration characteristic with range 1800-28800 seconds, step 1800 (30-480 min, step 30)', () => {
    const { duration } = build(tree())
    expect(duration.props).toEqual({ minValue: 1800, maxValue: 28800, minStep: 1800 })
  })

  it('sends AFTER_HOURS_DURATION with the value converted from HomeKit seconds to wire minutes via SetDuration', async () => {
    const { duration, platform } = build(tree({ Duration: 120 }))
    await duration.invokeSet(14400) // 240 minutes
    expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_DURATION, { duration: 240 })
  })

  it('round-trips the lower bound exactly (30 min <-> 1800 s)', async () => {
    const { afterHours, platform } = build(tree({ Duration: 30 }))
    expect(afterHours.getDuration()).toBe(1800)
    await afterHours.setDuration(1800)
    expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_DURATION, { duration: 30 })
  })

  it('round-trips the upper bound exactly (480 min <-> 28800 s)', async () => {
    const { afterHours, platform } = build(tree({ Duration: 480 }))
    expect(afterHours.getDuration()).toBe(28800)
    await afterHours.setDuration(28800)
    expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_DURATION, { duration: 480 })
  })

  it('clamps a write below the minimum', async () => {
    const { afterHours, platform } = build(tree())
    await afterHours.setDuration(0)
    expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_DURATION, { duration: 30 })
  })

  it('clamps a write above the maximum', async () => {
    const { afterHours, platform } = build(tree())
    await afterHours.setDuration(36000) // 600 minutes
    expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AFTER_HOURS_DURATION, { duration: 480 })
  })

  it('clamps an out-of-range reading from the cloud rather than passing it through raw', () => {
    const { afterHours } = build(tree({ Duration: 5000 }))
    expect(afterHours.getDuration()).toBe(28800)
  })

  describe('change subscription', () => {
    it('updates Active/InUse when its own path changes', () => {
      const { platform, active } = build(tree({ Enabled: false }))
      platform.state.applyDelta({ 'UserAirconSettings.AfterHours.Enabled': true })
      expect(active.value).toBe(1)
    })

    it('updates SetDuration (in seconds) when its own path (minutes) changes', () => {
      const { platform, duration } = build(tree({ Duration: 120 }))
      platform.state.applyDelta({ 'UserAirconSettings.AfterHours.Duration': 240 })
      expect(duration.value).toBe(14400)
    })

    it('ignores changes to unrelated paths', () => {
      const { platform, active, duration } = build(tree({ Enabled: false, Duration: 120 }))
      active.value = 'untouched'
      duration.value = 'untouched'
      platform.state.applyDelta({ 'UserAirconSettings.QuietMode': true })
      expect(active.value).toBe('untouched')
      expect(duration.value).toBe('untouched')
    })
  })

  describe('cloud disconnected', () => {
    it('throws instead of writing the enable state', async () => {
      const { afterHours, platform } = build(tree({ Enabled: false }), false)
      await expect(afterHours.setActive(true)).rejects.toThrow()
      expect(platform.commands.run).not.toHaveBeenCalled()
    })

    it('throws instead of writing the duration', async () => {
      const { afterHours, platform } = build(tree(), false)
      await expect(afterHours.setDuration(60)).rejects.toThrow()
      expect(platform.commands.run).not.toHaveBeenCalled()
    })
  })

  describe('command failure', () => {
    it('throws instead of resolving normally when the command queue reports FAILURE', async () => {
      const { afterHours, platform } = build(tree({ Enabled: false }))
      platform.commands.run.mockResolvedValue('FAILURE')
      await expect(afterHours.setActive(true)).rejects.toThrow()
    })

    it('throws instead of resolving normally when the command queue reports API_ERROR', async () => {
      const { afterHours, platform } = build(tree({ Duration: 120 }))
      platform.commands.run.mockResolvedValue('API_ERROR')
      await expect(afterHours.setDuration(14400)).rejects.toThrow()
    })
  })
})

it('stops state pushes when disposed', () => {
  const { afterHours, platform, service } = build(tree({ Enabled: false }))
  const update = vi.spyOn(service, 'updateCharacteristic')
  afterHours.dispose()
  platform.state.applyDelta({ 'UserAirconSettings.AfterHours.Enabled': true })
  expect(update).not.toHaveBeenCalled()
})
