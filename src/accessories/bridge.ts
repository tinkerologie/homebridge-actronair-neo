import type { API, PlatformAccessory } from 'homebridge'
import type { Discovered } from '../discovered.js'
import type { HapAccessoryContext, HapBinding } from './types.js'
import { PLATFORM_NAME, PLUGIN_NAME } from '../settings.js'
import { AfterHoursAccessory } from './afterHours.js'
import { MASTER_SERVICE_NAME_SUFFIXES, MasterAccessory } from './master.js'
import { ModeSwitchAccessory } from './modeSwitch.js'
import { OutdoorTempAccessory } from './outdoorTemp.js'
import { ZoneAccessory } from './zone.js'

export type { HapAccessoryContext, HapBinding }

/**
 * Returns true when this Homebridge instance can host bridged HAP platform accessories.
 * Honours Homebridge 2.5+ `isHapEnabled()` and `isHapExternalsOnly()` while remaining
 * compatible with Homebridge 2.0–2.4 hosts where those methods are absent.
 */
export function isBridgedHapSupported(api: API): boolean {
  return api.isHapEnabled?.() !== false && !api.isHapExternalsOnly?.()
}

/**
 * HAP requires an accessory name to start and end with a letter or number, and warns that a
 * name breaking that rule may stop the accessory being added in the Home app or leave it
 * unresponsive. Zone names come from whatever the user typed in the ActronAir app, where a
 * trailing space is easy to leave behind and invisible afterwards — so trim rather than
 * pass it through and let HomeKit misbehave. Interior punctuation is left alone; only the
 * edges matter to HAP.
 */
export function sanitizeAccessoryName(name: string, fallback: string): string {
  const trimmed = name.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '')
  return trimmed || fallback
}

/**
 * Deep HomeKit (HAP) bridge coordinator symmetric with `MatterBridge`.
 * Owns cached accessory tracking, Homebridge 2.5+ bridged HAP guards, legacy zone UUID
 * migration, stale service-name reconciliation (including exact Master sub-service suffix
 * exemptions), disposal-after-init wrapper replacement, and lifecycle teardown.
 */
export class HapBridge {
  public readonly isSupported: boolean
  public readonly accessories: PlatformAccessory[] = []
  private readonly bindings = new Map<string, HapBinding>()
  private disposed = false

  constructor(private readonly host: HapAccessoryContext) {
    this.isSupported = isBridgedHapSupported(host.api)
  }

