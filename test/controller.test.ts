import type { Logging } from 'homebridge'
import type { NeoRest } from '../src/neo/rest.js'
import type { StatusTree } from '../src/neo/schemas.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { CommandQueue } from '../src/neo/commands.js'
import {
  AFTER_HOURS_LIMITS,
  clampAfterHoursMinutes,
  MODE_SWITCH_PATHS,
  NeoControlError,
  NeoHvacController,
} from '../src/neo/controller.js'
import { NEO_PATHS, StatusResponseSchema } from '../src/neo/schemas.js'
import { NeoState } from '../src/neo/state.js'
import { ClimateMode, FanMode } from '../src/neo/types.js'

const fixtureTree = StatusResponseSchema.parse(
  JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8')),
).lastKnownState

function createTree(overrides: Partial<StatusTree> = {}): StatusTree {
  const base = structuredClone(fixtureTree)
  return {
    ...base,
    ...overrides,
    UserAirconSettings: {
      ...base.UserAirconSettings,
      ...overrides.UserAirconSettings,
    },
    MasterInfo: {
      ...base.MasterInfo,
      ...overrides.MasterInfo,
    },
    LiveAircon: {
      ...base.LiveAircon,
      ...overrides.LiveAircon,
    },
  }
}

function createHarness(options: {
  tree?: StatusTree
  cloudConnected?: boolean
  sendCommand?: ReturnType<typeof vi.fn>
  getStatus?: ReturnType<typeof vi.fn>
} = {}) {
  const state = new NeoState()
  state.replace(options.tree ?? createTree({
    UserAirconSettings: {
      ...fixtureTree.UserAirconSettings,
      isOn: true,
      Mode: 'COOL',
      FanMode: 'LOW',
      AwayMode: false,
      QuietMode: false,
      TemperatureSetpoint_Cool_oC: 22,
      TemperatureSetpoint_Heat_oC: 18,
      AfterHours: { Enabled: false, Duration: 120 },
      TurboMode: { Supported: true, Enabled: false },
    },
    MasterInfo: { LiveTemp_oC: 24, LiveHumidity_pc: 45 },
    Alerts: { CleanFilter: false },
    LiveAircon: { CompressorMode: 'COOL', AmRunningFan: true },
  }))
  state.setCloudConnected(options.cloudConnected ?? true)

  const sendCommand = options.sendCommand ?? vi.fn(async () => ({ type: 'ack' }))
  const getStatus = options.getStatus ?? vi.fn(async () => ({
    isOnline: true,
    lastKnownState: state.snapshot()!,
  }))
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logging

  const commands = new CommandQueue({
    rest: { sendCommand, getStatus } as unknown as NeoRest,
    serial: 'NEO000000',
    log,
    commandDebounceMs: 0,
    setpointDebounceMs: 0,
    fanModeVerifyBackoffMs: () => 0,
  })

  const controller = new NeoHvacController({ state, commands })
  return {
    state,
    commands,
    controller,
    sendCommand,
    getStatus,
    log,
  }
}

function lastCommandBody(sendCommand: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const last = sendCommand.mock.calls.at(-1)
  expect(last).toBeDefined()
  return (last![1] as { command: Record<string, unknown> }).command
}

