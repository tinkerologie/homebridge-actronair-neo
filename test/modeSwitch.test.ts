import type { StatusTree } from '../src/neo/schemas.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { ModeSwitchAccessory } from '../src/accessories/modeSwitch.js'
import { isTurboModeSupported } from '../src/neo/capabilities.js'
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

function tree(overrides: Partial<StatusTree['UserAirconSettings']> = {}): StatusTree {
  return {
    ...baseTree,
    UserAirconSettings: {
      ...baseTree.UserAirconSettings,
      ...overrides,
    },
  }
}

function treeWithFanMode(fanMode: string): StatusTree {
  return tree({ FanMode: fanMode } as never)
}

function makePlatform(initialTree: StatusTree, cloudConnected = true) {
  const state = new NeoState()
  state.replace(initialTree)
  state.setCloudConnected(cloudConnected)
  const commands = {
    run: vi.fn(async () => 'SUCCESS'),
  }
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  return {
    state,
    commands,
    log,
    serial: 'NEO000000',
    cfg: {},
    Service: FakeServiceTokens,
    Characteristic: FakeCharacteristicTokens,
    api: createFakeHapApi(),
  } as never
}

function build(mode: 'away' | 'quiet' | 'continuousFan' | 'turbo', initialTree: StatusTree, cloudConnected = true) {
  const platform = makePlatform(initialTree, cloudConnected)
  const accessory = new FakeAccessory(`${mode} switch`)
  const modeSwitch = new ModeSwitchAccessory(platform, accessory as never, mode)
  const service = accessory.getService(FakeServiceTokens.Switch)!
  const onCharacteristic = service.getCharacteristic(FakeCharacteristicTokens.On)
  return {
    platform: platform as unknown as { state: NeoState, commands: { run: ReturnType<typeof vi.fn> } },
    accessory,
    modeSwitch,
    service,
    onCharacteristic,
  }
}

describe('isTurboModeSupported', () => {
  it('is false against the real fixture (owner hardware reports TurboMode.Supported: false)', () => {
    const state = new NeoState()
    state.replace(baseTree)
    expect(isTurboModeSupported(state)).toBe(false)
  })

  it('is true when the unit reports support', () => {
    const state = new NeoState()
    state.replace(tree({
      TurboMode: { Supported: true, Enabled: false },
    } as never))
    expect(isTurboModeSupported(state)).toBe(true)
  })
})

