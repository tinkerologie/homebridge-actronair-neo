import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  MatterAccessory,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge'
import type { DisposableAccessory } from './accessories/disposable.js'
import type { NeoConfig } from './config.js'
import type { NeoCapabilities } from './neo/capabilities.js'
import type { NeoHvacController } from './neo/controller.js'
import type { NeoDiscoveryResult, NeoSessionTransport } from './neo/session.js'
import type { NeoState } from './neo/state.js'
import { AfterHoursAccessory } from './accessories/afterHours.js'
import { MASTER_SERVICE_NAME_SUFFIXES, MasterAccessory } from './accessories/master.js'
import { ModeSwitchAccessory } from './accessories/modeSwitch.js'
import { OutdoorTempAccessory } from './accessories/outdoorTemp.js'
import { ZoneAccessory } from './accessories/zone.js'
import { parseConfig } from './config.js'
import { MatterBridge } from './matter/bridge.js'
import { NeoSession } from './neo/session.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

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
 * Homebridge gates `log.debug` on its own global `-D` flag, so the plugin's `debug` config
 * option would otherwise do nothing at all. Routing debug through `info` when it's set is
 * what makes the option real — without touching Homebridge's own behaviour when it isn't.
 * Every collaborator (NeoSession, NeoRest, NeoAuth, NeoMqtt, CommandQueue, accessories) is
 * handed this same wrapped logger, or the option would only half-work.
 */
function withDebugLogging(log: Logging): Logging {
  return new Proxy(log, {
    get: (target, prop, receiver) =>
      prop === 'debug'
        ? target.info.bind(target)
        : Reflect.get(target, prop, receiver),
  })
}

/**
 * Deliberately no accessory `category`. It looks like the way to get a proper air-conditioner
 * icon instead of a generic one, but `Accessory.toHAP()` emits only `{ aid, services }` — a
 * bridged accessory's category never reaches HomeKit, which derives the icon from the services
 * instead. Category only travels in the mDNS advertisement of a *standalone* accessory
 * (`publishExternalAccessories`, which needs its own pairing). Setting it here would be inert
 * code that reads as a feature.
 */
export interface Discovered {
  id: string
  displayName: string
  kind: 'master' | 'zone' | 'away' | 'quiet' | 'continuousFan' | 'outdoorTemp' | 'afterHours' | 'turbo'
  zoneIndex?: number
}

export class ActronAirNeoPlatform implements DynamicPlatformPlugin {
  public readonly log: Logging
  public readonly Service: typeof Service
  public readonly Characteristic: typeof Characteristic
  public readonly accessories: PlatformAccessory[] = []
  public readonly isHapSupported: boolean
  public readonly isMatterSupported: boolean
  public readonly state: NeoState
  public readonly controller: NeoHvacController
  public readonly cfg: NeoConfig

  private readonly session: NeoSession
  private readonly matterBridge: MatterBridge
  private readonly hapBindings = new Map<string, DisposableAccessory>()
  private skippedSessionLogged = false

  constructor(
    log: Logging,
    config: PlatformConfig,
    public readonly api: API,
    transport?: NeoSessionTransport,
  ) {
    this.Service = api.hap.Service
    this.Characteristic = api.hap.Characteristic
    this.cfg = parseConfig(config)
    this.log = this.cfg.debug
      ? withDebugLogging(log)
      : log
    for (const warning of this.cfg.warnings)
      this.log.warn(warning)

    this.isHapSupported = isBridgedHapSupported(api)
    this.session = new NeoSession({
      cfg: this.cfg,
      log: this.log,
      transport,
      onDiscovered: discovery => this.handleDiscovered(discovery),
    })
    this.state = this.session.state
    this.controller = this.session.controller

    this.matterBridge = new MatterBridge(this)
    this.isMatterSupported = this.matterBridge.isSupported
    this.log.info(`Matter support: ${this.isMatterSupported ? 'enabled' : 'disabled'}`)

    this.api.on('didFinishLaunching', () => {
      this.discoverDevices().catch((error: unknown) => {
        this.log.error(`Unexpected error during device discovery: ${(error as Error).message}`)
      })
    })
    this.api.on('shutdown', () => {
      this.session.close()
      for (const binding of this.hapBindings.values())
        binding.dispose()
      this.hapBindings.clear()
      this.matterBridge.dispose()
    })
  }

  get serial(): string {
    return this.session.serial
  }

  get capabilities(): NeoCapabilities | undefined {
    return this.session.capabilities
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info(`Loading accessory from cache: ${accessory.displayName}`)
    this.accessories.push(accessory)
  }

  configureMatterAccessory(accessory: MatterAccessory): void {
    this.matterBridge.configureAccessory(accessory)
  }

  async discoverDevices(): Promise<void> {
    if (this.session.isClosed)
      return
    if (!this.isHapSupported && !this.isMatterSupported) {
      if (!this.skippedSessionLogged) {
        this.skippedSessionLogged = true
        this.log.info('Both bridged HAP and bridged Matter are disabled or externals-only — skipping ActronAir cloud session.')
      }
      return
    }
    await this.session.discover()
  }