describe('neoHvacController — Master power, climate mode, and control errors', () => {
  it('reads Master power, operating state, and climate mode from state', () => {
    const { state, controller } = createHarness()

    expect(controller.isMasterOn()).toBe(true)
    expect(controller.getMasterClimateMode()).toBe(ClimateMode.COOL)
    expect(controller.getMasterOperatingState()).toBe('cooling')

    state.applyDelta({ 'LiveAircon.CompressorMode': 'HEAT' })
    expect(controller.getMasterOperatingState()).toBe('heating')

    state.applyDelta({ 'LiveAircon.AmRunningFan': false })
    expect(controller.getMasterOperatingState()).toBe('idle')

    state.applyDelta({ 'LiveAircon.CompressorMode': 'OFF', 'LiveAircon.AmRunningFan': true })
    expect(controller.getMasterOperatingState()).toBe('idle')

    state.applyDelta({ 'UserAirconSettings.isOn': false })
    expect(controller.isMasterOn()).toBe(false)
    expect(controller.getMasterOperatingState()).toBe('inactive')
  })

  it('sends Master power on and off commands', async () => {
    const { controller, sendCommand } = createHarness()

    await controller.setMasterPower(false)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.isOn': false })

    await controller.setMasterPower(true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.isOn': true })
  })

  it('sends climate mode commands and optionally powers the Master on first when off', async () => {
    const { state, controller, sendCommand } = createHarness()

    await controller.setMasterClimateMode(ClimateMode.AUTO)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.Mode': 'AUTO' })

    state.applyDelta({ 'UserAirconSettings.isOn': false })
    sendCommand.mockClear()

    await controller.setMasterClimateMode(ClimateMode.HEAT, { ensureOn: true })
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.isOn': true })
    expect((sendCommand.mock.calls[1][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.Mode': 'HEAT' })
  })

  it('stops before sending climate mode if powering on fails while off', async () => {
    const sendCommand = vi.fn(async () => ({ type: 'nack' }))
    const { state, controller } = createHarness({ sendCommand })
    state.applyDelta({ 'UserAirconSettings.isOn': false })

    await expect(controller.setMasterClimateMode(ClimateMode.COOL, { ensureOn: true }))
      .rejects
      .toThrow(NeoControlError)
    expect(sendCommand).toHaveBeenCalledTimes(1)
  })

  it('holds the previous allowed climate target while in FAN mode or when reporting an unsupported mode', () => {
    const { state, controller } = createHarness()
    const allowed = [ClimateMode.AUTO, ClimateMode.COOL] as const

    expect(controller.resolveMasterClimateTarget(allowed)).toEqual({
      target: ClimateMode.COOL,
      recognized: true,
      rawMode: 'COOL',
    })

    state.applyDelta({ 'UserAirconSettings.Mode': 'FAN' })
    expect(controller.resolveMasterClimateTarget(allowed)).toEqual({
      target: ClimateMode.COOL,
      recognized: true,
      rawMode: 'FAN',
    })

    state.applyDelta({ 'UserAirconSettings.Mode': 'HEAT' })
    expect(controller.resolveMasterClimateTarget(allowed)).toEqual({
      target: ClimateMode.COOL,
      recognized: false,
      rawMode: 'HEAT',
    })

    state.applyDelta({ 'UserAirconSettings.Mode': 'NONSENSE' })
    expect(controller.resolveMasterClimateTarget(allowed)).toEqual({
      target: ClimateMode.COOL,
      recognized: false,
      rawMode: 'NONSENSE',
    })
  })

  it('throws NeoControlError with reason "offline" when cloud is disconnected without sending commands', async () => {
    const { controller, sendCommand } = createHarness({ cloudConnected: false })

    await expect(controller.setMasterPower(true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'offline',
    })
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('throws NeoControlError with reason "rejected" when cloud does not ack', async () => {
    const { controller } = createHarness({
      sendCommand: vi.fn(async () => ({ type: 'nack' })),
    })

    await expect(controller.setMasterPower(true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'rejected',
    })
  })

  it('throws NeoControlError with reason "failed" on transport error', async () => {
    const { controller } = createHarness({
      sendCommand: vi.fn(async () => {
        throw new Error('network down')
      }),
    })

    await expect(controller.setMasterPower(true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'failed',
    })
  })

  it('throws NeoControlError with reason "timeout" when command runner rejects with a timeout error', async () => {
    const state = new NeoState()
    state.setCloudConnected(true)
    const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    const controller = new NeoHvacController({
      state,
      commands: {
        run: vi.fn().mockRejectedValue(timeoutErr),
      },
    })

    await expect(controller.setMasterPower(true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'timeout',
    })
  })
})

describe('neoHvacController — Fan-only, Continuous Mode, setpoints, and Master sensors', () => {
  it('tracks fan-only active state and blowing vs idle fan state', () => {
    const { state, controller } = createHarness()

    expect(controller.isFanOnlyActive()).toBe(false)
    expect(controller.getFanOnlyState()).toBe('inactive')

    state.applyDelta({ 'UserAirconSettings.Mode': 'FAN' })
    expect(controller.isFanOnlyActive()).toBe(true)
    expect(controller.getFanOnlyState()).toBe('blowing')

    state.applyDelta({ 'LiveAircon.AmRunningFan': false })
    expect(controller.getFanOnlyState()).toBe('idle')

    state.applyDelta({ 'UserAirconSettings.isOn': false })
    expect(controller.isFanOnlyActive()).toBe(false)
    expect(controller.getFanOnlyState()).toBe('inactive')
  })

  it('activates fan-only atomically in one command and skips redundant writes when already active', async () => {
    const { state, controller, sendCommand } = createHarness()
    state.applyDelta({ 'UserAirconSettings.isOn': false })

    await controller.setFanOnly(true)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({
      'UserAirconSettings.isOn': true,
      'UserAirconSettings.Mode': 'FAN',
    })

    sendCommand.mockClear()
    state.applyDelta({ 'UserAirconSettings.isOn': true, 'UserAirconSettings.Mode': 'FAN' })
    await controller.setFanOnly(true)
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('powers Master off when turning fan-only off in FAN mode, and no-ops outside FAN mode', async () => {
    const { state, controller, sendCommand } = createHarness()

    // In COOL mode: off-write is a deliberate no-op (HomeKit flips Fanv2 off when mode leaves FAN)
    await controller.setFanOnly(false)
    expect(sendCommand).not.toHaveBeenCalled()

    // In FAN mode: turning fan-only off powers the system down
    state.applyDelta({ 'UserAirconSettings.Mode': 'FAN' })
    await controller.setFanOnly(false)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.isOn': false })
  })

  it('rejects turnFanOff outside FAN mode with invalid-state, and powers off in FAN mode', async () => {
    const { state, controller, sendCommand } = createHarness()

    await expect(controller.turnFanOff()).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-state',
    })
    expect(sendCommand).not.toHaveBeenCalled()

    state.applyDelta({ 'UserAirconSettings.Mode': 'FAN' })
    await controller.turnFanOff()
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.isOn': false })
  })

  it('adjusts fan speed while always preserving Continuous Mode (+CONT)', async () => {
    const { state, controller, sendCommand, getStatus } = createHarness()
    // Make CommandQueue's FanMode verification see the newly written mode immediately
    sendCommand.mockImplementation(async (_serial: string, body: { command: Record<string, unknown> }) => {
      const fanMode = body.command['UserAirconSettings.FanMode']
      if (typeof fanMode === 'string')
        state.applyDelta({ 'UserAirconSettings.FanMode': fanMode })
      return { type: 'ack' }
    })
    getStatus.mockImplementation(async () => ({
      isOnline: true,
      lastKnownState: state.snapshot()!,
    }))

    expect(controller.isContinuousMode()).toBe(false)
    expect(controller.getBaseFanSpeed()).toBe(FanMode.LOW)

    await controller.setMasterFanSpeed(FanMode.MEDIUM)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'MED' })

    state.applyDelta({ 'UserAirconSettings.FanMode': 'LOW+CONT' })
    expect(controller.isContinuousMode()).toBe(true)
    expect(controller.getBaseFanSpeed()).toBe(FanMode.LOW)

    await controller.setMasterFanSpeed(FanMode.HIGH)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'HIGH+CONT' })

    await controller.setMasterFanSpeed(FanMode.AUTO)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'AUTO+CONT' })

    state.applyDelta({ 'UserAirconSettings.FanMode': 'HIGH' })
    await controller.setMasterFanSpeed(FanMode.LOW)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'LOW' })
  })

  it('reads and writes Master setpoints, bounds, sensors, and clean-filter alert', async () => {
    const { state, controller, sendCommand } = createHarness()

    expect(controller.getMasterHeatSetpoint()).toBe(18)
    expect(controller.getMasterCoolSetpoint()).toBe(22)
    expect(controller.getMasterSetpointBounds('heat')).toEqual({ min: 16, max: 30 })
    expect(controller.getMasterSetpointBounds('cool')).toEqual({ min: 16, max: 30 })
    expect(controller.getMasterTemperature()).toBe(24)
    expect(controller.getMasterHumidity()).toBe(45)
    expect(controller.isCleanFilterAlert()).toBe(false)

    state.applyDelta({ 'Alerts.CleanFilter': true })
    expect(controller.isCleanFilterAlert()).toBe(true)

    await controller.setMasterHeatSetpoint(21.5)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Heat_oC': 21.5 })

    await controller.setMasterCoolSetpoint(23.5)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': 23.5 })

    await expect(controller.setMasterHeatSetpoint(Number.NaN)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })
    await expect(controller.setMasterCoolSetpoint(Number.POSITIVE_INFINITY)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })
  })
})

