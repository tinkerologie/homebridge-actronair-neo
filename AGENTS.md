# AI Agent Instructions for Homebridge ActronAir Neo Plugin

> Single source of truth for all AI coding assistants working on this repository.

## Project Identity

| Key | Value |
| --- | --- |
| **Name** | Homebridge ActronAir Neo Plugin |
| **Repository** | `github.com/tinkerologie/homebridge-actronair-neo` |
| **Default Branch** | `main` |
| **Description** | Homebridge plugin exposing ActronAir Neo air conditioning systems to Apple HomeKit and Matter. |

## Mandatory Development Workflow for AI Agents

All AI coding assistants (Claude Code, Gemini, GitHub Copilot, Cursor, Roo, Devin, etc.) MUST strictly adhere to the following workflow when working on this repository:

1. Issue-First Requirement: Never start writing code or creating pull requests without an existing GitHub Issue.
2. Issue Template: Issues must be created using the official Issue Forms (`01-bug-report.yml` for bugs or `02-enhancement-request.yml` for enhancements).
3. Branch Discipline: Always create and work on a dedicated branch (`feat/<issue-id>-<description>` or `fix/<issue-id>-<description>`). NEVER commit directly to `main`.
4. Documentation & Changelog: Update `CHANGELOG.md` under `## [Unreleased]` for any user-facing or architectural changes.
5. Local Verification: Run all test, lint, format, and typecheck commands locally before committing. All tests must pass with zero errors and zero warnings.
6. PR Template Completion: Always use `.github/PULL_REQUEST_TEMPLATE.md`. Complete all fields, link the issue using `Closes #<id>` or `Fixes #<id>` when the PR fully resolves it, or `Part of #<id>` for partial work (only maintainers with write access may write `None`, for housekeeping), and check all Pre-Submission Governance boxes with real terminal output.
7. Draft PR First: ALWAYS open pull requests as DRAFT (`gh pr create --draft`).
8. CI Verification: Wait for CI workflows to run on the draft PR and verify that all status checks pass.
9. Ready for Review: Only mark the PR as ready for review (`gh pr ready`) once all checks pass and all due diligence is verified.
10. Review Clearance: Review and resolve all available review comments; Copilot Free PR review is not a required service. Ensure Codecov reports show zero errors, zero warnings, and no coverage drop.


## Executable Verification Commands

- `npm run build` — Compile TypeScript
- `npm test` — Run unit tests
- `npm run lint` — Check lint and formatting rules with zero warnings
- `npm run typecheck` — Type-check source without emitting JavaScript
- `npm run test:coverage` — Run tests with coverage report

More commands:

```bash
npm run lint:fix        # eslint . --fix
npm run test:watch      # vitest (watch mode)
npx vitest run test/state.test.ts          # single file
npx vitest run -t 'name of test'           # single test by name
npm run watch            # build + npm link + nodemon (runs homebridge -I -D)
npm run prepublishOnly   # lint && typecheck && test && build (also runs on `npm publish`)
```

`npm run build` is `rimraf ./dist && tsc`, `npm test` is `vitest run`, `npm run lint` is `eslint . --max-warnings=0`, `npm run typecheck` is `tsc --noEmit`, and
`npm run test:coverage` writes text and LCOV reports to `coverage/`. Codecov compares project coverage
against the base commit with zero tolerance for drops; enforcement requires a main baseline
and the `codecov/project` check configured as required in the repository settings.

Tests live in `test/`, not next to their source, and are named after the module they cover
(`test/state.test.ts` tests `src/neo/state.ts`). Fixtures are in `test/fixtures/`: real
(anonymised) API payloads — `ac-systems.json`, `rest-status.json` (a full `getStatus`
response), `full-status.json` and `status-change.json` (the two shapes MQTT pushes),
`connection-details.json` (broker connection info, `Port` as a string).

