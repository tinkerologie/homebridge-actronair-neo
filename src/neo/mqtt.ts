import type { Logging } from 'homebridge'
import type { MqttClient } from 'mqtt'
import type { Buffer } from 'node:buffer'
import type { NeoAuth } from './auth.js'
import type { NeoRest } from './rest.js'
import type { StatusTree } from './schemas.js'
import type { NeoState } from './state.js'
import { randomUUID } from 'node:crypto'
import tls from 'node:tls'
import mqttPkg from 'mqtt'
import { SECTIGO_INTERMEDIATE_PEM } from './certs.js'
import { FullStatusPushSchema, isConsumedAncestorPath, StatusChangeSchema } from './schemas.js'

/** Covered by the broker's `*.actronair.com.au` wildcard cert; the broker itself is dialled by IP. */
const SNI = 'nimbus.actronair.com.au'

const MIN_BACKOFF_MS = 500
const MAX_BACKOFF_MS = 60_000

/** No heart-beat message for this long means the push connection is not trustworthy, even if the socket looks open. */
const HEARTBEAT_STALE_MS = 180_000
/**
 * How long a fresh connection waits for the unit's answer to `getAll` (a full-status push)
 * before falling back to a REST resync. The answer normally lands within a second or two.
 */
const GET_ALL_FALLBACK_MS = 15_000

export interface NeoMqttOptions {
  rest: NeoRest
  auth: NeoAuth
  state: NeoState
  serial: string
  log: Logging
  /** User account email, sent as MQTT username so broker connections are identifiable on the broker. */
  userEmail?: string
  /** Test seam — the real value is `mqtt.connect`; tests inject a fake client factory. */
  connectImpl?: typeof mqttPkg.connect
  /** Fires whenever `healthy` transitions, so the caller (NeoSession) can re-time its poll loop immediately instead of waiting for the next scheduled tick. */
  onHealthChange?: (healthy: boolean) => void
  /**
   * Optional single-owner callback for REST resync cloud-connectivity updates.
   * When omitted (standalone tests), falls back to updating `state.setCloudConnected`.
   */
  onCloudConnected?: (online: boolean) => void
}

/** Removes exactly the listeners `wire()` attached to a client, and nothing else. */
const detachers = new WeakMap<MqttClient, () => void>()

/**
 * MQTT push transport. Overlays the REST poll loop, it never replaces it: every failure
 * here — discovery, TLS, auth, a malformed payload — is caught, logged and backed off,
 * never thrown. `NeoSession` (`src/neo/session.ts`) decides how fast to keep polling based on `healthy`, driven by
 * `onHealthChange`.
 *
 * Client id / session: a fresh random id and `clean: true` on every connect. Session
 * resumption exists to redeliver QoS 1/2 messages missed while offline, but every message
 * here is either a snapshot or already covered by the REST resync on reconnect — so there is
 * no session worth resuming, and a persistent one just leaves orphans on the broker. A stable
 * id is also actively worse: brokers evict whichever client already holds it, so two processes
 * briefly overlapping (a container restart) would fight over the connection. A random id
 * cannot collide with itself.
 */
export class NeoMqtt {
  private readonly connectImpl: typeof mqttPkg.connect
  private client?: MqttClient
  private backoffMs = MIN_BACKOFF_MS
  private reconnectTimer?: NodeJS.Timeout
  private staleTimer?: NodeJS.Timeout
  /** Pending REST fallback for the current connection's getAll request. */
  private getAllFallbackTimer?: NodeJS.Timeout
  private stopped = true
  private connected = false
  private isHealthy = false
  /** Coalesces concurrent resync triggers (repeated bad deltas, connect + a delta racing) onto one in-flight REST call. */
  private resyncInFlight?: Promise<void>

  constructor(private readonly opts: NeoMqttOptions) {
    this.connectImpl = opts.connectImpl ?? mqttPkg.connect
  }

  get healthy(): boolean {
    return this.isHealthy
  }

