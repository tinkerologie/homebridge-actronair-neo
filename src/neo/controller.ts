import type { UserSetpointLimits } from './capabilities.js'
import type { CommandQueue } from './commands.js'
import type { ConsumedLeafPath } from './schemas.js'
import type { ZoneSensorInfo } from './sensors.js'
import type { ChangeListener, NeoState } from './state.js'
import {
  getUsableMasterHumidity,
  getUsableMasterTemp,
  getUsableZoneHumidity,
  getUsableZoneTemp,
  resolveSetpointBounds,
  resolveZoneVariance,
} from './capabilities.js'
import { NEO_PATHS, zonePath } from './schemas.js'
import { resolveZoneSensor } from './sensors.js'
import { ClimateMode, CommandResult, CompressorMode, FanMode, NeoCommand } from './types.js'

/** Structured failure reason carried by `NeoControlError` so protocol adapters map cleanly. */
export type NeoControlReason
  = | 'offline'
    | 'rejected'
    | 'timeout'
    | 'failed'
    | 'invalid-state'
    | 'invalid-value'

/**
 * Typed domain control error thrown by `NeoHvacController` when a write cannot be carried out
 * (cloud disconnected, command rejected/unacknowledged, transport/timeout failure, or invalid
 * operational state/value). Protocol adapters translate this error into HAP or Matter status
 * errors instead of repeating per-call offline and result checks.
 */
export class NeoControlError extends Error {
  constructor(
    public readonly reason: NeoControlReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'NeoControlError'
  }
}

export type CommandRunner = Pick<CommandQueue, 'run'>

export interface NeoHvacControllerOptions {
  state: NeoState
  commands: CommandRunner
}

export type MasterClimateTarget = ClimateMode.AUTO | ClimateMode.HEAT | ClimateMode.COOL
export type MasterFanSpeed = FanMode.LOW | FanMode.MEDIUM | FanMode.HIGH | FanMode.AUTO
export type MasterOperatingState = 'inactive' | 'idle' | 'heating' | 'cooling'
export type FanOnlyState = 'inactive' | 'idle' | 'blowing'
export type ModeSwitchMode = 'away' | 'quiet' | 'continuousFan' | 'turbo'

export const MODE_SWITCH_PATHS: Readonly<Record<ModeSwitchMode, ConsumedLeafPath>> = {
  away: NEO_PATHS.user.awayMode,
  quiet: NEO_PATHS.user.quietMode,
  continuousFan: NEO_PATHS.user.fanMode,
  turbo: NEO_PATHS.user.turboEnabled,
}

export const AFTER_HOURS_LIMITS = {
  minMinutes: 30,
  maxMinutes: 480,
  stepMinutes: 30,
  defaultMinutes: 120,
  secondsPerMinute: 60,
} as const

export function clampAfterHoursMinutes(minutes: number): number {
  if (!Number.isFinite(minutes))
    return AFTER_HOURS_LIMITS.defaultMinutes
  return Math.min(
    AFTER_HOURS_LIMITS.maxMinutes,
    Math.max(AFTER_HOURS_LIMITS.minMinutes, Math.round(minutes)),
  )
}

export interface ResolvedMasterClimateTarget {
  target: MasterClimateTarget
  recognized: boolean
  rawMode: string | undefined
}

const DEFAULT_CLIMATE_TARGETS: readonly MasterClimateTarget[] = [
  ClimateMode.AUTO,
  ClimateMode.HEAT,
  ClimateMode.COOL,
]

const CLIMATE_MODE_COMMAND: Record<MasterClimateTarget, NeoCommand> = {
  [ClimateMode.AUTO]: NeoCommand.CLIMATE_MODE_AUTO,
  [ClimateMode.HEAT]: NeoCommand.CLIMATE_MODE_HEAT,
  [ClimateMode.COOL]: NeoCommand.CLIMATE_MODE_COOL,
}

const FAN_SPEED_COMMAND: Record<MasterFanSpeed, readonly [plain: NeoCommand, continuous: NeoCommand]> = {
  [FanMode.LOW]: [NeoCommand.FAN_MODE_LOW, NeoCommand.FAN_MODE_LOW_CONT],
  [FanMode.MEDIUM]: [NeoCommand.FAN_MODE_MEDIUM, NeoCommand.FAN_MODE_MEDIUM_CONT],
  [FanMode.HIGH]: [NeoCommand.FAN_MODE_HIGH, NeoCommand.FAN_MODE_HIGH_CONT],
  [FanMode.AUTO]: [NeoCommand.FAN_MODE_AUTO, NeoCommand.FAN_MODE_AUTO_CONT],
}