describe('neoHvacController — Mode Switches and After-Hours', () => {
  it('exposes typed watched paths for every mode switch', () => {
    expect(MODE_SWITCH_PATHS).toEqual({
      away: NEO_PATHS.user.awayMode,
      quiet: NEO_PATHS.user.quietMode,
      continuousFan: NEO_PATHS.user.fanMode,
      turbo: NEO_PATHS.user.turboEnabled,
    })
  })

  it('reads and writes Away, Quiet, and Turbo mode switches', async () => {
    const { state, controller, sendCommand } = createHarness()

    expect(controller.getModeSwitch('away')).toBe(false)
    expect(controller.getModeSwitch('quiet')).toBe(false)
    expect(controller.getModeSwitch('turbo')).toBe(false)

    state.applyDelta({
      'UserAirconSettings.AwayMode': true,
      'UserAirconSettings.QuietMode': true,
      'UserAirconSettings.TurboMode.Enabled': true,
    })
    expect(controller.getModeSwitch('away')).toBe(true)
    expect(controller.getModeSwitch('quiet')).toBe(true)
    expect(controller.getModeSwitch('turbo')).toBe(true)

    await controller.setModeSwitch('away', true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AwayMode': true })
    await controller.setModeSwitch('away', false)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AwayMode': false })

    await controller.setModeSwitch('quiet', true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.QuietMode': true })
    await controller.setModeSwitch('quiet', false)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.QuietMode': false })

    await controller.setModeSwitch('turbo', true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.TurboMode.Enabled': true })
    await controller.setModeSwitch('turbo', false)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.TurboMode.Enabled': false })
  })

  it('toggles Continuous Mode while preserving the current base fan speed (falling back to AUTO when unknown)', async () => {
    const { state, controller, sendCommand, getStatus } = createHarness()
    sendCommand.mockImplementation(async (_serial: string, body: { command: Record<string, unknown> }) => {
      const fanMode = body.command['UserAirconSettings.FanMode']
      if (typeof fanMode === 'string')
        state.applyDelta({ 'UserAirconSettings.FanMode': fanMode })
      return { type: 'ack' }
    })
    getStatus.mockImplementation(async () => ({
      isOnline: true,
      lastKnownState: state.snapshot()!,
    }))

    state.applyDelta({ 'UserAirconSettings.FanMode': 'MED' })
    expect(controller.getModeSwitch('continuousFan')).toBe(false)

    await controller.setModeSwitch('continuousFan', true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'MED+CONT' })
    expect(controller.getModeSwitch('continuousFan')).toBe(true)

    await controller.setModeSwitch('continuousFan', false)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'MED' })

    state.applyDelta({ 'UserAirconSettings.FanMode': 'HIGH' })
    await controller.setModeSwitch('continuousFan', true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'HIGH+CONT' })

    state.applyDelta({ 'UserAirconSettings.FanMode': 'UNKNOWN_SPEED' })
    await controller.setModeSwitch('continuousFan', true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'AUTO+CONT' })

    state.applyDelta({ 'UserAirconSettings.FanMode': 'UNKNOWN_SPEED+CONT' })
    await controller.setModeSwitch('continuousFan', false)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.FanMode': 'AUTO' })
  })

  it('reads, converts, and clamps After-Hours enabled state and duration in minutes and seconds', async () => {
    const { state, controller, sendCommand } = createHarness()

    expect(AFTER_HOURS_LIMITS).toMatchObject({
      minMinutes: 30,
      maxMinutes: 480,
      stepMinutes: 30,
      defaultMinutes: 120,
      secondsPerMinute: 60,
    })

    expect(controller.isAfterHoursEnabled()).toBe(false)
    expect(controller.getAfterHoursDurationMinutes()).toBe(120)
    expect(controller.getAfterHoursDurationSeconds()).toBe(7200)

    state.applyDelta({ 'UserAirconSettings.AfterHours.Enabled': true, 'UserAirconSettings.AfterHours.Duration': 5000 })
    expect(controller.isAfterHoursEnabled()).toBe(true)
    expect(controller.getAfterHoursDurationMinutes()).toBe(480)
    expect(controller.getAfterHoursDurationSeconds()).toBe(28800)

    state.applyDelta({ 'UserAirconSettings.AfterHours.Duration': 5 })
    expect(controller.getAfterHoursDurationMinutes()).toBe(30)
    expect(controller.getAfterHoursDurationSeconds()).toBe(1800)

    await controller.setAfterHoursEnabled(true)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AfterHours.Enabled': true })
    await controller.setAfterHoursEnabled(false)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AfterHours.Enabled': false })

    // Clamps seconds writes below min and above max
    expect(await controller.setAfterHoursDurationSeconds(0)).toBe(30)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AfterHours.Duration': 30 })

    expect(await controller.setAfterHoursDurationSeconds(36000)).toBe(480)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AfterHours.Duration': 480 })

    expect(await controller.setAfterHoursDurationSeconds(14400)).toBe(240)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AfterHours.Duration': 240 })

    await expect(controller.setAfterHoursDurationSeconds(Number.NaN)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })
  })

  it('opens After-Hours with an optional duration in seconds before enabling', async () => {
    const { controller, sendCommand } = createHarness()

    await controller.openAfterHours(3600)
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.AfterHours.Duration': 60 })
    expect((sendCommand.mock.calls[1][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.AfterHours.Enabled': true })

    sendCommand.mockClear()
    await controller.openAfterHours(null)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.AfterHours.Enabled': true })
  })

  it('handles unknown modes, non-finite duration clamping, connectivity queries, and non-Error command rejections', async () => {
    const { state, controller } = createHarness()

    expect(controller.isCloudConnected()).toBe(true)
    state.setCloudConnected(false)
    expect(controller.isCloudConnected()).toBe(false)

    state.applyDelta({ 'UserAirconSettings.Mode': 'NONSENSE' })
    expect(controller.getMasterClimateMode()).toBe(ClimateMode.UNKNOWN)
    expect(controller.resolveMasterClimateTarget([]).target).toBe(ClimateMode.AUTO)
    expect(clampAfterHoursMinutes(Number.NaN)).toBe(AFTER_HOURS_LIMITS.defaultMinutes)

    const liveState = new NeoState()
    liveState.setCloudConnected(true)
    const failing = new NeoHvacController({
      state: liveState,
      commands: {
        run: vi.fn().mockRejectedValue('boom'),
      },
    })
    await expect(failing.setMasterPower(true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'failed',
    })
  })
})