  /** Connect after discovery. Never throws — a failure here must never block startup or polling. */
  async start(): Promise<void> {
    this.stopped = false
    await this.attemptConnect()
  }

  /** Clean shutdown: stop reconnecting and close the socket. */
  stop(): void {
    this.stopped = true
    this.backoffMs = MIN_BACKOFF_MS
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.staleTimer)
    clearTimeout(this.getAllFallbackTimer)
    this.setHealthy(false)
    this.endClient()
  }

  private endClient(): void {
    const client = this.client
    this.client = undefined
    this.connected = false
    clearTimeout(this.getAllFallbackTimer)
    if (!client)
      return
    discardClient(client)
  }

  private setHealthy(next: boolean): void {
    if (this.isHealthy === next)
      return
    this.isHealthy = next
    this.opts.onHealthChange?.(next)
  }

  /** Reschedules the "no heart-beat for 180s" staleness check from now. */
  private touchHeartbeat(): void {
    this.setHealthy(true)
    clearTimeout(this.staleTimer)
    this.staleTimer = setTimeout(() => this.setHealthy(false), HEARTBEAT_STALE_MS)
  }

  private async attemptConnect(): Promise<void> {
    if (this.stopped)
      return
    // Defensive: attemptConnect() should never run with a live client already attached, but
    // clean up rather than leak a socket if it somehow does (e.g. a future refactor).
    this.endClient()

    let endpoint: { Endpoint: string, Port: number, UserId: string }
    let token: string
    let email = this.opts.userEmail
    try {
      const tasks: [Promise<{ Endpoint: string, Port: number, UserId: string }>, Promise<string>, Promise<unknown>?] = [
        this.opts.rest.getConnectionDetails(),
        this.opts.auth.getAccessToken(),
      ]
      if (!email) {
        tasks.push(this.opts.rest.getAccount().then((acc) => {
          if (acc.email)
            email = acc.email.trim()
        }).catch(() => undefined))
      }
      const [resEndpoint, resToken] = await Promise.all(tasks)
      endpoint = resEndpoint as { Endpoint: string, Port: number, UserId: string }
      token = resToken as string
    }
    catch (error) {
      this.opts.log.debug(`MQTT push unavailable (broker discovery/auth failed), keeping to REST polling: ${(error as Error).message}`)
      this.scheduleReconnect()
      return
    }

    // stop() may have been called while the awaits above were in flight — don't open a
    // socket nobody will hold, and don't let it come back to life after shutdown.
    if (this.stopped)
      return

    const clientId = `homebridge-actronair-neo-${randomUUID()}`
    let client: MqttClient
    try {
      client = this.connectImpl(`mqtts://${endpoint.Endpoint}:${endpoint.Port}`, {
        username: email ?? '',
        password: token,
        clientId,
        clean: true,
        keepalive: 60,
        reconnectPeriod: 0, // we own reconnect/backoff below
        protocolVersion: 4,
        // `ca` REPLACES Node's trust store, so append the missing intermediate to the
        // built-in roots rather than handing over the intermediate alone — see certs.ts.
        ca: [...tls.rootCertificates, SECTIGO_INTERMEDIATE_PEM],
        servername: SNI,
        rejectUnauthorized: true,
      })
    }
    catch (error) {
      this.opts.log.debug(`MQTT connect failed, keeping to REST polling: ${(error as Error).message}`)
      this.scheduleReconnect()
      return
    }

    if (this.stopped) {
      discardClient(client)
      return
    }

    this.client = client
    this.wire(client, endpoint.UserId, clientId)
  }

  private wire(client: MqttClient, userId: string, clientId: string): void {
    const base = `actron-cloud/${userId}/neo/${this.opts.serial.toLowerCase()}/mwc`
    const commandTopic = `actron-cloud/${userId}/neo/${this.opts.serial.toLowerCase()}/app/cmd`
    const topics = [
      `${base}/full-status`,
      `${base}/status-change`,
      `${base}/heart-beat`,
      `${base}/cmd-response/+/+`,
    ]

    // A connect-time CONNACK rejection (bad/expired token, banned client, etc) and a
    // post-connect socket drop both need the same cleanup + reconnect. mqtt.js only emits
    // 'close' for the latter — with `reconnectOnConnackError` left at its default `false`,
    // a rejected CONNACK emits 'error' alone and otherwise leaves the half-open socket and
    // the reconnect timer untouched forever. `failureHandled` makes both events converge on
    // one path exactly once per connection attempt, regardless of which fires (or if both do).
    let failureHandled = false
    const handleFailure = (): void => {
      if (failureHandled)
        return
      failureHandled = true
      // Warn here rather than in the 'close' handler: a socket error arrives as a *string*
      // errno ('ECONNRESET'), takes the 'error' branch below, and marks the failure handled
      // before 'close' fires — which would otherwise skip the warn for exactly the drops that
      // aren't a clean FIN. Same event, one log level, driven by whether we were connected.
      if (this.connected)
        this.opts.log.warn('MQTT push connection lost, falling back to polling until it recovers')
      if (this.client === client) {
        this.endClient()
      }
      else {
        // Stale closure from a superseded attempt — clean it up without touching this.client.
        discardClient(client)
      }
      clearTimeout(this.staleTimer)
      this.setHealthy(false)
      if (this.stopped)
        return
      this.scheduleReconnect()
    }

    const onConnect = (): void => {
      this.connected = true
      this.backoffMs = MIN_BACKOFF_MS
      this.touchHeartbeat()
      this.opts.log.info('MQTT push connected')
      client.subscribe(topics, { qos: 0 }, (err) => {
        if (err)
          this.opts.log.debug(`MQTT subscribe failed: ${err.message}`)
      })
      // Always refresh on (re)connect: any state change missed while disconnected must not
      // silently persist. Ask the unit to push its full state (`getAll`, as the Neo app does on
      // every connect; upstream ActronAirAPI 22f0238), which saves a REST call per reconnect
      // against the ~20/min rate limit. REST stays the guarantee: if the publish fails, or no
      // full status arrives in time, resync from REST as before.
      clearTimeout(this.getAllFallbackTimer)
      // Reconnecting after an outage: a failed poll cleared cloudConnected, and only a REST
      // status (its isOnline) restores it. A full-status push does not, and healthy push widens
      // polling to 5 minutes, so waiting on getAll would leave every write refused as "offline"
      // for that long. REST answers both questions at once.
      if (!this.opts.state.cloudConnected) {
        void this.resyncFromRest()
        return
      }
      this.getAllFallbackTimer = setTimeout(() => {
        this.opts.log.debug('No full status after getAll, resyncing via REST')
        void this.resyncFromRest()
      }, GET_ALL_FALLBACK_MS)
      const request = JSON.stringify({
        command: { type: 'getAll' },
        // The answer is routed back on a cmd-response topic scoped to this prefix.
        correlationId: `${clientId}/${randomUUID()}`,
        OptOutOfLogging: false,
      })
      client.publish(commandTopic, request, { qos: 0 }, (err) => {
        if (!err)
          return
        this.opts.log.debug(`MQTT getAll publish failed, resyncing via REST: ${err.message}`)
        clearTimeout(this.getAllFallbackTimer)
        void this.resyncFromRest()
      })
    }

    const onMessage = (topic: string, payload: Buffer): void => {
      try {
        this.handleMessage(topic, payload, base)
      }
      catch (error) {
        this.opts.log.debug(`MQTT message handling failed: ${(error as Error).message}`)
      }
    }

    const onError = (error: Error & { code?: number }): void => {
      // A numeric `code` here is an MQTT CONNACK reason code (see mqtt.js's ReasonCodes) —
      // "Not authorized" / "Bad username or password" / etc — not a plain socket errno. The
      // access token IS the MQTT password and does expire, so this is routine and expected
      // to recur; it is not routine *noise* the way a transient ECONNREFUSED is, so it gets
      // `warn` rather than `debug`, and forces the next attempt to fetch a genuinely fresh
      // token rather than trusting the (apparently rejected) cached one.
      if (typeof error.code === 'number') {
        this.opts.log.warn(`MQTT push rejected by broker: ${error.message} — retrying with a fresh token`)
        this.opts.auth.invalidate()
      }
      else {
        this.opts.log.debug(`MQTT error: ${error.message}`)
      }
      handleFailure()
    }

    const onClose = (): void => handleFailure()

    client.on('connect', onConnect)
    client.on('message', onMessage)
    client.on('error', onError)
    client.on('close', onClose)
    detachers.set(client, () => {
      client.off('connect', onConnect)
      client.off('message', onMessage)
      client.off('error', onError)
      client.off('close', onClose)
    })
  }

  private handleMessage(topic: string, payload: Buffer, base: string): void {
    if (topic === `${base}/heart-beat`) {
      this.touchHeartbeat()
      return
    }

    let json: unknown
    try {
      json = parseCloudJson(payload.toString())
    }
    catch {
      // Heartbeats keep push "healthy" (and polling at its slow safety-net cadence) even while
      // every state payload is being dropped, so an unreadable one must trigger a resync rather
      // than be ignored, or HomeKit could sit on stale state for up to five minutes.
      this.opts.log.debug(`MQTT payload on ${topic} was not valid JSON, resyncing via REST`)
      void this.resyncFromRest()
      return
    }

    if (topic === `${base}/full-status`) {
      const parsed = FullStatusPushSchema.safeParse(json)
      if (!parsed.success) {
        this.opts.log.debug(`MQTT full-status failed validation, resyncing via REST: ${parsed.error.issues.map(i => i.message).join('; ')}`)
        void this.resyncFromRest()
        return
      }
      // A full status is the answer the getAll fallback waits for (or makes it moot anyway).
      clearTimeout(this.getAllFallbackTimer)
      this.applyReplace(parsed.data.event, 'full-status push')
      return
    }

    if (topic === `${base}/status-change`) {
      const parsed = StatusChangeSchema.safeParse(json)
      if (!parsed.success) {
        this.opts.log.debug(`MQTT status-change failed validation, resyncing via REST: ${parsed.error.issues.map(i => i.message).join('; ')}`)
        void this.resyncFromRest()
        return
      }
      const result = this.opts.state.applyDelta(parsed.data.event)
      // Captured status-change traffic is normally leaf-only. When an ignored entry carries an
      // object or array value, classify it against the consumed-path allowlist: unread subtrees
      // (e.g. NV_Schedule.Events) are ignored quietly at debug level, while objects that are
      // ancestors of consumed leaves (e.g. UserAirconSettings.AfterHours) trigger a REST resync
      // so those nested values do not stay stale.
      const structural = result.ignored.filter(path => typeof parsed.data.event[path] === 'object' && parsed.data.event[path] !== null)
      const consumedAncestors = structural.filter(isConsumedAncestorPath)
      const unread = result.ignored.filter(path => !consumedAncestors.includes(path))
      if (unread.length)
        this.opts.log.debug(`MQTT status-change ignored unread fields: ${unread.join(', ')}`)
      if (consumedAncestors.length)
        this.opts.log.warn(`MQTT status-change ignored object-valued ancestor fields (${consumedAncestors.join(', ')}); resyncing via REST`)
      if (!result.ok) {
        for (const r of result.rejected)
          this.opts.log.debug(`MQTT status-change rejected ${r.path}: ${r.reason}`)
      }
      if (!result.ok || consumedAncestors.length > 0)
        void this.resyncFromRest()
    }
    // cmd-response/+/+ is subscribed for completeness (per the observed topic set) but not
    // consumed — command confirmation already happens via CommandQueue's REST re-read.
  }

  /**
   * Zone-wipe safeguard: a full-status push or resync that reports zero zones where we
   * previously had some is treated as suspect (a transient/partial payload) rather than
   * applied, so a bad message can't wipe every zone accessory's state.
   *
   * Deliberately NOT applied to the plain REST poll in `NeoSession` (`src/neo/session.ts`), which calls
   * `state.replace()` directly — that's what keeps this safeguard itself from being able to
   * wedge state forever on a device that has genuinely lost every zone (deleted them, a
   * factory reset, etc): the poll path always wins eventually, at most one poll interval
   * later. Push only ever gets to *delay* a real zero-zones update, never block it.
   */
  private applyReplace(next: StatusTree, source: string): void {
    const previous = this.opts.state.snapshot()
    const previousZones = previous?.RemoteZoneInfo.filter(z => z.NV_Exists).length ?? 0
    const nextZones = next.RemoteZoneInfo.filter(z => z.NV_Exists).length
    if (previousZones > 0 && nextZones === 0) {
      this.opts.log.warn(`MQTT ${source} reported zero zones (previously ${previousZones}) — treating as suspect and keeping the last known state`)
      return
    }
    this.opts.state.replace(next)
  }

  /** Coalesces concurrent callers (a burst of bad deltas, or a delta racing a connect) onto one in-flight REST call, rather than one request per trigger against a cloud that rate-limits at ~20 req/min. */
  private resyncFromRest(): Promise<void> {
    this.resyncInFlight ??= this.doResync().finally(() => {
      this.resyncInFlight = undefined
    })
    return this.resyncInFlight
  }

  private async doResync(): Promise<void> {
    try {
      const status = await this.opts.rest.getStatus(this.opts.serial)
      if (this.stopped)
        return
      if (this.opts.onCloudConnected)
        this.opts.onCloudConnected(status.isOnline)
      else
        this.opts.state.setCloudConnected(status.isOnline)
      this.applyReplace(status.lastKnownState, 'resync')
    }
    catch (error) {
      this.opts.log.debug(`MQTT-triggered REST resync failed: ${(error as Error).message}`)
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped)
      return
    clearTimeout(this.reconnectTimer)
    const delay = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS)
    this.reconnectTimer = setTimeout(() => void this.attemptConnect(), delay)
  }
}

