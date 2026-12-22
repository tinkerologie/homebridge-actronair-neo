/**
 * Protocol-neutral descriptor for a discovered ActronAir Neo device, consumed symmetrically
 * by `HapBridge` and `MatterBridge`.
 *
 * Deliberately carries no HAP accessory `category`. It looks like the way to get a proper
 * air-conditioner icon instead of a generic one, but `Accessory.toHAP()` emits only
 * `{ aid, services }` — a bridged accessory's category never reaches HomeKit, which derives
 * the icon from the services instead. Category only travels in the mDNS advertisement of a
 * standalone* accessory (`publishExternalAccessories`, which needs its own pairing). Setting
 * it here would be inert code that reads as a feature.
 */
export interface Discovered {
  id: string
  displayName: string
  kind: 'master' | 'zone' | 'away' | 'quiet' | 'continuousFan' | 'outdoorTemp' | 'afterHours' | 'turbo'
  zoneIndex?: number
}