const BOOLEAN_MODE_SWITCH_COMMAND: Record<Exclude<ModeSwitchMode, 'continuousFan'>, readonly [off: NeoCommand, on: NeoCommand]> = {
  away: [NeoCommand.AWAY_MODE_OFF, NeoCommand.AWAY_MODE_ON],
  quiet: [NeoCommand.QUIET_MODE_OFF, NeoCommand.QUIET_MODE_ON],
  turbo: [NeoCommand.TURBO_MODE_OFF, NeoCommand.TURBO_MODE_ON],
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error))
    return false
  return error.name === 'TimeoutError' || error.name === 'AbortError'
}

/**
 * Deep in-process HVAC controller sitting over `NeoState`, `CommandQueue`, `capabilities`,
 * and `sensors`. Centralises ActronAir Neo domain reads, writes, capability/sensor lookups,
 * and cloud-connectivity pre-checks so HomeKit (HAP) and Matter stay thin protocol adapters
 * sharing identical domain behaviour.
 */
export class NeoHvacController {
  private readonly state: NeoState
  private readonly commands: CommandRunner
  private lastClimateTarget?: MasterClimateTarget

  constructor(options: NeoHvacControllerOptions) {
    this.state = options.state
    this.commands = options.commands
  }

  onStateChange(listener: ChangeListener): () => void {
    return this.state.onChange(listener)
  }

  isCloudConnected(): boolean {
    return this.state.cloudConnected
  }

  isMasterOn(): boolean {
    return this.state.read(NEO_PATHS.user.isOn) === true
  }

  getMasterClimateMode(): ClimateMode {
    const mode = this.state.read(NEO_PATHS.user.mode)
    switch (mode) {
      case ClimateMode.AUTO:
      case ClimateMode.COOL:
      case ClimateMode.HEAT:
      case ClimateMode.FAN:
        return mode
      default:
        return ClimateMode.UNKNOWN
    }
  }

  getMasterOperatingState(): MasterOperatingState {
    if (!this.isMasterOn())
      return 'inactive'
    if (this.state.read(NEO_PATHS.live.amRunningFan) !== true)
      return 'idle'
    switch (this.state.read(NEO_PATHS.live.compressorMode)) {
      case CompressorMode.HEAT:
        return 'heating'
      case CompressorMode.COOL:
        return 'cooling'
      default:
        return 'idle'
    }
  }

  resolveMasterClimateTarget(
    allowed: readonly MasterClimateTarget[],
  ): ResolvedMasterClimateTarget {
    const valid = allowed.length > 0
      ? allowed
      : DEFAULT_CLIMATE_TARGETS
    const rawMode = this.state.read(NEO_PATHS.user.mode)
    const candidate = rawMode === ClimateMode.AUTO || rawMode === ClimateMode.HEAT || rawMode === ClimateMode.COOL
      ? rawMode
      : undefined

    if (candidate !== undefined && valid.includes(candidate)) {
      this.lastClimateTarget = candidate
      return { target: candidate, recognized: true, rawMode }
    }

    const held = this.lastClimateTarget !== undefined && valid.includes(this.lastClimateTarget)
      ? this.lastClimateTarget
      : valid[0]

    return {
      target: held,
      recognized: rawMode === ClimateMode.FAN,
      rawMode,
    }
  }

  async setMasterPower(on: boolean): Promise<void> {
    await this.runCommand(on ? NeoCommand.ON : NeoCommand.OFF)
  }

  async setMasterClimateMode(
    mode: MasterClimateTarget,
    options?: { ensureOn?: boolean },
  ): Promise<void> {
    this.ensureOnline()
    if (options?.ensureOn && !this.isMasterOn())
      await this.runCommand(NeoCommand.ON)
    await this.runCommand(CLIMATE_MODE_COMMAND[mode])
  }

  isFanOnlyActive(): boolean {
    return this.isMasterOn() && this.state.read(NEO_PATHS.user.mode) === ClimateMode.FAN
  }

  getFanOnlyState(): FanOnlyState {
    if (!this.isFanOnlyActive())
      return 'inactive'
    return this.state.read(NEO_PATHS.live.amRunningFan) === true
      ? 'blowing'
      : 'idle'
  }

