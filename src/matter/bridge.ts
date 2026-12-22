import type { API, MatterAccessory } from 'homebridge'
import type { Discovered } from '../discovered.js'
import type { CachedThermostatAttributes } from './thermostat.js'
import type { MatterBinding, MatterBridgeHost } from './types.js'
import { PLATFORM_NAME, PLUGIN_NAME } from '../settings.js'
import { buildMasterMatterAccessory } from './master.js'
import { buildOutdoorTempMatterAccessory } from './sensors.js'
import { buildSwitchMatterAccessory } from './switches.js'
import { extractCachedThermostatAttributes } from './thermostat.js'
import { buildAfterHoursMatterAccessory } from './valve.js'
import { buildZoneMatterAccessory } from './zone.js'

/**
 * Returns true when this Homebridge instance can host bridged Matter platform accessories.
 * Honours Homebridge 2.5+ `isMatterExternalsOnly()` so externals-only bridges skip bridged
 * Matter orchestration cleanly without touching cached accessories.
 */
export function isBridgedMatterSupported(api: API): boolean {
  return Boolean(
    api.isMatterAvailable?.()
    && api.isMatterEnabled?.()
    && !api.isMatterExternalsOnly?.()
    && api.matter,
  )
}

/**
 * Deep Matter bridge coordinator owning cached accessory tracking, single-session
 * registration tracking, cache restoration, atomic thermostat limit push, state-change
 * subscription, and lifecycle teardown behind a minimal configure / sync / dispose seam.
 */
export class MatterBridge {
  public readonly isSupported: boolean
  private readonly accessories = new Map<string, MatterAccessory>()
  private readonly bindings = new Map<string, MatterBinding>()
  /**
   * Matter UUIDs registered with Homebridge in *this* session. Homebridge restores cached
   * Matter endpoints with stub handlers and attaches the plugin's real ones only through
   * registerPlatformAccessories(); updatePlatformAccessories() merges metadata and never
   * re-binds handlers. So a cached accessory must be re-registered once per session, and
   * only an accessory already registered this session may be updated instead.
   */
  private readonly registered = new Set<string>()
  private readonly unsubscribeState?: () => void
  private disposed = false

  constructor(private readonly host: MatterBridgeHost) {
    this.isSupported = isBridgedMatterSupported(host.api)
    if (this.isSupported) {
      this.unsubscribeState = host.state.onChange((changed) => {
        for (const binding of this.bindings.values())
          this.pushState(binding, changed)
      })
    }
  }

  /** Record a cached Matter accessory restored by Homebridge before `didFinishLaunching`. */
  configureAccessory(accessory: MatterAccessory): void {
    this.host.log.info(`Loading Matter accessory from cache: ${accessory.displayName}`)
    this.accessories.set(accessory.UUID, accessory)
  }