  private async handleDiscovered(discovery: NeoDiscoveryResult): Promise<void> {
    if (this.session.isClosed)
      return

    const { serial, status, capabilities } = discovery
    const discovered: Discovered[] = [
      // Sanitised like a zone name: `name` is free text in config.json, and it now seeds the
      // fan service's ConfiguredName as well as its own — HAP validates both.
      {
        id: serial,
        displayName: sanitizeAccessoryName(this.cfg.name, 'ActronAir Neo'),
        kind: 'master',
      },
      { id: 'neo-away-mode', displayName: 'Away Mode', kind: 'away' },
      // Only registered when the unit reports QuietModeEnabled — see NeoCapabilities.
      ...(capabilities.quietModeAvailable
        ? [
            { id: 'neo-quiet-mode', displayName: 'Quiet Mode', kind: 'quiet' as const },
          ]
        : []),
      { id: 'neo-continuous-fan-mode', displayName: 'Continuous Mode', kind: 'continuousFan' },
      { id: 'neo-after-hours-mode', displayName: 'After Hours', kind: 'afterHours' },
      // Only registered when the reading is usable — see NeoCapabilities.outdoorTempUsable.
      // A sentinel (3000), sensor error, or implausible value would otherwise permanently
      // stick an invalid CurrentTemperature accessory in HomeKit.
      ...(capabilities.outdoorTempUsable
        ? [
            { id: 'neo-outdoor-temp', displayName: 'Outdoor Temperature', kind: 'outdoorTemp' as const },
          ]
        : []),
      // Only registered when the unit reports TurboMode.Supported — exposing a control
      // the hardware can't honour would give a switch that silently does nothing.
      ...(capabilities.supportsTurbo
        ? [
            { id: 'neo-turbo-mode', displayName: 'Turbo Mode', kind: 'turbo' as const },
          ]
        : []),
      ...status.lastKnownState.RemoteZoneInfo
        .map((zone, zoneIndex) => ({ zone, zoneIndex }))
        .filter(({ zone }) => zone.NV_Exists && zone.NV_Title)
        .map(({ zone, zoneIndex }) => ({
          // Index-only, deliberately not including NV_Title: RemoteZoneInfo is a fixed-size
          // array keyed by physical zone slot, and the name is user-editable in the ActronAir
          // app — folding it into the identity meant a rename orphaned the HomeKit accessory
          // (lost room placement, scenes, automations). See syncAccessories() for migration
          // of accessories cached under the old `zone-${index}-${title}` scheme.
          id: `zone-${zoneIndex}`,
          displayName: sanitizeAccessoryName(zone.NV_Title as string, `Zone ${zoneIndex + 1}`),
          kind: 'zone' as const,
          zoneIndex,
        })),
    ]

    // Accessory construction touches real HAP characteristics and can throw.
    // That must never propagate out of discovery — it runs in its own protected region so
    // a bad accessory logs and is skipped rather than crashing the platform.
    try {
      if (this.session.isClosed)
        return
      this.syncAccessories(discovered)
    }
    catch (error) {
      this.log.error(`Accessory sync failed: ${(error as Error).message}`)
    }

    if (this.matterBridge.isSupported && !this.session.isClosed) {
      try {
        await this.matterBridge.sync(discovered)
      }
      catch (error) {
        this.log.error(`Matter accessory sync failed: ${(error as Error).message}`)
      }
    }
  }

