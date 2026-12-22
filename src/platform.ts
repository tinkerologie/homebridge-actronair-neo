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
import type { NeoConfig } from './config.js'
import type { Discovered } from './discovered.js'
import type { NeoCapabilities } from './neo/capabilities.js'
import type { NeoHvacController } from './neo/controller.js'
import type { NeoDiscoveryResult, NeoSessionTransport } from './neo/session.js'
import type { NeoState } from './neo/state.js'
import { HapBridge, sanitizeAccessoryName } from './accessories/bridge.js'
import { parseConfig } from './config.js'
import { MatterBridge } from './matter/bridge.js'
import { NeoSession } from './neo/session.js'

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

export class ActronAirNeoPlatform implements DynamicPlatformPlugin {
  public readonly log: Logging
  public readonly Service: typeof Service
  public readonly Characteristic: typeof Characteristic
  public readonly isHapSupported: boolean
  public readonly isMatterSupported: boolean
  public readonly state: NeoState
  public readonly controller: NeoHvacController
  public readonly cfg: NeoConfig

  private readonly session: NeoSession
  private readonly hapBridge: HapBridge
  private readonly matterBridge: MatterBridge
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

    this.session = new NeoSession({
      cfg: this.cfg,
      log: this.log,
      transport,
      onDiscovered: discovery => this.handleDiscovered(discovery),
    })
    this.state = this.session.state
    this.controller = this.session.controller

    this.hapBridge = new HapBridge(this)
    this.isHapSupported = this.hapBridge.isSupported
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
      this.hapBridge.dispose()
      this.matterBridge.dispose()
    })
  }

  get accessories(): PlatformAccessory[] {
    return this.hapBridge.accessories
  }

  get serial(): string {
    return this.session.serial
  }

  get capabilities(): NeoCapabilities | undefined {
    return this.session.capabilities
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.hapBridge.configureAccessory(accessory)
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
          // (lost room placement, scenes, automations). See HapBridge.resolveZoneUuid() for
          // migration of accessories cached under the old `zone-${index}-${title}` scheme.
          id: `zone-${zoneIndex}`,
          displayName: sanitizeAccessoryName(zone.NV_Title as string, `Zone ${zoneIndex + 1}`),
          kind: 'zone' as const,
          zoneIndex,
        })),
    ]

    if (this.hapBridge.isSupported && !this.session.isClosed) {
      try {
        this.hapBridge.sync(discovered)
      }
      catch (error) {
        this.log.error(`Accessory sync failed: ${(error as Error).message}`)
      }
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
}