  /**
   * Reconcile discovered devices against bridged Matter endpoints:
   * - reserves every discovered UUID before building so a build failure never prunes cache;
   * - re-registers cached accessories once per session and immediately pushes live state
   *   (with changed thermostat limits folded into the same atomic write as setpoints);
   * - updates metadata and refreshes state for endpoints already registered this session;
   * - removes stale tracking only after `unregisterPlatformAccessories` resolves.
   */
  async sync(discovered: Discovered[]): Promise<void> {
    if (!this.isSupported || this.disposed)
      return
    const matter = this.host.api.matter
    if (!matter)
      return

    interface PendingRegister {
      accessory: MatterAccessory
      binding: MatterBinding
      restored: boolean
      previousThermostat?: CachedThermostatAttributes
    }
    interface PendingUpdate {
      accessory: MatterAccessory
      binding: MatterBinding
      previousThermostat?: CachedThermostatAttributes
    }

    const wanted = new Set<string>()
    const toRegister: PendingRegister[] = []
    const toUpdate: PendingUpdate[] = []

    for (const device of discovered) {
      const uuid = matter.uuid.generate(`matter:${device.id}`)
      // Reserve the identity first so a build failure never unregisters a cached accessory.
      wanted.add(uuid)
      const existing = this.accessories.get(uuid)
      let built: { accessory: MatterAccessory, binding: MatterBinding }
      try {
        built = this.buildDevice(device, existing)
      }
      catch (error) {
        this.host.log.error(`Failed to build Matter accessory for "${device.displayName}": ${(error as Error).message}`)
        continue
      }

      const { accessory, binding } = built
      const previousThermostat = existing
        ? extractCachedThermostatAttributes(existing, matter)
        : undefined

      if (existing && this.registered.has(accessory.UUID)) {
        toUpdate.push({ accessory, binding, previousThermostat })
      }
      else {
        const restored = Boolean(existing)
        if (restored)
          this.host.log.info(`Restoring Matter accessory from cache: ${accessory.displayName}`)
        toRegister.push({
          accessory,
          binding,
          restored,
          previousThermostat,
        })
      }
    }

    if (toRegister.length > 0) {
      this.host.log.info(`Registering ${toRegister.length} Matter accessories`)
      try {
        await matter.registerPlatformAccessories(
          PLUGIN_NAME,
          PLATFORM_NAME,
          toRegister.map(item => item.accessory),
        )
        if (this.disposed)
          return
        // Commit bindings only after registration resolves so mid-registration state pushes
        // never call updateAccessoryState() on an unregistered endpoint.
        for (const item of toRegister) {
          this.accessories.set(item.accessory.UUID, item.accessory)
          this.registered.add(item.accessory.UUID)
          this.bindings.set(item.accessory.UUID, item.binding)
        }
        // A restored endpoint keeps its cached (pre-restart) cluster values; `clusters` only
        // seeds a brand-new accessory. Push the live state now, because NeoState already holds
        // it, so later polls see no diff and would otherwise never correct the stale values.
        for (const item of toRegister) {
          if (item.restored)
            this.refreshRestored(item.accessory.UUID, item.previousThermostat)
        }
      }
      catch (error) {
        this.host.log.error(`Failed to register Matter accessories: ${(error as Error).message}`)
      }
    }

    if (this.disposed)
      return

    if (toUpdate.length > 0) {
      try {
        await matter.updatePlatformAccessories(toUpdate.map(item => item.accessory))
        if (this.disposed)
          return
        // Commit updated metadata/clusters and bindings only after Homebridge accepts the
        // update so a failed update leaves prior bindings and cached limits untouched.
        for (const item of toUpdate) {
          this.accessories.set(item.accessory.UUID, item.accessory)
          this.bindings.set(item.accessory.UUID, item.binding)
        }
        // update() merges metadata only; the endpoint keeps the limits it was registered with.
        for (const item of toUpdate)
          this.refreshRestored(item.accessory.UUID, item.previousThermostat)
      }
      catch (error) {
        this.host.log.error(`Failed to update Matter accessories: ${(error as Error).message}`)
      }
    }

    if (this.disposed)
      return

    const stale: MatterAccessory[] = []
    for (const [uuid, acc] of this.accessories.entries()) {
      if (!wanted.has(uuid)) {
        stale.push(acc)
      }
    }

    if (stale.length > 0) {
      this.host.log.info(`Removing ${stale.length} Matter accessories that are no longer present`)
      try {
        await matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale)
        if (this.disposed)
          return
        for (const acc of stale) {
          this.accessories.delete(acc.UUID)
          this.bindings.delete(acc.UUID)
          this.registered.delete(acc.UUID)
        }
      }
      catch (error) {
        this.host.log.error(`Failed to unregister stale Matter accessories: ${(error as Error).message}`)
      }
    }
  }

  /** Tear down state subscription and prevent any further in-flight or future Matter work. */
  dispose(): void {
    this.disposed = true
    this.unsubscribeState?.()
    this.bindings.clear()
  }

  private buildDevice(
    device: Discovered,
    cached: MatterAccessory | undefined,
  ): { accessory: MatterAccessory, binding: MatterBinding } {
    switch (device.kind) {
      case 'master':
        return buildMasterMatterAccessory(this.host, device)
      case 'zone':
        return buildZoneMatterAccessory(this.host, device, cached)
      case 'away':
      case 'quiet':
      case 'continuousFan':
      case 'turbo':
        return buildSwitchMatterAccessory(this.host, device, device.kind)
      case 'outdoorTemp':
        return buildOutdoorTempMatterAccessory(this.host, device)
      case 'afterHours':
        return buildAfterHoursMatterAccessory(this.host, device)
      default:
        throw new Error(`Unsupported Matter device kind: ${(device as { kind: string }).kind}`)
    }
  }

  /**
   * Bring an endpoint that outlived its build (restored from cache, or updated in place) up to
   * date with one full-state push, which also carries any changed thermostat limits in the same
   * write as the setpoints (see changedLimits()).
   */
  private refreshRestored(uuid: string, previousThermostat: CachedThermostatAttributes | undefined): void {
    this.pushState(this.bindings.get(uuid), new Set(['*']), previousThermostat ?? {})
  }

  /** Push changed paths to one Matter binding; a failure is logged, never thrown. */
  private pushState(
    binding: MatterBinding | undefined,
    changed: Set<string>,
    restoredFrom?: CachedThermostatAttributes,
  ): void {
    if (!binding)
      return
    try {
      binding.update(changed, restoredFrom)
    }
    catch (error) {
      this.host.log.error(`Failed to update Matter accessory "${binding.accessory.displayName}": ${(error as Error).message}`)
    }
  }
}