  /**
   * Turning fan-only on sends an atomic power+mode command (`FAN_ONLY_ON`), skipping the write
   * if already running fan-only. Turning it off powers the Master down only while in FAN mode;
   * an off-write while in another mode is a deliberate no-op (HomeKit flips Fanv2 off whenever
   * the thermostat moves away from FAN).
   */
  async setFanOnly(on: boolean): Promise<void> {
    this.ensureOnline()
    if (on) {
      if (this.isFanOnlyActive())
        return
      await this.runCommand(NeoCommand.FAN_ONLY_ON)
      return
    }
    if (this.state.read(NEO_PATHS.user.mode) === ClimateMode.FAN)
      await this.runCommand(NeoCommand.OFF)
  }

  /**
   * Explicit fan-off request (Matter FanControl `Off` / `0%`): powers down the Master in FAN
   * mode, and rejects with `invalid-state` while conditioning since the fan cannot be stopped
   * independently of the compressor.
   */
  async turnFanOff(): Promise<void> {
    this.ensureOnline()
    if (this.state.read(NEO_PATHS.user.mode) !== ClimateMode.FAN)
      throw new NeoControlError('invalid-state', 'Fan cannot be turned off independently of the system')
    await this.runCommand(NeoCommand.OFF)
  }

  isContinuousMode(): boolean {
    return this.state.read(NEO_PATHS.user.fanMode)?.endsWith('+CONT') ?? false
  }

  getBaseFanSpeed(): MasterFanSpeed | undefined {
    const raw = this.state.read(NEO_PATHS.user.fanMode)
    const base = raw?.replace('+CONT', '')
    switch (base) {
      case FanMode.LOW:
      case FanMode.MEDIUM:
      case FanMode.HIGH:
      case FanMode.AUTO:
        return base
      default:
        return undefined
    }
  }

  getRawFanMode(): string | undefined {
    return this.state.read(NEO_PATHS.user.fanMode)
  }

  /** Always preserves Continuous Mode (`+CONT`) when changing fan speed. */
  async setMasterFanSpeed(speed: MasterFanSpeed): Promise<void> {
    const continuous = this.isContinuousMode()
    await this.runCommand(FAN_SPEED_COMMAND[speed][continuous ? 1 : 0])
  }

  getMasterHeatSetpoint(): number | undefined {
    return this.state.read(NEO_PATHS.user.heatSetpoint)
  }

  getMasterCoolSetpoint(): number | undefined {
    return this.state.read(NEO_PATHS.user.coolSetpoint)
  }

  getMasterSetpointBounds(mode: 'heat' | 'cool'): { min: number, max: number } {
    return resolveSetpointBounds(this.state, mode)
  }

  async setMasterHeatSetpoint(tempC: number): Promise<void> {
    if (!Number.isFinite(tempC))
      throw new NeoControlError('invalid-value', `Invalid Master heating setpoint: ${tempC}`)
    await this.runCommand(NeoCommand.HEAT_SET_POINT, { heatTemp: tempC })
  }

  async setMasterCoolSetpoint(tempC: number): Promise<void> {
    if (!Number.isFinite(tempC))
      throw new NeoControlError('invalid-value', `Invalid Master cooling setpoint: ${tempC}`)
    await this.runCommand(NeoCommand.COOL_SET_POINT, { coolTemp: tempC })
  }

  getMasterTemperature(): number | undefined {
    return getUsableMasterTemp(this.state)
  }

  getMasterHumidity(): number | undefined {
    return getUsableMasterHumidity(this.state)
  }

  isCleanFilterAlert(): boolean {
    return this.state.read(NEO_PATHS.alerts.cleanFilter) === true
  }

  getModeSwitch(mode: ModeSwitchMode): boolean {
    switch (mode) {
      case 'continuousFan':
        return this.isContinuousMode()
      case 'away':
        return this.state.read(NEO_PATHS.user.awayMode) === true
      case 'quiet':
        return this.state.read(NEO_PATHS.user.quietMode) === true
      case 'turbo':
        return this.state.read(NEO_PATHS.user.turboEnabled) === true
    }
  }

