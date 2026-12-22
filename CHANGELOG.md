# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.4.0] - 2026-12-22

### Added

- Added `GLOSSARY.md` defining canonical ActronAir Neo domain terms (Master, Zone, Setpoint Variance, Continuous Mode, After-Hours). (#67)

### Changed

- Verified full compatibility with Homebridge 2.6.0 (`@homebridge/hap-nodejs` 2.4.0, `matter.js` 0.18.2) and `@homebridge/plugin-ui-utils` 2.3.1, with zero deprecated symbol usages and zero HomeKit 2.6 characteristic-declaration warnings. (#71)
- Extracted bridged HomeKit (HAP) accessory tracking, legacy zone UUID migration, accessory name sanitisation, stale service-name reconciliation (keeping Master sub-service name suffixes private to HomeKit), and disposal-after-init wrapper lifecycle into a deep `HapBridge` module (`src/accessories/bridge.ts`) symmetric with `MatterBridge`, consolidated duplicated HomeKit `HeaterCooler` characteristic mapping into `src/accessories/heaterCooler.ts`, deleted the shallow `disposable.ts` and `controlError.ts` modules into `src/accessories/types.ts`, and narrowed every HomeKit and Matter adapter to a protocol-scoped context interface and neutral `Discovered` descriptor (`src/discovered.ts`) with zero circular imports of `platform.ts`. Bridged HAP sync now honours Homebridge 2.5+ `isHapEnabled()` and `isHapExternalsOnly()` guards without unregistering cached accessories when disabled. (#70)
- Extracted ActronAir cloud discovery, adaptive single-timer REST polling, MQTT push overlay, single-owner `cloudConnected` transitions, single-hook `EnabledZones` queue reconciliation, HVAC controller wiring, and unified idempotent teardown into a deep `NeoSession` module (`src/neo/session.ts`) with clean HTTP fetch and MQTT connect adapter injection, removing `injectForTest()` and definite-assignment assertions from `ActronAirNeoPlatform`. When Homebridge 2.5+ reports both bridged HAP and bridged Matter disabled or externals-only, the platform logs once at info level and skips starting the cloud session without touching cached accessories. (#69)
- Extracted bridged Matter accessory tracking, single-session cache restoration, atomic thermostat limit-plus-setpoint state pushes, state-change subscriptions, and device dispatch into a deep `MatterBridge` module (`src/matter/bridge.ts`), deleting the shallow `src/matter/mapping.ts` router and passing cached accessories explicitly into Zone builders. Bridged Matter orchestration now honours Homebridge 2.5+ `isMatterExternalsOnly()` guards without unregistering cached accessories when disabled, and resolves cluster names and enum types safely through `api.matter` with zero runtime `homebridge` imports. (#68)
- Introduced a shared `NeoHvacController` and typed `NeoControlError` for Master, Fan, Mode Switches (Away, Quiet, Continuous Mode, Turbo), After-Hours, and Zones across HomeKit and Matter, removing the legacy per-protocol command-result assertion helpers. HomeKit adapters translate control errors to HAP service communication failures and Matter adapters translate them to Homebridge 2.5+ `api.matter.status` protocol status errors (falling back safely to standard errors on Homebridge 2.0–2.4). (#67, #73)
- Removed the unused OAuth2 device-code flow and schema from runtime authentication (`NeoAuth`), leaving the Homebridge settings UI server as the sole owner of interactive account linking. (#66)
- Raised the declared Node.js 22 engine floor to `^22.12.0 || ^24 || ^26` to match Homebridge 2.5/2.6's runtime requirement. (#72)
- Consolidated the HomeKit accessory test harnesses into a shared fake HAP test adapter and removed all remaining runtime value imports from `homebridge` in the test suite. (#72)

### Fixed

- Deferred Matter binding and cached accessory commits until after `registerPlatformAccessories()` and `updatePlatformAccessories()` resolve so mid-registration MQTT pushes cannot target unregistered endpoints and failed updates never leave stale limit caches, and narrowed Matter zone state-change matching to avoid redundant cross-zone updates. (#71)
- Treated zero bounds in asymmetric `NV_Limits` variance configurations as unconstrained rather than clamping at the Master setpoint. (#71)
- Resolved Matter Zone behavioural drifts against HomeKit: switch-mode Matter zones now reflect damper enablement (`EnabledZones`) directly even when the Master unit is powered off (while thermostat-mode zones still report Off when Master is off), removed the unconsumed `ZonePosition` fallback from Matter zone state reads, and zone setpoint writes in both HomeKit and Matter now evaluate live device setpoint bounds and device-reported Setpoint Variance at write time (while Matter continues clamping cluster updates to its registered limits). (#73)
- Unified ActronAir status snapshot schemas and MQTT `status-change` delta validation under a single consumed-field registry with exported typed state paths. Identifier and string fields now apply identical validation across REST and MQTT (rejecting `null` values for REST resync instead of coercing them to literal `"null"` strings), live `UserAirconSettings.ModeSupport` MQTT deltas are now validated and applied, and three unread status fields (`MasterInfo.ControlAllZones`, `LiveAircon.CompressorChasingTemperature`, `LiveAircon.CompressorLiveTemperature`) are no longer validated while unknown upstream fields still pass through untouched. (#65)

### Security

- Updated transitive dependencies (including `ws`) to resolve `npm audit` vulnerabilities (0 vulnerabilities remaining). (#71)

## [1.3.4] - 2026-11-25

### Fixed

- Matter thermostats restored after a restart, or after an upgrade from 1.3.2, now take on the device's current temperature limits. Homebridge keeps a restored accessory's cached limits, so a setpoint outside those stale limits was silently held at the old limit (for example 28°C shown as 26°C). The plugin now sends the new limits in the same update as the setpoints, so matter.js applies them together, and only when they actually differ.
- A Matter zone whose battery sensor joins after the zone was first set up no longer logs an error on every battery update. A restored zone keeps the clusters it was cached with; the alternative, re-adding the accessory, would lose its room and automations in your Matter apps.
- If the ActronAir cloud ever issues a new account token on the settings page and the account lookup right after it fails, the new token is still saved instead of being lost.

## [1.3.3] - 2026-11-25

### Fixed

- Restore CI lint compatibility and enforce aggregate validation.
- A socket error arriving after the MQTT push connection had been torn down could crash the child bridge: listeners were removed before the socket closed, and mqtt.js re-emits coded socket errors (`ECONNRESET` and the like) as `'error'` events, which Node throws when nothing is listening. Discarded clients now keep a no-op error sink. Only the plugin's own listeners are detached, so mqtt.js's internal close handler still clears its 30-second connect timer.
- Matter accessories restored from cache now respond to commands after a restart. Homebridge attaches a plugin's handlers to a restored Matter accessory only when it is registered again, and the plugin was only updating them.
- Moving the fan speed slider no longer switches Continuous Mode off: the speed command now keeps the `+CONT` flag, as the Continuous Mode switch and the Matter fan already did.
- MQTT pushes that contain an apostrophe (for example a zone named "Kurt's Office") are no longer dropped. The cloud escapes apostrophes as `\'`, which is not valid JSON; the plugin now repairs that escape, as the upstream ActronAirAPI library does. A push that is still unreadable triggers a resync from the cloud instead of being silently ignored.
- A status response that reports a model, family, serial or firmware identifier as a number instead of a string no longer fails the whole status update.
- An account that still has a replaced or retired controller linked (one the cloud reports with no state) no longer fails discovery forever. Without a configured System Serial, the first system that actually reports state is used.
- A new accessory that fails to initialise is no longer registered as an empty tile in HomeKit; it is retried on the next discovery.
- The plugin no longer imports a runtime value from the `homebridge` package; HAP status codes come from `api.hap`, as Homebridge recommends.
- Zone setpoints now respect how far the Neo app lets a zone differ from the main setpoint (`ZoneTemperatureSetpointVariance_oC`, typically 2°C). Neo units report the other variance fields as 0, so zones were previously unconstrained in HomeKit and Matter. When a zone is set outside that band, the main setpoint is moved just enough, as before.
- Matter accessories restored after a restart now show the system's current state immediately, rather than what they showed before the restart.
- Matter: turning a zone on or off no longer briefly snaps it back to its previous state.
- Matter: thermostat limits and setpoints stay within the range the device reports. This stops repeated "Failed to update Matter accessory state" errors in the log, and a unit without an auto fan no longer fails to register its Matter thermostat. A Matter thermostat with no temperature reading shows none instead of 21°C, and updates are no longer sent to humidity, temperature or battery parts a zone doesn't have.
- HomeKit zone tiles no longer offer a heat/cool/auto picker that did nothing: a zone follows the main unit's mode, so the mode is now shown read-only and limited to the modes the unit supports. Zone temperature thresholds never report an out-of-range value.
- Mode switches report on/off as true/false, and the mode switches and After Hours valve have their own serial numbers.
- On shutdown, a pending cloud request or rate-limit wait (up to 60 seconds) is cancelled instead of delaying Homebridge's exit.
- If the ActronAir cloud ever issues a new account token, the plugin uses it until Homebridge restarts and says so in the log. A new token the settings page receives is saved to the configuration.
- Account linking in the settings page no longer trusts the ActronAir cloud's device-code response unchecked. The verification link must be `https`. A missing or too-small polling interval falls back to the RFC 8628 default of 5 seconds instead of polling the cloud in a tight loop. A response missing its code or expiry is reported as an error instead of silently "timing out".

### Security

- The settings-page server rejects malformed requests from the browser (non-string, empty, or containing control characters) before anything is sent to the ActronAir cloud.
- The account-linking link is only shown when it points at the ActronAir domain over https, and opens with `noreferrer`. Linking reports a failure instead of "Account linked" if the cloud returns no refresh token.
- The settings page can no longer run two account-linking loops at once (for example after Cancel then Link), and no longer leaks its countdown timer.
- The settings page no longer receives the ActronAir access token at all; the account lookup happens server-side. Saving from the settings page applies just that change to the current configuration, so edits made in the options form below are no longer overwritten.

### Changed

- `refreshInterval` now has a 10-second minimum, because the ActronAir cloud rate-limits faster polling. A lower value in an existing config is raised to 10 seconds with a startup warning, so the plugin still starts.
- TypeScript now compiles to ES2024; every supported Node version (22, 24, 26) runs it natively.
- On connecting to push updates, the plugin asks the unit for its full state, as the ActronAir app does. That saves a cloud request on every reconnect; a cloud refresh still runs if no answer arrives within 15 seconds.

## [1.3.2] - 2026-10-28

### Security

- Development tooling only (not in the published package): an npm `override` moves `katex` to 0.18 (GHSA-238p-pmpm-9mq7, low). It reaches the lint setup through `@antfu/eslint-config` → `@eslint/markdown` → `micromark-extension-math`, whose latest release allows only `^0.16`.

### Added

- A current Homebridge development audit, explicit type checking, LCOV reports and Codecov project/patch checks. Node 26 support is declared after passing local and CI validation; CI and release validation cover Node 22, 24 and 26.

### Changed

- Lint and formatting checks now fail on any warning. Removed obsolete Aikido scanner instructions.
- Pull requests get path labels and at most one type label, `bug` or `enhancement`, from the shared tinkerologie PR labeler. Dependabot pull requests whose largest update is a patch or minor version merge automatically once the checks and commit statuses on their head commit have finished without a failure (a Codecov check that is still pending is not waited for; a Codecov failure blocks); majors, and pull requests with open review threads, stay for review.
- Releases are split into two jobs. After the Test job's lint and tests, a read-only Package job installs dependencies, builds and packs the tarball; a separate Publish job, the only one with write access and an npm OIDC identity, publishes that tarball with lifecycle scripts disabled and creates the GitHub release. Dependency install scripts and the project's own build and test code therefore never run with publishing credentials, and the Publish job installs nothing (it checks that Node 24's bundled npm supports trusted publishing instead of upgrading npm). The Publish job checks npm again before publishing: a re-run after a partial failure skips the publish when npm already has that run's exact tarball and still creates the release; publishing runs one at a time, so a racing run that finds a different package on npm fails instead of publishing twice; and the tarball is kept for 7 days for such re-runs.
- Release workflows hardened (least-privilege job permissions, no expressions in shell scripts, no persisted checkout credentials, no dependency caches); scheduled workflows run on Australia/Brisbane time.
- Repository standardised to the tinkerologie layout (STANDARDS.md in tinkerologie/.github): workflows renamed to the standard set (CI, Validate, Release, PR Governance, ...), every action pinned to a commit SHA, shared Dependabot, `.editorconfig`, `.gitattributes` and `CODEOWNERS` files, and organization-wide labels and community files.
- Tinkerologie-Bot's comment is now a readable "Pull request checklist": each problem is a numbered heading with plain-English guidance and its items listed underneath, and report updates for a pull request are serialised so an older run can never overwrite a newer one.
- Contribution governance: issues without a `bug` or `enhancement` label are labeled automatically when their type can be determined (issues labeled `question`, `duplicate`, `invalid`, `wontfix`, or `no-type` are skipped), so CodeRabbit can plan them. Pull requests that conflict with the default branch are labeled, and their authors are notified in a comment. Stale issues and pull requests are labeled after 14 days without activity and closed 30 days later. PR governance now re-validates a human-authored, non-draft PR when a bot such as CodeRabbit edits its description, instead of skipping the check and reporting a pass, only maintainers with write access may use `None` instead of linking an issue, and a link to an issue that does not exist now fails the check.
- Tinkerologie-Bot now posts one comment on pull requests that fail PR governance, listing every problem to fix, and updates it once they are fixed. PR governance runs from the default branch's workflow (`pull_request_target`), so a pull request cannot change its own check.
- Issue templates now pass the repository's ESLint YAML rules, which were failing `npm run lint` on `main`.

### Fixed

- Release state listeners when HAP wrappers are rebuilt, removed or shut down; stop asynchronous discovery and later Matter stages after shutdown.
- Keep stale Matter tracking when API unregistration rejects, and remove new bindings when registration rejects so discovery can retry.
- Preserve the linked account on transient settings-page refresh failures and enforce a positive refresh interval in the settings form.
- Replace the deprecated Zod `ZodTypeAny` alias with `ZodType`.

## [1.3.1] - 2026-09-25

### Fixed

- **MQTT `status-change` ignored object classification.** Object- and array-valued `status-change` entries are now classified against the consumed-path allowlist via `isConsumedAncestorPath()` (closes #17):
  - Unread subtrees with no consumed descendants (such as `NV_Schedule.Events`) are ignored quietly at debug level instead of emitting false stale-data warnings.
  - Object entries whose path is a strict ancestor of consumed leaves (such as `UserAirconSettings.AfterHours`) log a warning and request a coalesced REST resync so nested consumed values do not stay stale, while keeping valid leaf updates applied and notified immediately.

## [1.3.0] - 2026-09-23

### Added

- **Native Matter support.** Exposes ActronAir Neo systems as native Matter accessories when running on Matter-enabled Homebridge 2.x platforms, while retaining full Apple HomeKit / HAP compatibility in dual-stack mode (closes #15).
  - **Master HVAC Thermostat:** Mapped to Matter `Thermostat` with cooling/heating setpoints, deadband management, system mode controls (Off, Cool, Heat, Auto), and optional child endpoints for `FanControl` and `RelativeHumidityMeasurement`.
  - **Zone Accessories:** Supports both Thermostat mode (`zonesAsHeaterCoolers` with `powerSource` battery reporting for wireless sensors) and Switch mode (`OnOffSwitch` with child temperature and humidity sensors).
  - **Mode Switches:** Dedicated `OnOffSwitch` accessories for Away mode, Quiet mode, Continuous fan (preserving underlying fan speed), and Turbo mode.
  - **Outdoor Temperature Sensor:** Exposes ambient temperature via Matter `TemperatureSensor` in centidegrees Celsius with fault and staleness checking.
  - **After Hours Run-on Timer:** Exposes timed operation as a Matter `WaterValve` with duration configuration (30 minutes to 8 hours).
  - **Real-Time State Synchronization:** Bidirectional sync across Matter cluster attributes and realtime MQTT/REST ActronAir state updates.

## [1.2.1] - 2026-08-31

### Changed

- **MQTT broker connection identity.** Realtime MQTT push connections now authenticate with the
  account email as the MQTT username (resolved dynamically from the linked account), allowing
  connections to be attributable on the ActronAir broker.

### Fixed

- **Resilient connection details parsing.** Realtime connection detail responses with alternate
  payload structures (`RTCDetails`/`rtcDetails` envelopes, camelCase/lowercase property names,
  or omitted ports/protocols) are now parsed seamlessly with sensible defaults.
- **Tolerant status-change and full-status payloads.** Push updates delivered at the root or under
  `lastKnownState` (in addition to `event`) are parsed cleanly, and broadcast metadata keys
  (`serial`, `isOnline`, `wcFirmware`) are skipped without causing delta rejections.
- **String field numeric coercion.** Identifiers and string fields (such as `SoftwareVersion`,
  `SerialNumber`, `Designator`, `MasterWCModel`, and zone names) now coerce numeric inputs from
  firmware without rejecting delta updates.

## [1.2.0] - 2026-07-30

### Added

- **Filter status.** The unit's own `Alerts.CleanFilter` is exposed as a FilterMaintenance
  service on the main accessory — HomeKit's own service for exactly this, so the Home app shows
  the filter alert the ActronAir controller raises (its error log records E103, "Return Air Fan
  Filter requires cleaning"). No reset button: the cloud API has no documented filter reset, and
  a button that silently does nothing is worse than none. A unit that reports no filter alert at
  all reads as OK rather than nagging about a filter nobody has been told about.
- **The Fan tile reports whether air is actually moving** (`CurrentFanState`), not just whether
  fan-only is selected — the unit can sit in FAN mode between cycles, and during spin-up.
- **Sensor staleness and faults.** The main humidity sensor and the outdoor temperature sensor
  now carry `StatusActive`, the signal zone sensors already had: both serve their last known
  reading when the controller stops reporting, and until now nothing distinguished that from a
  live value. The outdoor sensor also reports `StatusFault` when the unit says its ambient
  sensor has failed (`AmbientSensErr`) — which is what that characteristic means, and why a
  system-wide error code is deliberately not reported through it.

### Fixed

- **An optional part of the status tree appearing or disappearing wholesale no longer leaves
  characteristics stuck on their previous value.** The change detector could not describe such a
  transition below the subtree itself, so it reported only the parent path — while every
  accessory watches the leaf beneath it. Filter status, the outdoor sensor's fault and staleness
  flags, After Hours and Turbo were all affected. Leaf paths are now reported too, so a leaf
  watcher is correct without every accessory having to watch each ancestor as well.
- The outdoor temperature sensor no longer reports a communication failure after a reading goes
  bad when a perfectly good one was in state moments earlier. Its last-known-good value was only
  ever recorded by a read, so if HomeKit hadn't yet asked, there was nothing to fall back to; it
  is now seeded at startup. Its status characteristics are also pushed before the temperature,
  which can throw — otherwise the very characteristics that explain the failure were skipped.

## [1.1.0] - 2026-07-30

### Added

- **Fan-only mode is now reachable from HomeKit.** The ActronAir app offers Cool, Heat, Fan and
  Auto, but HomeKit's Heater/Cooler has no fan-only target state, so `Fan` was the one mode the
  plugin could not select. Units reporting `ModeSupport.Fan` now get a Fan service on the master
  accessory: switching it on puts the system in fan-only mode (powering it up if it was off, in a
  single atomic power+mode command so a mode picked in the same debounce window can't split it),
  switching it off powers the system down, and its speed slider is the same fan speed as the
  thermostat's. A unit that does not report fan support gets no Fan service, and a cached one is
  removed. The tile carries its own `ConfiguredName` ("&lt;name&gt; Fan"), which is what the Home app
  actually reads for a service since iOS 16 — with only `Name` set it would appear as a second
  tile identical to the thermostat's. It is seeded once and never re-applied, so renaming the fan
  in the Home app sticks across restarts.
- Climate modes are now part of the detected capabilities and are logged at startup alongside
  the model and fan speeds.

### Fixed

- The thermostat only offers the modes the unit reports supporting
  (`UserAirconSettings.ModeSupport`). Previously Cool, Heat and Auto were always offered, so on
  a unit lacking one of them the mode could be picked in the Home app and the resulting command
  was acknowledged by the cloud and ignored by the hardware.
- A system left in fan-only mode from the ActronAir app no longer reports a mode it isn't in.
  The thermostat reported Auto (and logged a "Failed To Get Master Target Climate Mode"
  debug line) because `FAN` matched none of its cases; it now holds its last real heat/cool/auto
  target while the new Fan service carries the actual state, and never reports a mode HomeKit
  was told to expect. Zone accessories in **Enable zone control** mode hold their target the same
  way instead of flattening fan-only to Auto, so a zone tile no longer contradicts the master's.
- The platform accessory's name from `config.json` is trimmed to what HAP accepts, the same way
  zone names already were. It now seeds a second characteristic (the fan's `ConfiguredName`), so a
  stray leading/trailing space would have produced two HAP warnings instead of none.
- A service whose name an accessory derives from the accessory's own ("ActronAir Neo Fan") is no
  longer reconciled away to the bare accessory name, which would have left two identically-named
  tiles in the Home app. The exemption is limited to the accessory that owns such a service, so a
  genuinely stale name — including one left over from a longer previous name — is still corrected.

### Notes

- Dry/dehumidify mode is still not exposed. No unit seen so far reports `ModeSupport.Dry` as
  true, and HomeKit would need a separate Dehumidifier service for it.

## [1.0.1] - 2026-07-29

### Fixed

- HomeKit no longer logs "supplied illegal value" for the master setpoints or the After Hours
  duration on every startup. These characteristics begin at a HAP default below the range the
  plugin sets from the device's own limits, so the stored value was rejected until something
  wrote a valid one. They are now seeded at startup, and the setpoint getters clamp into the
  device's range instead of falling back to a value outside it.
- Zone names are trimmed to what HAP accepts. A name entered in the ActronAir app with a
  trailing space — invisible there — made HomeKit warn that the accessory "may not be added in
  the Home App or cause unresponsiveness". Existing accessories are corrected in place, keeping
  their room, scenes and automations, and every service name is reconciled rather than only the
  accessory's own.

### Security

- Both workflows declare least-privilege `permissions` instead of inheriting repository-wide
  scopes, and the path-write helper's prototype-pollution guard is now explicit at the write
  itself. Behaviour is unchanged; the guard was previously expressed in a form static analysis
  could not follow.

## [1.0.0] - 2026-07-29

First release of **homebridge-actronair-neo**.

### Added

**Accessories**

- Master controller as a Heater/Cooler accessory: mode, fan speed, target temperature,
  current temperature and humidity.
- Each zone as an on/off switch, with its own temperature and humidity sensors. Turning on
  **Enable zone control** instead gives every zone a full accessory with independent
  setpoints.
- Wireless zone sensors report their real battery level, signal strength and connection
  state. Wired sensors get no battery service at all, rather than a permanent fake 100%.
- Away mode, Quiet mode, Continuous fan and Turbo mode switches.
- After Hours as a Valve accessory, so its run duration is adjustable from the Home app.
- Outdoor temperature sensor, shown only when the system reports a usable reading — not
  when the value is absent, out of range, or the unit is reporting a sensor fault.

**Automatic model detection**

- The plugin reads your unit's reported capabilities at startup and exposes only what it
  actually supports: the fan slider offers just the speeds your indoor unit reports, and
  switches for unsupported features are never created. The detected model and capabilities
  are logged once at startup.
- Firmware on some units under-reports its own fan speeds while actively running one. The
  speed currently in use is always included, so it can't disappear from the slider. An
  unrecognised or missing capability list falls back to a working Low/Medium/High set.
- Temperature limits come from the device's own reported range, falling back to built-in
  bounds only when the system reports none.

**Setup**

- Account linking by OAuth2 device code, from a custom page in the Homebridge settings UI:
  it shows a short code and a link, waits for approval, then confirms the linked account and
  the system it found. Your ActronAir password is never entered into Homebridge.
- Accounts with more than one system get a picker; single-system accounts are configured
  automatically.
- The plugin registers no accessories until an account is linked, and says so in the log.
- The settings page distinguishes a revoked link (re-link) from an unreachable cloud (retry),
  instead of reporting both the same way.

**Live updates**

- State arrives over the ActronAir cloud's MQTT feed in about a second, instead of waiting
  for the next poll. Push is always on.
- REST polling always runs underneath as a safety net — it never turns off, only slows down
  while push is healthy, and returns to the configured interval the moment push goes stale or
  drops. Every reconnect resyncs from REST.
- Every push failure — broker discovery, TLS, a rejected connection, a malformed payload, a
  dropped socket — is logged and retried with exponential backoff, and never interrupts
  polling. An expired token is refreshed and retried rather than ending push for the session.
- All accessories share one in-memory state tree, so they stay consistent with each other and
  update only the values that actually changed.

**Reliability**

- A failed discovery never unregisters cached accessories. Only a discovery that succeeds and
  genuinely omits a device removes it, so a cloud outage cannot wipe your HomeKit rooms,
  scenes and automations.
- Cloud rate limiting is respected: the plugin honours `Retry-After`, capped so a hostile or
  broken value cannot park it indefinitely. Server errors are retried, and an expired token is
  refreshed and the request retried once.
- Absent numeric readings from the cloud are treated as missing rather than failing the whole
  status update — one dropped zone sensor can't freeze every accessory on stale state.
- The continuous-fan flag is sometimes acknowledged by the cloud without being applied. The
  plugin re-reads status after setting a fan mode and retries, rather than letting a switch
  claim a state the unit isn't in.
- Commands the cloud doesn't acknowledge surface as failures in HomeKit instead of silently
  appearing to work. Rapid changes (such as dragging a temperature slider) are coalesced into
  a single command.

### Security

- No password is stored anywhere. Only a non-rotating refresh token is persisted; access
  tokens are held in memory only.
- MQTT connections verify the full TLS certificate chain. The broker omits its intermediate
  certificate and is addressed by IP; the plugin supplies the intermediate and sets the
  expected hostname rather than disabling verification.
- Third-party GitHub Actions are pinned to immutable commit SHAs, since the release workflow
  holds write access and a publish token.
- Test fixtures are scrubbed of real account identifiers, system serials and zone names.

### Requirements

- Homebridge 2.x, and Node.js 22 or 24.
- An ActronAir Neo account with at least one registered system. Accounts are linked from the
  plugin settings page; there is no username or password setting, and nothing to configure by
  hand.

[1.2.1]: https://github.com/tinkerologie/homebridge-actronair-neo/releases/tag/v1.2.1
[1.2.0]: https://github.com/tinkerologie/homebridge-actronair-neo/releases/tag/v1.2.0
[1.1.0]: https://github.com/tinkerologie/homebridge-actronair-neo/releases/tag/v1.1.0
[1.0.1]: https://github.com/tinkerologie/homebridge-actronair-neo/releases/tag/v1.0.1
[1.0.0]: https://github.com/tinkerologie/homebridge-actronair-neo/releases/tag/v1.0.0