  /** Record a cached HAP accessory restored by Homebridge before `didFinishLaunching`. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.host.log.info(`Loading accessory from cache: ${accessory.displayName}`)
    this.accessories.push(accessory)
  }

  /**
   * Reconcile discovered devices against bridged HAP platform accessories:
   * - skips cleanly without touching cached accessories when bridged HAP is disabled/externals-only or disposed;
   * - migrates legacy `zone-${index}-${title}` cached UUIDs without losing HomeKit room/scenes;
   * - disposes a previous wrapper only after its replacement initializes (so a failed rebuild
   *   keeps the cached accessory in `wanted` with its existing live subscription);
   * - reconciles stale service `Name` characteristics while preserving exact Master sub-service suffixes;
   * - prunes genuinely stale accessories and disposes their subscriptions.
   */
  sync(discovered: Discovered[]): void {
    if (!this.isSupported || this.disposed)
      return

    const wanted = new Set<string>()

    for (const device of discovered) {
      const uuid = this.resolveZoneUuid(device) ?? this.host.api.hap.uuid.generate(device.id)
      if (wanted.has(uuid)) {
        // Zone names are user-editable and can collide (including near-collisions like a
        // trailing space); the id already includes the zone index, so this only fires for
        // a genuine identity clash, which would otherwise silently drop an accessory.
        this.host.log.warn(`Two discovered accessories produced the same identity ("${device.displayName}") — one will not be shown in HomeKit. Check for duplicate zone names.`)
        continue
      }
      wanted.add(uuid)
      const existing = this.accessories.find(a => a.UUID === uuid)
      const PlatformAccessoryCtor = this.host.api.platformAccessory
      const accessory = existing ?? new PlatformAccessoryCtor(device.displayName, uuid)
      accessory.context.device = device

      // A cached accessory keeps the name it was registered under, so a rename in the
      // ActronAir app — or a name this plugin has since had to sanitise for HAP — would stay
      // stale forever, and HAP would keep warning about it on every restart.
      const renamed = Boolean(existing && accessory.displayName !== device.displayName)
      if (renamed)
        accessory.displayName = device.displayName

      try {
        // Keep the previous subscription usable if the replacement cannot initialize.
        const binding = this.build(device, accessory)
        this.bindings.get(uuid)?.dispose()
        this.bindings.set(uuid, binding)
      }
      catch (error) {
        // One broken accessory must not stop the others from registering.
        this.host.log.error(`Failed to initialize accessory "${device.displayName}": ${(error as Error).message}`)
        // A brand-new accessory has no services yet, so registering it would publish an empty
        // tile to HomeKit. Skip it; the next discovery retries. A cached one carries on below:
        // it stays in `wanted`, so it is never pruned, and keeps its cached services.
        if (!existing)
          continue
      }

      if (existing) {
        this.host.log.info(`Restoring accessory from cache: ${accessory.displayName}`)
        const staleServiceName = this.reconcileServiceNames(device, accessory)
        // Persist only on a real change; without the write the cache is rebuilt from the old
        // value on next shutdown, with it every restart would rewrite the cache for nothing.
        if (renamed || staleServiceName)
          this.host.api.updatePlatformAccessories([accessory])
      }
      else {
        this.host.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
        this.accessories.push(accessory)
      }
    }

    const stale = this.accessories.filter(a => !wanted.has(a.UUID))
    if (stale.length) {
      this.host.log.info(`Removing ${stale.length} accessories that are no longer present`)
      this.host.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale)
      for (const accessory of stale) {
        this.bindings.get(accessory.UUID)?.dispose()
        this.bindings.delete(accessory.UUID)
        const index = this.accessories.indexOf(accessory)
        if (index !== -1)
          this.accessories.splice(index, 1)
      }
    }
  }

  /** Tear down all live HAP bindings and prevent any further HAP sync work. */
  dispose(): void {
    this.disposed = true
    for (const binding of this.bindings.values())
      binding.dispose()
    this.bindings.clear()
  }

  /**
   * Reconciles each service's cached `Name` characteristic against `accessory.displayName`.
   * Exact derived names (`<name> Fan`, `<name> Filter`) are exempt only on `master`, so a
   * genuinely stale zone sub-service name is still corrected.
   */
  private reconcileServiceNames(device: Discovered, accessory: PlatformAccessory): boolean {
    const allowedServiceNames = new Set([accessory.displayName])
    if (device.kind === 'master') {
      for (const suffix of MASTER_SERVICE_NAME_SUFFIXES)
        allowedServiceNames.add(`${accessory.displayName} ${suffix}`)
    }
    let staleServiceName = false
    for (const service of accessory.services) {
      if (!service.testCharacteristic(this.host.Characteristic.Name))
        continue
      const name = service.getCharacteristic(this.host.Characteristic.Name).value
      if (typeof name === 'string' && allowedServiceNames.has(name))
        continue
      service.updateCharacteristic(this.host.Characteristic.Name, accessory.displayName)
      staleServiceName = true
    }
    return staleServiceName
  }

  /**
   * Migration for zone identity: a zone accessory already cached under the old
   * `zone-${index}-${title}` UUID must be adopted rather than orphaned when the id scheme
   * changes underneath it. A PlatformAccessory's UUID is fixed at construction, so migration
   * means *reusing* the existing accessory's UUID going forward — matched by `zoneIndex`.
   * Fresh installs (no cached match) fall through to `uuid.generate(device.id)` in the caller.
   */
  private resolveZoneUuid(device: Discovered): string | undefined {
    if (device.kind !== 'zone')
      return undefined
    const cached = this.accessories.find(a => a.context.device?.kind === 'zone' && a.context.device?.zoneIndex === device.zoneIndex)
    if (!cached)
      return undefined
    if (cached.UUID !== this.host.api.hap.uuid.generate(device.id) && !cached.context.zoneIdMigrated) {
      this.host.log.info(`Migrating zone ${device.zoneIndex} ("${device.displayName}") to the new stable identity — keeping the existing accessory (room placement, scenes and automations are preserved).`)
      cached.context.zoneIdMigrated = true
    }
    return cached.UUID
  }

  private build(device: Discovered, accessory: PlatformAccessory): HapBinding {
    switch (device.kind) {
      case 'master':
        return new MasterAccessory(this.host, accessory)
      case 'zone':
        return new ZoneAccessory(this.host, accessory, device.zoneIndex!)
      case 'away':
        return new ModeSwitchAccessory(this.host, accessory, 'away')
      case 'quiet':
        return new ModeSwitchAccessory(this.host, accessory, 'quiet')
      case 'continuousFan':
        return new ModeSwitchAccessory(this.host, accessory, 'continuousFan')
      case 'outdoorTemp':
        return new OutdoorTempAccessory(this.host, accessory)
      case 'afterHours':
        return new AfterHoursAccessory(this.host, accessory)
      case 'turbo':
        return new ModeSwitchAccessory(this.host, accessory, 'turbo')
    }
  }
}