  async setModeSwitch(mode: ModeSwitchMode, on: boolean): Promise<void> {
    if (mode === 'continuousFan') {
      const speed = this.getBaseFanSpeed() ?? FanMode.AUTO
      await this.runCommand(FAN_SPEED_COMMAND[speed][on ? 1 : 0])
      return
    }
    await this.runCommand(BOOLEAN_MODE_SWITCH_COMMAND[mode][on ? 1 : 0])
  }

  isAfterHoursEnabled(): boolean {
    return this.state.read(NEO_PATHS.user.afterHoursEnabled) === true
  }

  getAfterHoursDurationMinutes(): number {
    const raw = this.state.read(NEO_PATHS.user.afterHoursDuration) ?? AFTER_HOURS_LIMITS.defaultMinutes
    return clampAfterHoursMinutes(raw)
  }

  getAfterHoursDurationSeconds(): number {
    return this.getAfterHoursDurationMinutes() * AFTER_HOURS_LIMITS.secondsPerMinute
  }

  async setAfterHoursEnabled(enabled: boolean): Promise<void> {
    await this.runCommand(enabled ? NeoCommand.AFTER_HOURS_ON : NeoCommand.AFTER_HOURS_OFF)
  }

  async setAfterHoursDurationMinutes(minutes: number): Promise<number> {
    if (!Number.isFinite(minutes))
      throw new NeoControlError('invalid-value', `Invalid After-Hours duration: ${minutes}`)
    const duration = clampAfterHoursMinutes(minutes)
    await this.runCommand(NeoCommand.AFTER_HOURS_DURATION, { duration })
    return duration
  }

  async setAfterHoursDurationSeconds(seconds: number): Promise<number> {
    if (!Number.isFinite(seconds))
      throw new NeoControlError('invalid-value', `Invalid After-Hours duration (seconds): ${seconds}`)
    return this.setAfterHoursDurationMinutes(Math.round(seconds / AFTER_HOURS_LIMITS.secondsPerMinute))
  }

  async openAfterHours(durationSeconds?: number | null): Promise<void> {
    this.ensureOnline()
    if (durationSeconds !== null && durationSeconds !== undefined && durationSeconds > 0)
      await this.setAfterHoursDurationSeconds(durationSeconds)
    await this.setAfterHoursEnabled(true)
  }

  getZoneName(zoneIndex: number): string | undefined {
    return this.state.read(zonePath(zoneIndex, 'NV_Title'))
  }

  /**
   * Authoritative damper enablement from `UserAirconSettings.EnabledZones[zoneIndex]`.
   * Reflects the zone's enabled state directly even when Master is off (switch-mode semantics).
   */
  isZoneEnabled(zoneIndex: number): boolean {
    return this.state.read(NEO_PATHS.user.enabledZones)?.[zoneIndex] ?? false
  }

  /**
   * Effective zone conditioning state (thermostat / HeaterCooler semantics): always false
   * while Master is off. Optional `intent` overrides pre-command state after a write.
   */
  isZoneActive(zoneIndex: number, intent?: boolean): boolean {
    if (!this.isMasterOn())
      return false
    return intent ?? this.isZoneEnabled(zoneIndex)
  }

  getZoneOperatingState(zoneIndex: number): MasterOperatingState {
    if (!this.isZoneActive(zoneIndex))
      return 'inactive'
    return this.getMasterOperatingState()
  }

  getZoneTemperature(zoneIndex: number): number | undefined {
    return getUsableZoneTemp(this.state, zoneIndex)
  }

  getZoneHumidity(zoneIndex: number): number | undefined {
    return getUsableZoneHumidity(this.state, zoneIndex)
  }

  getZoneSensor(zoneIndex: number): ZoneSensorInfo {
    return resolveZoneSensor(this.state, zoneIndex)
  }

  getZoneHeatSetpoint(zoneIndex: number): number | undefined {
    return this.state.read(zonePath(zoneIndex, 'TemperatureSetpoint_Heat_oC'))
  }

  getZoneCoolSetpoint(zoneIndex: number): number | undefined {
    return this.state.read(zonePath(zoneIndex, 'TemperatureSetpoint_Cool_oC'))
  }

  getZoneSetpointBounds(zoneIndex: number, mode: 'heat' | 'cool'): { min: number, max: number } {
    return resolveSetpointBounds(this.state, mode, zoneIndex)
  }