Linting is flat-config ESLint (`eslint.config.js`, `@antfu/eslint-config`) — there is no
`.eslintrc.json`.

## Releasing

`version` in `package.json` is the single source of truth — edit it by hand (or with
`npm version`), update `CHANGELOG.md`, and land it on `main` through the pull request workflow
above. `.github/workflows/release.yml`
runs lint/typecheck/test/build on Node 22.x, 24.x and 26.x, then checks whether `v<version>` is already
tagged: if not, it publishes to npm and creates the tag and GitHub release. If it is, the
release steps skip, so ordinary commits are a no-op and re-running the workflow cannot
double-publish.

Two things about that file that are easy to break:

- **Its name is load-bearing.** npm's trusted publisher is bound to `release.yml`; renaming it
  makes publishing fail with an authentication error that says nothing about filenames.
- **Publishing is credential-free**, via OIDC (`id-token: write` plus `environment: release`,
  which must match what npm has stored). There is no `NPM_TOKEN`, and adding one would not
  help — a mismatch in repo, workflow filename or environment is what breaks it.

`ci.yml` runs the same test matrix for pull requests.

## Architecture

A Homebridge dynamic platform plugin for ActronAir Neo HVAC, talking to the Neo cloud
(`https://nimbus.actronair.com.au`). Layers, outermost first:

1. **`src/index.ts`** registers `ActronAirNeoPlatform` (from `src/platform.ts`) under the
   `ActronAirNeo` platform name (`src/settings.ts`).
2. **`src/platform.ts`** — thin composition root: parses config (`src/config.ts`, Zod), wires
   `NeoSession`, `HapBridge`, and `MatterBridge`, maps discovery results (`src/discovered.ts`)
   into bridge syncs, skips cloud session startup when both bridged HAP and bridged Matter are
   disabled or externals-only, and tears down all three on `shutdown`.
