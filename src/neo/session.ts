import type { Logging } from 'homebridge'
import type mqttPkg from 'mqtt'
import type { NeoConfig } from '../config.js'
import type { NeoCapabilities } from './capabilities.js'
import type { StatusTree } from './schemas.js'
import { NeoAuth, NeoAuthRevokedError } from './auth.js'
import { deriveCapabilities } from './capabilities.js'
import { CommandQueue } from './commands.js'
import { NeoHvacController } from './controller.js'
import { NeoMqtt } from './mqtt.js'
import { NeoNoStatusError, NeoRest } from './rest.js'
import { NEO_PATHS } from './schemas.js'
import { NeoState } from './state.js'
import { CommandResult } from './types.js'

const DEFAULT_BASE_URL = 'https://nimbus.actronair.com.au'

/** REST poll cadence used once push updates are healthy — polling never stops, just slows down. */
export const PUSH_HEALTHY_POLL_MS = 5 * 60 * 1000

/** Consecutive failed polls before the failure is raised from debug to a visible warning. */
const POLL_FAILURE_WARN_AFTER = 3

/** Optional transport adapters injected at the session seam (used by tests and custom hosts). */
export interface NeoSessionTransport {
  baseUrl?: string
  fetchImpl?: typeof fetch
  connectImpl?: typeof mqttPkg.connect
  retryDelayMs?: number
  timeoutMs?: number
  commandDebounceMs?: number
  setpointDebounceMs?: number
}

export interface NeoDiscoveryResult {
  readonly serial: string
  readonly status: {
    readonly isOnline: boolean
    readonly lastKnownState: StatusTree
  }
  readonly capabilities: NeoCapabilities
}

export interface NeoSessionOptions {
  readonly cfg: NeoConfig
  readonly log: Logging
  readonly transport?: NeoSessionTransport
  /**
   * Invoked after each successful cloud discovery (both initial startup and recovery on a
   * retry poll) so the host platform can reconcile HAP and Matter accessories before polling.
   */
  readonly onDiscovered?: (discovery: NeoDiscoveryResult) => Promise<void> | void
}

function hasEnabledZonesPath(changed: Set<string>): boolean {
  const prefix = NEO_PATHS.user.enabledZones
  for (const path of changed) {
    if (path === prefix || path.startsWith(`${prefix}[`))
      return true
  }
  return false
}

/**
 * Deep ActronAir Neo cloud session owning OAuth2 auth, REST client, MQTT push overlay,
 * authoritative state tree, command queue, HVAC controller wiring, candidate system discovery,
 * adaptive single-timer polling, single-owner cloud-connectivity transitions, single-hook
 * `EnabledZones` reconciliation, and one idempotent `close()` teardown.
 */
export class NeoSession {
  public readonly state = new NeoState()
  public readonly controller: NeoHvacController

  private readonly auth?: NeoAuth
  private readonly rest?: NeoRest
  private commands?: CommandQueue
  private commandsSerial?: string
  private mqtt?: NeoMqtt
  private currentSerial = ''
  private currentCapabilities?: NeoCapabilities
  private pollTimer?: NodeJS.Timeout
  /**
   * Guards against an overlapping poll (retries/timeouts can make one run longer than
   * the poll interval) wasting requests against the cloud's ~20/min rate limit.
   */
  private polling = false
  private closed = false
  /** Consecutive poll failures — see poll(). */
  private pollFailures = 0
  /** The re-link message is actionable exactly once, not once every poll until the user acts. */
  private revokedLogged = false
  private syncedThisReplace = false
  private readonly unsubscribeEnabledZones: () => void

  constructor(private readonly opts: NeoSessionOptions) {
    const baseUrl = opts.transport?.baseUrl ?? DEFAULT_BASE_URL

    if (opts.cfg.refreshToken) {
      this.auth = new NeoAuth({
        baseUrl,
        clientId: opts.cfg.clientId,
        refreshToken: opts.cfg.refreshToken,
        log: opts.log,
        fetchImpl: opts.transport?.fetchImpl,
        timeoutMs: opts.transport?.timeoutMs,
      })
      this.rest = new NeoRest({
        baseUrl,
        auth: this.auth,
        log: opts.log,
        fetchImpl: opts.transport?.fetchImpl,
        retryDelayMs: opts.transport?.retryDelayMs,
        timeoutMs: opts.transport?.timeoutMs,
      })
    }

    this.controller = new NeoHvacController({
      state: this.state,
      commands: {
        run: (command, args) => {
          if (!this.commands)
            return Promise.resolve(CommandResult.API_ERROR)
          return this.commands.run(command, args)
        },
      },
    })

    // Single hook keeping CommandQueue's local EnabledZones array in step with whatever
    // transport last updated state (discovery, REST poll, MQTT full-status, or MQTT delta).
    // syncEnabledZones() keeps its own guard against clobbering a pending or dispatching toggle.
    this.unsubscribeEnabledZones = this.state.onChange((changed) => {
      if (changed.has('*') || hasEnabledZonesPath(changed)) {
        this.syncedThisReplace = true
        this.syncEnabledZones()
      }
    })
  }