  private syncAccessories(discovered: Discovered[]): void {
    const wanted = new Set<string>()

    for (const device of discovered) {
      const uuid = this.resolveZoneUuid(device) ?? this.api.hap.uuid.generate(device.id)
      if (wanted.has(uuid)) {
        // Zone names are user-editable and can collide (including near-collisions like a
        // trailing space); the id already includes the zone index, so this only fires for
        // a genuine identity clash, which would otherwise silently drop an accessory.
        this.log.warn(`Two discovered accessories produced the same identity ("${device.displayName}") — one will not be shown in HomeKit. Check for duplicate zone names.`)
        continue
      }
      wanted.add(uuid)
      const existing = this.accessories.find(a => a.UUID === uuid)
      const PlatformAccessoryCtor = this.api.platformAccessory
      const accessory = existing ?? new PlatformAccessoryCtor(device.displayName, uuid)
      accessory.context.device = device

      // A cached accessory keeps the name it was registered under, so a rename in the
      // ActronAir app — or a name this plugin has since had to sanitise for HAP — would stay
      // stale forever, and HAP would keep warning about it on every restart.
      const renamed = existing && accessory.displayName !== device.displayName
      if (renamed)
        accessory.displayName = device.displayName

      try {
        // Keep the previous subscription usable if the replacement cannot initialize.
        const binding = this.build(device, accessory)
        this.hapBindings.get(uuid)?.dispose()
        this.hapBindings.set(uuid, binding)
      }
      catch (error) {
        // One broken accessory must not stop the others from registering.
        this.log.error(`Failed to initialize accessory "${device.displayName}": ${(error as Error).message}`)
        // A brand-new accessory has no services yet, so registering it would publish an empty
        // tile to HomeKit. Skip it; the next discovery retries. A cached one carries on below:
        // it stays in `wanted`, so it is never pruned, and keeps its cached services.
        if (!existing)
          continue
      }

      if (existing) {
        this.log.info(`Restoring accessory from cache: ${accessory.displayName}`)
        // Each service carries its own cached Name. Accessories set it on the service they own,
        // but a zone also has temperature/humidity/battery services whose names would keep a
        // stale value in the Home app. Reconcile every service against displayName rather than
        // only when displayName itself just changed — once displayName has been corrected on an
        // earlier run, that condition is false while the service names are still wrong.
        // Names a service is allowed to carry: the accessory's own, plus the ones an accessory
        // deliberately derives from it (MasterAccessory names its fan-only and filter services
        // "<name> Fan"/"<name> Filter"). Reconciling those away would leave several
        // identically-named tiles in the Home app. Exact names rather than a prefix test, and
        // only for the accessory that actually owns them: either shortcut would exempt a
        // genuinely stale name (a zone renamed "Study Fan" → "Study" keeps sub-services cached
        // as "Study Fan"), which is the drift this loop exists to fix.
        const allowedServiceNames = new Set([accessory.displayName])
        if (device.kind === 'master') {
          for (const suffix of MASTER_SERVICE_NAME_SUFFIXES)
            allowedServiceNames.add(`${accessory.displayName} ${suffix}`)
        }
        let staleServiceName = false
        for (const service of accessory.services) {
          if (!service.testCharacteristic(this.Characteristic.Name))
            continue
          const name = service.getCharacteristic(this.Characteristic.Name).value
          if (typeof name === 'string' && allowedServiceNames.has(name))
            continue
          service.updateCharacteristic(this.Characteristic.Name, accessory.displayName)
          staleServiceName = true
        }
        // Persist only on a real change; without the write the cache is rebuilt from the old
        // value on next shutdown, with it every restart would rewrite the cache for nothing.
        if (renamed || staleServiceName)
          this.api.updatePlatformAccessories([accessory])
      }
      else {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
        this.accessories.push(accessory)
      }
    }

    const stale = this.accessories.filter(a => !wanted.has(a.UUID))
    if (stale.length) {
      this.log.info(`Removing ${stale.length} accessories that are no longer present`)
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale)
      for (const accessory of stale) {
        this.hapBindings.get(accessory.UUID)?.dispose()
        this.hapBindings.delete(accessory.UUID)
        const index = this.accessories.indexOf(accessory)
        if (index !== -1)
          this.accessories.splice(index, 1)
      }
    }
  }

  /**
   * Migration for zone identity (see the `id` comment above): a zone accessory already
   * cached under the old `zone-${index}-${title}` UUID must be adopted rather than orphaned
   * when the id scheme changes underneath it. A PlatformAccessory's UUID is fixed at
   * construction, so migration means *reusing* the existing accessory's UUID going forward
   * rather than recomputing one — matched by zoneIndex, the one thing both schemes agree on
   * for the same physical zone slot. Fresh installs (no cached match) fall through to
   * `uuid.generate(device.id)` in the caller.
   */
  private resolveZoneUuid(device: Discovered): string | undefined {
    if (device.kind !== 'zone')
      return undefined
    const cached = this.accessories.find(a => a.context.device?.kind === 'zone' && a.context.device?.zoneIndex === device.zoneIndex)
    if (!cached)
      return undefined
    // The adopted UUID can never equal a freshly generated new-scheme one — that's the whole
    // point of keeping the old identity — so this condition alone would fire on every restart
    // forever. `zoneIdMigrated` is persisted on the accessory's context (saved with the cached
    // accessory) so the log only fires once, at the restart where the adoption actually happens.
    if (cached.UUID !== this.api.hap.uuid.generate(device.id) && !cached.context.zoneIdMigrated) {
      this.log.info(`Migrating zone ${device.zoneIndex} ("${device.displayName}") to the new stable identity — keeping the existing accessory (room placement, scenes and automations are preserved).`)
      cached.context.zoneIdMigrated = true
    }
    return cached.UUID
  }

  private build(device: Discovered, accessory: PlatformAccessory): DisposableAccessory {
    switch (device.kind) {
      case 'master':
        return new MasterAccessory(this, accessory)
      case 'zone':
        return new ZoneAccessory(this, accessory, device.zoneIndex!)
      case 'away':
        return new ModeSwitchAccessory(this, accessory, 'away')
      case 'quiet':
        return new ModeSwitchAccessory(this, accessory, 'quiet')
      case 'continuousFan':
        return new ModeSwitchAccessory(this, accessory, 'continuousFan')
      case 'outdoorTemp':
        return new OutdoorTempAccessory(this, accessory)
      case 'afterHours':
        return new AfterHoursAccessory(this, accessory)
      case 'turbo':
        return new ModeSwitchAccessory(this, accessory, 'turbo')
    }
  }
}