3. **`src/neo/`** — the cloud and domain layer: `session.ts` (`NeoSession`, owning OAuth2, REST,
   MQTT push overlay, candidate system discovery, adaptive single-timer polling, single-owner
   `cloudConnected` transitions, single-hook `EnabledZones` sync, and unified idempotent `close()`),
   `controller.ts` (`NeoHvacController`, the in-process HVAC domain controller centralising reads,
   writes, Setpoint Variance Master nudging, capability/sensor lookups, and typed `NeoControlError`
   failures shared by HAP and Matter), `auth.ts` (OAuth2), `rest.ts` (HTTP + retry + `close()`),
   `state.ts` (`NeoState`, the authoritative state tree with typed `read()`), `paths.ts`
   (dotted/bracketed path get/set), `commands.ts` (`CommandQueue`, debounce + serialise outgoing
   commands), `debouncer.ts` (generic keyed trailing-edge debounce), `schemas.ts` (Zod validation
   plus the unified consumed-field registry `NEO_PATHS` / `CONSUMED_LEAF_PATHS` /
   `validateDeltaValue()` / `isConsumedAncestorPath()` derived from `StatusTreeSchema`),
   `capabilities.ts`, `sensors.ts`, `types.ts` (enums: `PowerState`, `ClimateMode`, `FanMode`,
   `NeoCommand`, `CommandResult`), `mqtt.ts` (`NeoMqtt`, the push transport — see mechanism 8 below),
   `certs.ts` (the MQTT broker's missing TLS intermediate).
4. **`src/accessories/`** — HAP bridge and bindings: `bridge.ts` (`HapBridge`, symmetric with
   `MatterBridge`, owning Homebridge 2.5+ bridged HAP transport guards, cached accessory tracking,
   legacy zone UUID migration, stale service-name reconciliation, disposal-after-init wrapper
   replacement, and teardown), `heaterCooler.ts` (shared HAP HeaterCooler bounds, clamping, mode
   support, and operating-state helpers used by Master and Zone), `master.ts` (`MasterAccessory`,
   one Heater/Cooler + humidity sensor + filter maintenance + a Fanv2 for fan-only mode — see
   mechanism 9 below), `zone.ts` (`ZoneAccessory`, a Switch or, with `zonesAsHeaterCoolers`, its
   own Heater/Cooler + humidity + battery), `modeSwitch.ts` (`ModeSwitchAccessory`, shared by
   away/quiet/continuous-fan/turbo), `afterHours.ts` (`AfterHoursAccessory`), `outdoorTemp.ts`
   (`OutdoorTempAccessory`), `types.ts` (`HapAccessoryContext`, `HapBinding`, `runHapControl`).
   Accessories talk to `NeoHvacController` / `NeoState`; none touch `NeoRest` directly.
5. **`src/matter/`** — Matter bridge and bindings: `bridge.ts` (`MatterBridge`, honouring
   Homebridge 2.5+ bridged Matter transport guards, single-session registration tracking, deferred
   binding/cache commits, atomic thermostat limit push, and teardown), `master.ts`, `zone.ts`,
   `switches.ts`, `sensors.ts`, `valve.ts`, `thermostat.ts`, `types.ts` (dynamic
   `api.matter.clusterNames`/`types`/`status` lookups with Homebridge 2.0–2.4 fallbacks and zero
   runtime `homebridge` imports).
6. **`homebridge-ui/`** — the custom settings page. `server.js` runs the OAuth2 device-code
   flow server-side (`/device-code`, `/poll-token`, `/session`, `/account`); `public/index.html`
   is the browser side that polls it and shows linked-account status.

`GLOSSARY.md` defines the canonical domain language (`Master`, `Zone`, `Setpoint Variance`,
`Continuous Mode`, `After-Hours`), and `actron_api_documentation.md` documents the upstream cloud
API.

### Mechanisms that are easy to break without knowing why they exist

1. **One session-owned poll loop; accessories are event-driven, not timer-driven.**
   `NeoSession` (`src/neo/session.ts#schedulePoll`) self-reschedules a single `setTimeout`
   (`poll()`) rather than a fixed `setInterval`, so the interval itself can widen/narrow between
   ticks (see mechanism 8 — MQTT push health). Accessories subscribe to `NeoState.onChange`,
   updating only the HomeKit characteristics or Matter clusters whose backing path is in the
   changed set (or `'*'` on a full replace). Polling and pushing blindly on every tick causes
   spurious HomeKit "characteristic value ignored" warnings when nothing actually changed, which
   is why updates are scoped to the paths that moved. Both `HapBridge` (`isBridgedHapSupported()`
   checking `isHapEnabled()` and `isHapExternalsOnly()`) and `MatterBridge`
   (`isBridgedMatterSupported()` checking `isMatterAvailable()`, `isMatterEnabled()`,
   `isMatterExternalsOnly()`, and `api.matter`) honour Homebridge 2.5/2.6 transport guards so
   disabled or externals-only bridges skip bridged orchestration without touching cached
   accessories (and `ActronAirNeoPlatform` skips starting `NeoSession` when neither bridged
   transport is active). Each HAP wrapper owns its state unsubscribe closure and exposes
   `dispose()`; `HapBridge` releases it after a replacement initializes, on removal, and on
   shutdown. Discovery must recheck shutdown (`NeoSession.isClosed` / `MatterBridge` disposal)
   after awaits before creating resources or registering accessories. `MatterBridge` defers
   committing `bindings` and cached accessory updates until after `registerPlatformAccessories()`
   / `updatePlatformAccessories()` resolves, and removes stale tracking only after
   `unregisterPlatformAccessories()` succeeds.
   Homebridge restores cached Matter endpoints with stub handlers and their cached cluster
   values. Only `registerPlatformAccessories()` attaches the plugin's handlers, and
   `updatePlatformAccessories()` only merges metadata. So each cached Matter accessory is
   re-registered once per session (`registered` in `MatterBridge`), and its live state is
   pushed straight after, because `NeoState` already holds it and later polls see no diff.
   Homebridge also never applies a re-registered or updated accessory's `clusters` to a reused
   endpoint. That has two consequences:
   - **Limits:** a thermostat's changed limit attributes (`changedLimits()` in
     `src/matter/thermostat.ts`) travel in the *same* write as its setpoints, via
     `binding.update('*', restoredFrom)`. Don't split them into separate writes. Homebridge's
     `updateAccessoryState()` only emits an event and returns, so separate writes aren't ordered
     and their failures aren't reported. matter.js validates a single write as one transaction,
     which was verified on the real `ThermostatServer` in every direction.
   - **Clusters:** a zone only declares a `powerSource` cluster its cached endpoint already has.