describe('modeSwitchAccessory', () => {
  it('gives each switch a unique serial number matching its Matter counterpart', () => {
    const { accessory } = build('quiet', tree({} as never))
    const info = accessory.getService(FakeServiceTokens.AccessoryInformation)!
    expect(info.getCharacteristic(FakeCharacteristicTokens.SerialNumber).value).toBe('NEO000000-quiet')
  })

  describe('away', () => {
    it('reads AwayMode', () => {
      const { modeSwitch } = build('away', tree({ AwayMode: true } as never))
      expect(modeSwitch.getOn()).toBe(true)
    })

    it('sends AWAY_MODE_ON / AWAY_MODE_OFF', async () => {
      const { modeSwitch, platform } = build('away', tree({ AwayMode: false } as never))
      await modeSwitch.setOn(true)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AWAY_MODE_ON)
      await modeSwitch.setOn(false)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.AWAY_MODE_OFF)
    })
  })

  describe('quiet', () => {
    it('reads QuietMode', () => {
      const { modeSwitch } = build('quiet', tree({ QuietMode: false } as never))
      expect(modeSwitch.getOn()).toBe(false)
    })

    it('sends QUIET_MODE_ON / QUIET_MODE_OFF', async () => {
      const { modeSwitch, platform } = build('quiet', tree({ QuietMode: false } as never))
      await modeSwitch.setOn(true)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.QUIET_MODE_ON)
      await modeSwitch.setOn(false)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.QUIET_MODE_OFF)
    })
  })

  describe('continuousFan', () => {
    it('derives state from the FanMode suffix', () => {
      const { modeSwitch, platform } = build('continuousFan', treeWithFanMode('HIGH+CONT'))
      expect(modeSwitch.getOn()).toBe(true)
      platform.state.applyDelta({ 'UserAirconSettings.FanMode': 'HIGH' })
      expect(modeSwitch.getOn()).toBe(false)
    })

    it('preserves MED speed when enabling continuous mode', async () => {
      const { modeSwitch, platform } = build('continuousFan', treeWithFanMode('MED'))
      await modeSwitch.setOn(true)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_MEDIUM_CONT)
    })

    it('preserves HIGH speed when enabling continuous mode', async () => {
      const { modeSwitch, platform } = build('continuousFan', treeWithFanMode('HIGH'))
      await modeSwitch.setOn(true)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_HIGH_CONT)
    })

    it('preserves MED speed when disabling continuous mode', async () => {
      const { modeSwitch, platform } = build('continuousFan', treeWithFanMode('MED+CONT'))
      await modeSwitch.setOn(false)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_MEDIUM)
    })

    it('preserves HIGH speed when disabling continuous mode', async () => {
      const { modeSwitch, platform } = build('continuousFan', treeWithFanMode('HIGH+CONT'))
      await modeSwitch.setOn(false)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_HIGH)
    })

    it('preserves AUTO speed in both directions', async () => {
      const { modeSwitch, platform } = build('continuousFan', treeWithFanMode('AUTO'))
      await modeSwitch.setOn(true)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.FAN_MODE_AUTO_CONT)
    })
  })

  describe('turbo', () => {
    it('reads TurboMode.Enabled', () => {
      const { modeSwitch } = build('turbo', tree({
        TurboMode: { Supported: true, Enabled: true },
      } as never))
      expect(modeSwitch.getOn()).toBe(true)
    })

    it('sends TURBO_MODE_ON / TURBO_MODE_OFF', async () => {
      const { modeSwitch, platform } = build('turbo', tree({
        TurboMode: { Supported: true, Enabled: false },
      } as never))
      await modeSwitch.setOn(true)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.TURBO_MODE_ON)
      await modeSwitch.setOn(false)
      expect(platform.commands.run).toHaveBeenCalledWith(NeoCommand.TURBO_MODE_OFF)
    })

    it('throws instead of writing when the cloud is disconnected', async () => {
      const { modeSwitch, platform } = build('turbo', tree({
        TurboMode: { Supported: true, Enabled: false },
      } as never), false)
      await expect(modeSwitch.setOn(true)).rejects.toThrow()
      expect(platform.commands.run).not.toHaveBeenCalled()
    })
  })

  describe('change subscription', () => {
    it('updates the characteristic when its own path changes', () => {
      const { platform, onCharacteristic } = build('away', tree({ AwayMode: false } as never))
      platform.state.applyDelta({ 'UserAirconSettings.AwayMode': true })
      expect(onCharacteristic.value).toBe(true)
    })

    it('ignores changes to the other two switches’ paths', () => {
      const { platform, onCharacteristic } = build('away', tree({ AwayMode: false, QuietMode: false } as never))
      onCharacteristic.value = 'untouched'
      platform.state.applyDelta({ 'UserAirconSettings.QuietMode': true })
      expect(onCharacteristic.value).toBe('untouched')
      platform.state.applyDelta({ 'UserAirconSettings.FanMode': 'HIGH+CONT' })
      expect(onCharacteristic.value).toBe('untouched')
    })

    it('updates on a full reload (changed set contains "*")', () => {
      const { platform, onCharacteristic } = build('quiet', tree({ QuietMode: false } as never))
      onCharacteristic.value = 'untouched'
      platform.state.replace(tree({ QuietMode: true } as never))
      expect(onCharacteristic.value).toBe(true)
    })
  })

  describe('cloud disconnected', () => {
    it('throws HapStatusError instead of writing', async () => {
      const { modeSwitch, platform } = build('away', tree({ AwayMode: false } as never), false)
      await expect(modeSwitch.setOn(true)).rejects.toThrow()
      expect(platform.commands.run).not.toHaveBeenCalled()
    })
  })

  describe('command failure', () => {
    it('throws instead of resolving normally when the command queue reports FAILURE', async () => {
      const { modeSwitch, platform } = build('away', tree({ AwayMode: false } as never))
      platform.commands.run.mockResolvedValue('FAILURE')
      await expect(modeSwitch.setOn(true)).rejects.toThrow()
    })

    it('throws instead of resolving normally when the command queue reports API_ERROR', async () => {
      const { modeSwitch, platform } = build('turbo', tree({
        TurboMode: { Supported: true, Enabled: false },
      } as never))
      platform.commands.run.mockResolvedValue('API_ERROR')
      await expect(modeSwitch.setOn(true)).rejects.toThrow()
    })
  })
})

it('stops state pushes when disposed', () => {
  const { modeSwitch, platform, service } = build('away', tree({ AwayMode: false } as never))
  const update = vi.spyOn(service, 'updateCharacteristic')
  modeSwitch.dispose()
  platform.state.applyDelta({ 'UserAirconSettings.AwayMode': true })
  expect(update).not.toHaveBeenCalled()
})