  async setZoneEnabled(zoneIndex: number, enabled: boolean): Promise<void> {
    this.assertValidZoneIndex(zoneIndex)
    await this.runCommand(
      enabled ? NeoCommand.ZONE_ENABLE : NeoCommand.ZONE_DISABLE,
      { zoneIndex },
    )
  }

  /**
   * Clamps to live device setpoint bounds (`resolveSetpointBounds`) and nudges the Master
   * heating setpoint when device-reported Setpoint Variance (`resolveZoneVariance`) requires it.
   */
  async setZoneHeatSetpoint(zoneIndex: number, tempC: number): Promise<number> {
    return this.setZoneSetpoint(zoneIndex, 'heat', tempC)
  }

  /**
   * Clamps to live device setpoint bounds (`resolveSetpointBounds`) and nudges the Master
   * cooling setpoint when device-reported Setpoint Variance (`resolveZoneVariance`) requires it.
   */
  async setZoneCoolSetpoint(zoneIndex: number, tempC: number): Promise<number> {
    return this.setZoneSetpoint(zoneIndex, 'cool', tempC)
  }

  private async setZoneSetpoint(
    zoneIndex: number,
    mode: 'heat' | 'cool',
    tempC: number,
  ): Promise<number> {
    this.assertValidZoneIndex(zoneIndex)
    if (!Number.isFinite(tempC))
      throw new NeoControlError('invalid-value', `Invalid Zone ${mode} setpoint: ${tempC}`)
    this.ensureOnline()

    const bounds = resolveSetpointBounds(this.state, mode, zoneIndex)
    const target = Math.min(Math.max(tempC, bounds.min), bounds.max)

    const varianceSelector = mode === 'heat'
      ? (limits: UserSetpointLimits): [number | undefined, number | undefined] => [
          limits.VarianceBelowMasterHeat,
          limits.VarianceAboveMasterHeat,
        ]
      : (limits: UserSetpointLimits): [number | undefined, number | undefined] => [
          limits.VarianceBelowMasterCool,
          limits.VarianceAboveMasterCool,
        ]

    const [below, above] = resolveZoneVariance(this.state, varianceSelector)
    if (below > 0 || above > 0) {
      const master = mode === 'heat'
        ? this.state.read(NEO_PATHS.user.heatSetpoint)
        : this.state.read(NEO_PATHS.user.coolSetpoint)
      if (master !== undefined) {
        const min = below > 0
          ? master - below
          : Number.NEGATIVE_INFINITY
        const max = above > 0
          ? master + above
          : Number.POSITIVE_INFINITY
        if (target < min || target > max) {
          const nudgedMaster = target < min
            ? target + below
            : target - above
          if (mode === 'heat')
            await this.runCommand(NeoCommand.HEAT_SET_POINT, { heatTemp: nudgedMaster })
          else
            await this.runCommand(NeoCommand.COOL_SET_POINT, { coolTemp: nudgedMaster })
        }
      }
    }

    if (mode === 'heat')
      await this.runCommand(NeoCommand.ZONE_HEAT_SET_POINT, { heatTemp: target, zoneIndex })
    else
      await this.runCommand(NeoCommand.ZONE_COOL_SET_POINT, { coolTemp: target, zoneIndex })

    return target
  }

  private assertValidZoneIndex(zoneIndex: number): void {
    if (!Number.isInteger(zoneIndex) || zoneIndex < 0)
      throw new NeoControlError('invalid-value', `Invalid Zone index: ${zoneIndex}`)
  }

  private ensureOnline(): void {
    if (!this.state.cloudConnected)
      throw new NeoControlError('offline', 'ActronAir Master Controller is offline')
  }

  private async runCommand(
    command: NeoCommand,
    args?: Parameters<CommandQueue['run']>[1],
  ): Promise<void> {
    this.ensureOnline()
    let result: CommandResult
    try {
      result = await (args === undefined
        ? this.commands.run(command)
        : this.commands.run(command, args))
    }
    catch (error) {
      if (isTimeoutError(error))
        throw new NeoControlError('timeout', 'Command timed out waiting for ActronAir system', { cause: error })
      throw new NeoControlError('failed', 'Command failed to apply to ActronAir system', { cause: error })
    }

    if (result === CommandResult.FAILURE)
      throw new NeoControlError('rejected', 'Command failed to apply to ActronAir system')
    if (result !== CommandResult.SUCCESS)
      throw new NeoControlError('failed', 'Command failed to apply to ActronAir system')
  }
}