2. **`NeoState` (`src/neo/state.ts`) is the single authoritative tree.** Its change set reports
   **leaf paths, including when an optional subtree appears or disappears wholesale** — `diffPaths`
   cannot recurse into `undefined`, so that case is detected at the parent (`Alerts`,
   `LiveAircon.OutdoorUnit`, `UserAirconSettings.AfterHours`, `TurboMode`) and the leaves beneath
   are then emitted explicitly. Every accessory watches leaves, so without that they all silently
   keep their previous value through exactly the transition that matters. Don't "simplify" it back
   to emitting only the parent, and don't paper over it by making accessories watch ancestors too —
   that's the same bug re-introduced N times, once per accessory that forgets.
   `replace()` takes a full snapshot (a REST poll or an MQTT full-status). `applyDelta()`
   takes a flat map of dotted/bracket paths (`RemoteZoneInfo[0].LiveTemp_oC`) — the same
   notation Neo uses for both MQTT status-change deltas and outgoing commands, see
   `src/neo/paths.ts` — and does not flatten object values. `applyDelta()` reports `ok: false`
   with the offending paths in `rejected` when a path it knows carries a value it cannot accept;
   callers must treat that as "resync from REST" rather than ignore it, or HomeKit drifts from
   the device with no error ever surfacing. A path the plugin simply doesn't read is different:
   it lands in `ignored`, leaves `ok` true, and triggers no resync — the cloud bundles fields we
   don't consume into the same broadcast as ones we do, so treating those as failures would
   discard every real update. When an `ignored` entry carries an object or array value,
   `NeoMqtt.handleMessage()` classifies its path via `isConsumedAncestorPath()`: an object at an
   unread path (e.g. `NV_Schedule.Events`) is ignored quietly at debug level, whereas an entry
   whose path is a strict ancestor of a consumed path (e.g. `UserAirconSettings.AfterHours`)
   logs a warning and requests a REST resync so nested consumed values do not stay stale.
   Verified against live broker traffic; don't "tighten" it back.

3. **Command layer (`src/neo/commands.ts` + `debouncer.ts`).** Three things compose:
   - A keyed trailing-edge debounce (`Debouncer`) — a burst of calls under the same key (a
     slider drag, rapid toggles) collapses into a single outgoing command, and every caller
     that scheduled during the window shares the one resulting promise.
   - A serial dispatch chain (`CommandQueue.enqueue`) — one command in flight at a time, in
     order; a failed command must not wedge the chain for whatever comes after it.
   - A local `enabledZones` array, mutated synchronously on `ZONE_ENABLE`/`ZONE_DISABLE` and
     only turned into the wire `SET_ENABLED_ZONES`-style command at flush time from that
     merged array — so toggling two zones in quick succession doesn't have the second
     command overwrite the first's intent. `syncEnabledZones()` deliberately skips
     reconciling from a status poll while a zone toggle is still pending.