  /** Whether an ActronAir account refresh token is configured. */
  get linked(): boolean {
    return this.rest !== undefined
  }

  /** True once `close()` has been called. */
  get isClosed(): boolean {
    return this.closed
  }

  /** Serial of the discovered system, or `''` before discovery succeeds. */
  get serial(): string {
    return this.currentSerial
  }

  /** Capabilities derived on the latest successful discovery. */
  get capabilities(): NeoCapabilities | undefined {
    return this.currentCapabilities
  }

  /**
   * Discover the target ActronAir system, seed state/capabilities/commands, start the MQTT
   * push overlay, invoke `onDiscovered`, and schedule the adaptive poll loop.
   *
   * Failed discovery never throws: it logs, preserves cached accessories, and schedules
   * polling so the next tick retries discovery automatically.
   */
  async discover(): Promise<boolean> {
    if (this.closed)
      return false
    if (!this.auth || !this.rest) {
      this.opts.log.warn(
        'ActronAir account is not linked — open the plugin settings and link your account to start the plugin.',
      )
      return false
    }

    let found: { serial: string, status: Awaited<ReturnType<NeoRest['getStatus']>> } | undefined
    try {
      const systems = await this.rest.getSystems()
      if (this.closed)
        return false

      const list = systems._embedded['ac-system']
      // With a configured serial, that system or nothing. Without one, the first system that
      // actually reports state: an account can keep a replaced controller linked, whose status
      // is permanently null, and blindly taking list[0] would then fail discovery forever.
      const candidates = this.opts.cfg.deviceSerial
        ? list.filter(s => s.serial === this.opts.cfg.deviceSerial)
        : list
      if (!candidates.length) {
        throw new Error(this.opts.cfg.deviceSerial
          ? `No system matching serial ${this.opts.cfg.deviceSerial}`
          : 'No ActronAir systems found on this account')
      }

      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]
        try {
          found = { serial: candidate.serial, status: await this.rest.getStatus(candidate.serial) }
          break
        }
        catch (error) {
          if (this.closed)
            return false
          if (!(error instanceof NeoNoStatusError) || this.opts.cfg.deviceSerial || i === candidates.length - 1)
            throw error
          this.opts.log.debug(`Skipping system ${candidate.serial}: ${error.message}`)
        }
      }
      if (this.closed || !found)
        return false
    }
    catch (error) {
      if (this.closed)
        return false
      // CRITICAL: a failed discovery must never remove cached accessories, or a cloud
      // outage would wipe the user's HomeKit/Matter rooms and automations.
      this.opts.log.error(`Device discovery failed: ${(error as Error).message}`)
      this.opts.log.error('Keeping existing accessories. The plugin will retry on the next poll.')
      this.schedulePoll()
      return false
    }

    const { serial, status } = found
    this.currentSerial = serial
    this.ensureCommands(this.rest, serial)
    this.setCloudConnected(status.isOnline)
    this.replaceStateAndSyncZones(status.lastKnownState)

    const capabilities = deriveCapabilities(this.state)
    this.currentCapabilities = capabilities
    this.opts.log.info(
      `Detected ${capabilities.model}`
      + ` (indoor: ${capabilities.indoorModel ?? 'unknown'}, outdoor: ${capabilities.outdoorFamily ?? 'unknown'}`
      + `${capabilities.capacityKw
        ? `, ${capabilities.capacityKw}kW`
        : ''}).`
        + ` Modes: ${Object.entries(capabilities.modes).filter(([, on]) => on).map(([mode]) => mode).join(', ')}.`
        + ` Fan speeds: ${capabilities.fanSpeeds.join(', ')}.`
        + ` Turbo: ${capabilities.supportsTurbo}, VFT: ${capabilities.supportsVft},`
        + ` quiet mode: ${capabilities.quietModeAvailable}, outdoor temp: ${capabilities.outdoorTempUsable}.`,
    )

    this.startPush(this.auth, this.rest)

    if (this.opts.onDiscovered) {
      try {
        await this.opts.onDiscovered({
          serial,
          status,
          capabilities,
        })
      }
      catch (error) {
        if (!this.closed)
          this.opts.log.error(`Post-discovery sync failed: ${(error as Error).message}`)
      }
    }

    if (this.closed)
      return false

    this.schedulePoll()
    return true
  }

  /**
   * Perform a single REST status poll (or retry discovery if initial discovery failed).
   * Plain REST polls replace state without the MQTT zone-wipe safeguard so a genuine
   * zero-zone transition can never stay wedged.
   */
  async poll(): Promise<void> {
    if (this.closed || !this.rest || this.polling)
      return
    this.polling = true
    try {
      // A failed initial discovery (e.g. cloud down at Homebridge boot) leaves serial/commands
      // unset. Retry discovery here instead of silently doing nothing forever — otherwise the
      // plugin never recovers without a restart.
      if (!this.currentSerial || !this.commands) {
        const ok = await this.discover()
        if (ok)
          this.clearFailureCounters()
        return
      }
      const status = await this.rest.getStatus(this.currentSerial)
      if (this.closed)
        return
      this.setCloudConnected(status.isOnline)
      this.replaceStateAndSyncZones(status.lastKnownState)
      this.clearFailureCounters()
    }
    catch (error) {
      if (this.closed)
        return
      // A failed poll means we no longer know the cloud is reachable — leaving cloudConnected
      // true would let the controller wave a write through against a connection that's
      // actually down. Clear it so the guard means something; it's restored as soon as a
      // poll, discovery, or MQTT-triggered REST resync succeeds.
      this.setCloudConnected(false)
      this.pollFailures++
      const message = (error as Error).message
      if (error instanceof NeoAuthRevokedError) {
        if (!this.revokedLogged) {
          this.opts.log.error(message)
          this.revokedLogged = true
        }
      }
      else if (this.pollFailures >= POLL_FAILURE_WARN_AFTER) {
        this.opts.log.warn(`Status refresh has failed ${this.pollFailures} times in a row, serving cached state: ${message}`)
      }
      else {
        this.opts.log.debug(`Status refresh failed, serving cached state: ${message}`)
      }
    }
    finally {
      this.polling = false
    }
  }

  /**
   * Idempotent unified teardown: stops adaptive polling, disconnects MQTT, aborts in-flight
   * REST calls and retry waits, cancels pending debounced commands, and removes internal
   * state listeners. Prevents any post-await continuation from restarting work.
   */
  close(): void {
    if (this.closed)
      return
    this.closed = true
    clearTimeout(this.pollTimer)
    this.pollTimer = undefined
    this.mqtt?.stop()
    this.rest?.close()
    this.commands?.cancelPending()
    this.unsubscribeEnabledZones()
  }

  /** Single owner of all `cloudConnected` transitions across discovery, polling, and MQTT resync. */
  private setCloudConnected(online: boolean): void {
    this.state.setCloudConnected(online)
  }

  private ensureCommands(rest: NeoRest, serial: string): void {
    if (this.commands && this.commandsSerial === serial)
      return
    this.commands?.cancelPending()
    this.commands = new CommandQueue({
      rest,
      serial,
      log: this.opts.log,
      commandDebounceMs: this.opts.transport?.commandDebounceMs,
      setpointDebounceMs: this.opts.transport?.setpointDebounceMs,
    })
    this.commandsSerial = serial
  }

  private replaceStateAndSyncZones(next: StatusTree): void {
    this.syncedThisReplace = false
    this.state.replace(next)
    if (!this.syncedThisReplace)
      this.syncEnabledZones()
  }

  private syncEnabledZones(): void {
    this.commands?.syncEnabledZones(this.state.read(NEO_PATHS.user.enabledZones) ?? [])
  }

  private clearFailureCounters(): void {
    this.pollFailures = 0
    this.revokedLogged = false
  }

  /**
   * Connects the MQTT push transport once per session lifetime — always on, matching the
   * reference HA integration. Never blocks startup and never throws: every failure inside
   * NeoMqtt is caught, logged and retried with backoff while REST polling continues.
   */
  private startPush(auth: NeoAuth, rest: NeoRest): void {
    if (this.mqtt)
      return
    this.mqtt = new NeoMqtt({
      rest,
      auth,
      state: this.state,
      serial: this.currentSerial,
      log: this.opts.log,
      connectImpl: this.opts.transport?.connectImpl,
      // Re-time the poll loop the instant push's health flips, rather than waiting for the
      // next scheduled tick to notice.
      onHealthChange: () => this.schedulePoll(),
      onCloudConnected: online => this.setCloudConnected(online),
    })
    void this.mqtt.start()
  }

  /**
   * Single adaptive poll loop for the whole session. Self-reschedules on a `setTimeout`
   * (never `setInterval`) so the interval widens to `PUSH_HEALTHY_POLL_MS` while MQTT push
   * is healthy and snaps back to `cfg.refreshIntervalMs` the instant push drops or goes stale.
   */
  private schedulePoll(): void {
    if (this.closed)
      return
    clearTimeout(this.pollTimer)
    const interval = this.mqtt?.healthy
      ? PUSH_HEALTHY_POLL_MS
      : this.opts.cfg.refreshIntervalMs
    this.pollTimer = setTimeout(() => {
      void this.poll().finally(() => this.schedulePoll())
    }, interval)
  }
}
