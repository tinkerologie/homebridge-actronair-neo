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

describe('neoHvacController — Zones (enablement, operating state, sensors, and setpoints)', () => {
  it('reads Zone enablement from EnabledZones even when Master is off, while active/operating state require Master on', () => {
    const { state, controller } = createHarness()

    // Fixture: EnabledZones[0] === true, EnabledZones[1] === false, Master isOn === true, COOL + running fan
    expect(controller.getZoneName(0)).toBe('Zone A')
    expect(controller.isZoneEnabled(0)).toBe(true)
    expect(controller.isZoneEnabled(1)).toBe(false)
    expect(controller.isZoneActive(0)).toBe(true)
    expect(controller.isZoneActive(1)).toBe(false)
    expect(controller.getZoneOperatingState(0)).toBe('cooling')
    expect(controller.getZoneOperatingState(1)).toBe('inactive')

    // Commanded intent overrides pre-command state while Master is on
    expect(controller.isZoneActive(1, true)).toBe(true)
    expect(controller.isZoneActive(0, false)).toBe(false)

    // Master switches to heating
    state.applyDelta({ 'LiveAircon.CompressorMode': 'HEAT' })
    expect(controller.getZoneOperatingState(0)).toBe('heating')

    // Fan stops while Master is on -> zone idles
    state.applyDelta({ 'LiveAircon.AmRunningFan': false })
    expect(controller.getZoneOperatingState(0)).toBe('idle')

    // Turning Master off leaves damper EnabledZones[0] true, but zone is inactive (even with intent=true)
    state.applyDelta({ 'UserAirconSettings.isOn': false })
    expect(controller.isZoneEnabled(0)).toBe(true)
    expect(controller.isZoneActive(0)).toBe(false)
    expect(controller.isZoneActive(0, true)).toBe(false)
    expect(controller.getZoneOperatingState(0)).toBe('inactive')
  })

  it('never falls back to unconsumed ZonePosition when EnabledZones has no entry for a zone', () => {
    const tree = createTree({
      UserAirconSettings: {
        ...fixtureTree.UserAirconSettings,
        isOn: true,
        EnabledZones: [],
      },
    })
    // Fixture RemoteZoneInfo[0] has raw ZonePosition: 20 on the wire, which is unconsumed
    const { controller } = createHarness({ tree })

    expect(controller.isZoneEnabled(0)).toBe(false)
    expect(controller.isZoneActive(0)).toBe(false)
  })

  it('reads Zone temperature, humidity, sensor info, setpoints, and bounds', () => {
    const { controller } = createHarness()

    // Fixture Zone 0 ("Zone A"): LiveTemp_oC 21.2, LiveHumidity_pc 66.5, Heat 21.5, Cool 23, wireless 52%
    expect(controller.getZoneTemperature(0)).toBe(21.2)
    expect(controller.getZoneHumidity(0)).toBe(66.5)
    expect(controller.getZoneHeatSetpoint(0)).toBe(21.5)
    expect(controller.getZoneCoolSetpoint(0)).toBe(23)
    expect(controller.getZoneSetpointBounds(0, 'heat')).toEqual({ min: 16, max: 30 })
    expect(controller.getZoneSetpointBounds(0, 'cool')).toEqual({ min: 16, max: 30 })
    expect(controller.getZoneSensor(0)).toMatchObject({ kind: 'wireless', batteryPct: 52, connected: true })
    // Fixture Zone 4 ("Zone E"): wired C1 sensor
    expect(controller.getZoneSensor(4)).toMatchObject({ kind: 'wired', connected: true })
  })

  it('enables and disables a Zone via CommandQueue, validating zoneIndex and cloud connectivity', async () => {
    const { state, commands, controller, sendCommand } = createHarness()
    commands.syncEnabledZones(state.read(NEO_PATHS.user.enabledZones) ?? [])

    await controller.setZoneEnabled(1, true)
    expect(lastCommandBody(sendCommand)['UserAirconSettings.EnabledZones']).toEqual([
      true,
      true,
      false,
      false,
      true,
      false,
      false,
      false,
    ])

    await controller.setZoneEnabled(0, false)
    expect(lastCommandBody(sendCommand)['UserAirconSettings.EnabledZones']).toEqual([
      false,
      true,
      false,
      false,
      true,
      false,
      false,
      false,
    ])

    await expect(controller.setZoneEnabled(-1, true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })
    await expect(controller.setZoneEnabled(1.5, true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })

    state.setCloudConnected(false)
    sendCommand.mockClear()
    await expect(controller.setZoneEnabled(0, true)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'offline',
    })
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('clamps Zone setpoints against live NV_Limits at write time and falls back to built-in bounds when NV_Limits is absent', async () => {
    const { state, controller, sendCommand } = createHarness()
    // Disable variance so we observe pure bounds clamping first
    state.applyDelta({ 'UserAirconSettings.ZoneTemperatureSetpointVariance_oC': 0 })

    // Fixture NV_Limits: 16..30 for both heat and cool
    expect(await controller.setZoneCoolSetpoint(0, 35)).toBe(30)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 30 })

    expect(await controller.setZoneHeatSetpoint(1, 5)).toBe(16)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[1].TemperatureSetpoint_Heat_oC': 16 })

    // Live NV_Limits update after construction takes effect immediately on the next write
    state.applyDelta({
      'NV_Limits.UserSetpoint_oC.setCool_Max': 27,
      'NV_Limits.UserSetpoint_oC.setHeat_Min': 18,
    })
    expect(await controller.setZoneCoolSetpoint(0, 29)).toBe(27)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 27 })

    expect(await controller.setZoneHeatSetpoint(1, 17)).toBe(18)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[1].TemperatureSetpoint_Heat_oC': 18 })

    // Widening NV_Limits also takes effect live
    state.applyDelta({ 'NV_Limits.UserSetpoint_oC.setCool_Max': 31 })
    expect(await controller.setZoneCoolSetpoint(0, 30.5)).toBe(30.5)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 30.5 })

    // Without NV_Limits at all, falls back to built-in cool 20..32 / heat 10..26
    const noLimitsTree = createTree({
      UserAirconSettings: {
        ...fixtureTree.UserAirconSettings,
        ZoneTemperatureSetpointVariance_oC: 0,
      },
    })
    delete noLimitsTree.NV_Limits
    const { controller: noLimitsController, sendCommand: noLimitsSend } = createHarness({ tree: noLimitsTree })

    expect(await noLimitsController.setZoneCoolSetpoint(0, 31)).toBe(31)
    expect(lastCommandBody(noLimitsSend)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 31 })

    expect(await noLimitsController.setZoneCoolSetpoint(0, 50)).toBe(32)
    expect(lastCommandBody(noLimitsSend)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 32 })
  })

  it('honours symmetric ZoneTemperatureSetpointVariance_oC when NV_Limits variances are 0, nudging Master above and below the band', async () => {
    // Master cool setpoint is 22, heat is 18; fixture NV_Limits variances are 0 and symmetric variance is 2
    const { controller, sendCommand } = createHarness()

    // Within band [20, 24] -> no Master nudge
    await controller.setZoneCoolSetpoint(0, 23)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 23 })

    // Above band [20, 24] -> Master nudged to 28 - 2 = 26, then zone set to 28
    sendCommand.mockClear()
    expect(await controller.setZoneCoolSetpoint(0, 28)).toBe(28)
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': 26 })
    expect((sendCommand.mock.calls[1][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 28 })

    // Below band [20, 24] -> Master nudged to 17 + 2 = 19, then zone set to 17
    sendCommand.mockClear()
    expect(await controller.setZoneCoolSetpoint(0, 17)).toBe(17)
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': 19 })
    expect((sendCommand.mock.calls[1][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 17 })

    // Heating below band [16, 20] (Master heat is 18 -> 22 is above) -> Master nudged to 22 - 2 = 20
    sendCommand.mockClear()
    expect(await controller.setZoneHeatSetpoint(0, 22)).toBe(22)
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Heat_oC': 20 })
    expect((sendCommand.mock.calls[1][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Heat_oC': 22 })
  })

  it('prefers non-zero NV_Limits per-mode variance over symmetric variance (including string-coerced limits)', async () => {
    const raw = JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8'))
    Object.assign(raw.lastKnownState.NV_Limits.UserSetpoint_oC, {
      VarianceAboveMasterCool: '3',
      VarianceBelowMasterCool: '2',
      VarianceAboveMasterHeat: '2',
      VarianceBelowMasterHeat: '2',
    })
    raw.lastKnownState.UserAirconSettings.TemperatureSetpoint_Cool_oC = 22
    raw.lastKnownState.UserAirconSettings.TemperatureSetpoint_Heat_oC = 22
    const parsed = StatusResponseSchema.parse(raw).lastKnownState
    const { controller, sendCommand } = createHarness({ tree: parsed })

    // Cool above band [20, 25]: 28 moves Master to 28 - 3 = 25 (numeric arithmetic, not string concat)
    await controller.setZoneCoolSetpoint(0, 28)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': 25 })

    // Cool below band [20, 25]: 17 moves Master to 17 + 2 = 19 (not "172")
    sendCommand.mockClear()
    await controller.setZoneCoolSetpoint(0, 17)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': 19 })

    // Heat below band [20, 24]: 18 moves Master to 18 + 2 = 20
    sendCommand.mockClear()
    await controller.setZoneHeatSetpoint(0, 18)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Heat_oC': 20 })
  })

  it('treats 0 in asymmetric NV_Limits variances ([0, 2] and [2, 0]) as unconstrained on that side', async () => {
    const raw = JSON.parse(readFileSync('test/fixtures/rest-status.json', 'utf8'))
    Object.assign(raw.lastKnownState.NV_Limits.UserSetpoint_oC, {
      VarianceBelowMasterCool: 0,
      VarianceAboveMasterCool: 2,
      VarianceBelowMasterHeat: 2,
      VarianceAboveMasterHeat: 0,
    })
    raw.lastKnownState.UserAirconSettings.TemperatureSetpoint_Cool_oC = 22
    raw.lastKnownState.UserAirconSettings.TemperatureSetpoint_Heat_oC = 22
    const parsed = StatusResponseSchema.parse(raw).lastKnownState
    const { controller, sendCommand } = createHarness({ tree: parsed })

    // Cool [below=0, above=2]: below Master (17 < 22) is unconstrained -> no Master nudge
    await controller.setZoneCoolSetpoint(0, 17)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 17 })

    // Cool [below=0, above=2]: above Master + 2 (28 > 24) nudges Master to 28 - 2 = 26
    sendCommand.mockClear()
    await controller.setZoneCoolSetpoint(0, 28)
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': 26 })
    expect((sendCommand.mock.calls[1][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 28 })

    // Heat [below=2, above=0]: above Master (28 > 22) is unconstrained -> no Master nudge
    sendCommand.mockClear()
    await controller.setZoneHeatSetpoint(0, 28)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Heat_oC': 28 })

    // Heat [below=2, above=0]: below Master - 2 (17 < 20) nudges Master to 17 + 2 = 19
    sendCommand.mockClear()
    await controller.setZoneHeatSetpoint(0, 17)
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect((sendCommand.mock.calls[0][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Heat_oC': 19 })
    expect((sendCommand.mock.calls[1][1] as { command: Record<string, unknown> }).command)
      .toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Heat_oC': 17 })
  })

  it('skips Master nudging when all variances are zero/absent or when Master setpoint is absent', async () => {
    const tree = createTree({
      UserAirconSettings: {
        ...fixtureTree.UserAirconSettings,
        TemperatureSetpoint_Cool_oC: undefined,
      },
    })
    const { state, controller, sendCommand } = createHarness({ tree })

    // Master cool setpoint is absent -> no nudge even though symmetric variance is 2
    await controller.setZoneCoolSetpoint(0, 28)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 28 })

    // Absent symmetric variance and zero NV_Limits variances -> no nudge
    const noVarTree = createTree({
      UserAirconSettings: {
        ...fixtureTree.UserAirconSettings,
        TemperatureSetpoint_Cool_oC: 22,
        ZoneTemperatureSetpointVariance_oC: undefined,
      },
    })
    state.replace(noVarTree)
    sendCommand.mockClear()
    await controller.setZoneCoolSetpoint(0, 28)
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'RemoteZoneInfo[0].TemperatureSetpoint_Cool_oC': 28 })
  })

  it('aborts Zone setpoint write without sending Zone command when Master nudge fails or input/connectivity is invalid', async () => {
    const sendCommand = vi.fn(async () => ({ type: 'nack' }))
    const { state, controller } = createHarness({ sendCommand })

    // Master cool is 22, symmetric variance 2 -> 28 triggers Master nudge first, which nacks
    await expect(controller.setZoneCoolSetpoint(0, 28)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'rejected',
    })
    expect(sendCommand).toHaveBeenCalledTimes(1)
    expect(lastCommandBody(sendCommand)).toMatchObject({ 'UserAirconSettings.TemperatureSetpoint_Cool_oC': 26 })

    // Invalid inputs
    await expect(controller.setZoneHeatSetpoint(0, Number.NaN)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })
    await expect(controller.setZoneCoolSetpoint(0, Number.POSITIVE_INFINITY)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })
    await expect(controller.setZoneHeatSetpoint(-1, 20)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'invalid-value',
    })

    // Offline pre-check
    state.setCloudConnected(false)
    sendCommand.mockClear()
    await expect(controller.setZoneCoolSetpoint(0, 28)).rejects.toMatchObject({
      name: 'NeoControlError',
      reason: 'offline',
    })
    expect(sendCommand).not.toHaveBeenCalled()
  })
})