4. **Zod strategy and unified consumed-field registry (`src/neo/schemas.ts`).**
   Every schema is `z.looseObject`, listing only the fields the plugin actually reads —
   unknown upstream fields pass through untouched instead of failing validation. Numeric
   fields the API sometimes returns as strings (`ConnectionDetailsSchema.Port`, the
   `NV_Limits` setpoint/variance fields) use `z.coerce.number()` (with absent-numeric sentinels
   `"NA"`, `null`, `""` mapped to `undefined`). This coercion is deliberate, not laziness:
   without it, one bad field fails the whole status parse and freezes every accessory on stale
   cached state until the next successful poll. `schemas.ts` also derives the unified
   consumed-field registry (`NEO_PATHS`, `ConsumedPath`, `CONSUMED_LEAF_PATHS`,
   `validateDeltaValue()`, `isConsumedAncestorPath()`) directly from `StatusTreeSchema`, so
   REST snapshot parsing, typed `NeoState.read()`, and MQTT delta validation share a single
   source of truth and cannot drift.

5. **Never unregister accessories on a failed discovery.** `NeoSession#discover` only invokes
   `onDiscovered` (which runs `HapBridge.sync()` and `MatterBridge.sync()`) after a discovery
   that genuinely succeeded (system found, status fetched); only those bridge syncs call
   `unregisterPlatformAccessories` for devices genuinely absent from the latest discovery. A
   caught error during discovery logs, keeps the existing accessories untouched, and schedules
   the poll loop to retry later. Getting this backwards wipes the user's HomeKit and Matter
   rooms and automations, and that's unrecoverable for them.

6. **Zone setpoint limits come from what the device reports**, never a hardcoded band.
   Absolute bounds come from `NV_Limits.UserSetpoint_oC`. The band around the master comes
   from `resolveZoneVariance()` (`src/neo/capabilities.ts`, shared by the HAP and Matter
   zones): first `NV_Limits.UserSetpoint_oC.VarianceAbove/BelowMaster*` when either is
   non-zero, otherwise the symmetric `UserAirconSettings.ZoneTemperatureSetpointVariance_oC`.
   Neo reports every `NV_Limits` variance as 0 (confirmed on a live NTW-1000: all four 0,
   the symmetric field 2), and the Neo app enforces the symmetric field (upstream
   ActronAirAPI `96e8a31`). Only a non-zero value is a constraint; zero or absent means "no
   constraint relative to the master". When a zone value falls outside the band, the master
   setpoint is nudged rather than the zone value being clamped. Don't replace this with a
   fixed ±2°C rule: the 2 seen in practice is a device-reported value that differs by unit.

7. **Auth (`src/neo/auth.ts`) is OAuth2 device-code flow.** Only a non-rotating refresh
   token is persisted, and it lives in the plugin's `config.json` (written by the
   `homebridge-ui` settings page), not in a token file. Access tokens are minted on demand
   and kept in memory only (`NeoAuth`), with concurrent callers sharing one in-flight
   refresh. The access token also doubles as the MQTT password (`src/neo/mqtt.ts`), which is
   why `getAccessToken()`/`invalidate()` are shaped as a small reusable surface — `invalidate()`
   is called both after a REST 401 and after the broker rejects a CONNACK, so either transport
   forces the next attempt to fetch a genuinely fresh token rather than trusting a stale cache.