/**
 * Tear a client down for good, in two parts:
 *
 * - Detach only *our* listeners. `removeAllListeners()` would also strip mqtt.js's own, and
 *   its constructor-registered `'close'` handler is the only thing that clears `connackTimer`
 *   and the keepalive manager on a connection that never got a CONNACK. Stripping it leaks a
 *   30s timer per failed attempt and can hold the process open at shutdown.
 * - Keep a no-op `'error'` sink. mqtt.js's `streamErrorHandler` re-emits any coded socket error
 *   (ECONNRESET, EPIPE, ...) as a client `'error'`, which can still fire during or after
 *   `end(true)`. Node throws an `'error'` event with no listener as an uncaught exception,
 *   which takes the whole child bridge down.
 */
function discardClient(client: MqttClient): void {
  detachers.get(client)?.()
  detachers.delete(client)
  client.on('error', () => {})
  client.end(true)
}

/** A valid JSON escape (stepped over intact) or the cloud's invalid `\'`. */
const ESCAPE_SEQUENCE = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrtu])|\\'/g

/**
 * `JSON.parse`, retrying once with the cloud's invalid apostrophe escapes repaired. The broker
 * escapes `'` as `\'` (addslashes-style), which JSON forbids, so a zone named "Kurt's Office"
 * makes every payload mentioning it unparseable. Valid escapes are matched only so they are
 * stepped over intact (an escaped backslash followed by an apostrophe stays as it is). A
 * well-formed payload is parsed strictly and never rewritten. Mirrors upstream ActronAirAPI's
 * `loads_repairing_escapes` (78e12ff).
 */
export function parseCloudJson(text: string): unknown {
  try {
    return JSON.parse(text)
  }
  catch (error) {
    const repaired = text.replace(ESCAPE_SEQUENCE, match => match === '\\\''
      ? '\''
      : match)
    if (repaired === text)
      throw error
    return JSON.parse(repaired)
  }
}