8. **MQTT push (`src/neo/mqtt.ts`) overlays the REST poll loop, it never replaces it.**
   Every failure — broker discovery, TLS, a rejected CONNACK, a malformed payload, a lost
   connection — is caught, logged and backed off (0.5s → ×2 → 60s cap, reset on a successful
   connect), never thrown. `NeoSession` (`src/neo/session.ts`) widens its poll interval to a
   5-minute safety-net cadence (`PUSH_HEALTHY_POLL_MS`) while `NeoMqtt.healthy` and snaps back
   to `refreshInterval` the instant it isn't, driven by `NeoMqtt`'s `onHealthChange` callback
   rather than waiting for the next poll tick.
   On every connect it publishes `getAll` to `.../app/cmd`, as the Neo app does, and the
   full-status answer refreshes state. A REST resync stays the guarantee: it runs at once if
   the publish fails, or after 15s if no full status arrived. Don't drop the fallback, or a
   change missed while disconnected could persist until the 5-minute safety-net poll. The
   exception: when reconnecting while `cloudConnected` is false (a poll failed during the
   outage), it resyncs from REST straight away instead of sending `getAll`. Only a REST
   status's `isOnline` restores that flag, and healthy push widens polling to 5 minutes, so
   waiting on `getAll` would leave every write refused as "offline" for that long.
   Client id is a **fresh random id with `clean: true` on every connect**, not a persisted
   stable one — matching the repo owner's own working Home Assistant integration against this
   same broker, which commented that there's no session worth resuming and a persistent
   session just leaves orphans on the broker, while a stable id can collide with itself across
   a container restart because brokers evict whichever client already holds it. The TLS chain: the broker
   serves a genuine `*.actronair.com.au` cert but omits the intermediate and is dialled by IP,
   so `src/neo/certs.ts` supplies the missing intermediate (appended to
   `tls.rootCertificates`, never replacing it) and `servername` is set to a covered hostname —
   `rejectUnauthorized` stays `true` throughout.

9. **Fan-only mode lives on a Fanv2 service, not the thermostat.** HomeKit's HeaterCooler has
   exactly Off/Heat/Cool/Auto — there is no fan-only target state — so `ClimateMode.FAN` is
   unreachable through `TargetHeaterCoolerState` no matter how it's mapped. `MasterAccessory`
   therefore adds a Fanv2 alongside the HeaterCooler (only when
   `UserAirconSettings.ModeSupport.Fan` says the unit has it), and while the unit is in FAN mode
   `getTargetClimateMode()` *holds its previous* heat/cool/auto value rather than reporting one
   the unit isn't in. That getter must also never return a value outside the `validValues` the
   same constructor set from `ModeSupport` — HAP rejects it outright, which is why it filters
   through `climateTargets` instead of trusting the device's `Mode` string. `deriveModeSupport()`
   reports the device honestly, per field, including a unit that claims no cool/heat/auto at all;
   HAP's "validValues can't be empty" compromise deliberately lives in the HAP HeaterCooler
   helper (`resolveAllowedHapClimateModes()` in `src/accessories/heaterCooler.ts`, with a
   warning) rather than being smuggled into the capability, where every other consumer would
   then believe in modes the hardware rejects. Fanv2's `Active`
   off-write powers the *system* down, because in fan-only mode the fan is the system running;
   an off-write while the unit is in another mode is a deliberate no-op, since HomeKit sends one
   every time the mode leaves FAN. The tile's name lives in **`ConfiguredName`**, not just `Name`:
   since iOS 16 the Home app seeds a service's name from the *accessory* name and syncs per-service
   names through `ConfiguredName`, so `Name` alone leaves a fan tile indistinguishable from the
   thermostat next to it. It is declared via `addOptionalCharacteristic` first (it is not in
   Fanv2's HAP definition, and `getCharacteristic` would log a characteristic warning every
   startup otherwise) and seeded **only while empty** — the Home app writes a user's rename back
   into that same characteristic, so re-applying it on every startup silently reverts their choice
   on every restart. Checking for an empty value rather than "is the service new" is what also
   gives a service cached from before this existed a name at all. `nameSubService()` applies all of
   that to every service needing its own name (the fan, the filter), and the suffixes it uses are
   exported as `MASTER_SERVICE_NAME_SUFFIXES` so `HapBridge`'s (`src/accessories/bridge.ts`)
   stale-name reconcile can exempt exactly those and nothing else — a prefix test there would
   re-exempt genuinely stale names.
   Dry mode has no equivalent yet — no unit seen reports `ModeSupport.Dry`.

10. **`StatusActive`/`StatusFault` belong on sensor services only, and mean what HAP says.** Every
    sensor here serves a last-known-good reading rather than a fabricated one, so without
    `StatusActive` nothing distinguishes a live value from one the controller stopped reporting.
    `StatusFault` is reported *only* where the device names a sensor fault
    (`LiveAircon.OutdoorUnit.AmbientSensErr` → the outdoor sensor). A system-wide `ErrCode` is not
    a sensor fault, and HeaterCooler has no such characteristic in its HAP definition at all, so
    pushing system errors through either would be a lie the Home app is entitled to ignore — which
    is why `LiveAircon.ErrCode` and `Servicing.NV_ErrorHistory` stay unexposed rather than being
    bolted onto a service that would misreport them.
    In `outdoorTemp.ts` the status characteristics are pushed **before** `CurrentTemperature`,
    which throws when no usable reading has ever arrived: `NeoState.emit` swallows a throwing
    listener, so the reverse order silently dropped the characteristics explaining the failure.

## Boundaries and Safety Constraints

- Always: Write tests for any new or modified functionality, verify changes locally, and update CHANGELOG.md under `[Unreleased]`.
- Ask first: Major architectural changes, removing public APIs, or adding heavy external dependencies.
- Never: Commit secrets, credentials, API keys, or private certificates. Never commit directly to `main`.

## Issue and Pull Request Governance

These rules apply to every contributor, including AI coding agents. The full org-wide rules are in
[GOVERNANCE.md](https://github.com/tinkerologie/.github/blob/main/GOVERNANCE.md).

1. **Issue first.** Open an issue with the bug or enhancement template before opening a pull
   request. Keep the title prefix `[Bug]:` or `[Enhancement]:`, followed by a space and the title.
   Automation applies the `bug` or `enhancement` label when it can tell the type. The labeler skips issues labeled
   `question`, `duplicate`, `invalid`, `wontfix`, or `no-type`, and never re-adds a type label that
   a maintainer removed.
2. **Link the issue.** In the PR's **Related Issues** section, write `Closes #<number>` (or `Fixes`
   or `Resolves`) when the PR completely resolves the issue; these keywords close it on merge. Use
   `Part of #<number>` or `Related to #<number>` for partial work. The linked issue must exist; an
   issue in another public repository (`owner/repo#123`) is fine. Only authors with write access or
   higher (maintainers) may write `None`, for housekeeping such as CI,
   documentation, or dependency updates; PR governance rejects `None` from everyone else.
3. **One change at a time.** Contributors without write access can have at most 2 open, non-draft
   pull requests here. GitHub enforces this limit, and draft pull requests do not count toward it.
   Do not open PRs that edit the same files as another open PR, such as `CHANGELOG.md`,
   translations, `README.md`, or generated bundles. Wait for the first to merge, rebase, then
   continue.
4. **Act on the Tinkerologie-Bot report.** When PR governance fails, Tinkerologie-Bot posts one comment
   listing every problem as a numbered item. Fix each item by editing the PR description or pushing
   the missing change; the check re-runs and the comment updates to passed.
5. **Rebase before review.** Rebase on `main` before marking a PR ready for review.
6. **Resolve conflicts first.** When a PR gets the `conflicts` label, rebase on `main`,
   resolve the conflicts (keep every `CHANGELOG.md` entry under `[Unreleased]`), re-run the tests,
   and force-push before doing any other work.
7. **Stale items.** Issues and PRs with no activity for 14 days are labeled `stale` and closed 30
   days later unless there is new activity. These labels are exempt:
   - Stale exemptions follow the [organisation's protected-label policy](https://github.com/tinkerologie/.github/blob/main/GOVERNANCE.md#5-stale-items), including Matt Pocock workflow states. Repository-specific exemptions are in `.github/workflows/stale.yml`.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues on `tinkerologie/homebridge-actronair-neo`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels are used as named (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root, both created only when first needed. See `docs/agents/domain.md`.
