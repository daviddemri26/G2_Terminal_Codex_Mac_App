# Change log

## Control app 2.0.0 (build 19)

- Fix the Mac updater when a source ZIP extracts with group-writable files.
  Verify the three connector resources against the compatibility policy,
  validate from a private copy, and normalize bundle permissions before signing.
  Pairing files and installed credentials retain their own permission checks.

## Control app 2.0.0 (build 18) / bridge 1.0.0 / gateway 1.0.0

- Add one private endpoint for server and Mac conversations. Keep stable IDs,
  show compact availability marks and preserve recency across reconnects.
- Add a mutually authenticated outbound Mac connection with launchd recovery,
  account checks and explicit local permission to allow actions.
- Persist queued server prompts and delivery reservations. Stop on a missing
  acknowledgment and retain only conversation metadata for offline lists.
- Pin Node 26.15.0 and verify the Even Terminal 0.20.1 protocol reference.
  The separate direct Mac profile retains its compatible patched 0.10.4 runtime.
- Verify the gateway on Linux and macOS alongside existing bridge tests.

## Control app 1.2.9 (build 17) / bridge 0.4.9

- Preserve the dictation dialog when a phone reconnects. Signal submission
  completion or rejection to the originating open view after a real request.
- Show when a prompt request last reached the Mac and whether it contained
  text. Report the queued dictation mode independently of the live desktop socket.
- Verify the original user chat and its parent for shared forks.
  [Validation on the Mac and G2 glasses](docs/validation-0.4.9.md)

## Control app 1.2.8 (build 16) / bridge 0.4.8

- Resolve user-created chat revisions and forks, including an attached chat,
  through the signed service. Before reading or sending, verify the selected
  chat and its original creator, workspace and recorded parent.
- Preserve an already confirmed native receipt in the prompt response.

## Control app 1.2.7 (build 15) / bridge 0.4.7

- Recognize compressed conversation histories and use the signed app’s public
  chat history for compatible older formats.
- Compare both creator identifiers with the active account where needed.
  Shared local chats have a separate opt-in.

## Control app 1.2.6 (build 14) / bridge 0.4.6 — 2026-11-26

- Send a dictation to the selected existing local chat through the signed Codex
  Mac App queue utility when the desktop socket is unavailable.
- Open the selected chat on the Mac so the app can consume its queue. Track
  admission and receipt separately, and recover delivery records after restart.
- Include older eligible chats beyond the former catalog limit of 100.

## Control app 1.2.5 (build 13) / bridge 0.4.5 — 2026-11-26

- Show recent saved messages for eligible local conversations when the desktop
  socket is missing or refuses connections.
- Mark saved views as read-only. Keep previously displayed questions and
  approvals out of replay and preserve the native checks for all live actions.
  [Validation record](docs/validation-0.4.5.md)

## Control app 1.2.4 (build 12) / bridge 0.4.4 — 2026-11-26

- Wait for a usable Tailscale address before starting the HTTP bridge and
  offering pairing. A stopped profile can still report its cached IPv4 address.
- Check local socket reachability in the supervisor and controller. An orphaned
  socket now reports a desktop connection problem even when the HTTP service
  and task catalog are available.
- On the Mac tested with Codex Mac App 26.1120.50957 build 30866, the desktop
  endpoint refused connections. Live history and controls remain unavailable
  on this installation. [Validation record](docs/validation-0.4.4.md)

## Control app 1.2.3 (build 11) / bridge 0.4.3 — 2026-09-23

- Read the task catalog directly with the pinned Node runtime's read-only SQLite
  connection. Task listing no longer launches a Python subprocess that can time
  out under background scheduling.
- Use the catalog to admit new subscriptions. Existing task controls, including
  **Steer**, continue to refresh authoritative native state without depending on
  another catalog read. Preserve final turn, action, and delivery checks.
- Run the managed LaunchAgent with the `Interactive` process type for responsive
  phone/glasses requests. Continue accepting the exact owned legacy `Background`
  registration for safe managed maintenance.
- Present catalog failures without raw local paths or subprocess details. Keep
  all earlier bridge versions available for verified rollback.

The 510 offline tests, guarded installation, and authorized live
**Add prompt → Steer** test passed, including one accepted native steering
receipt and the expected final response. See
[the 0.4.3 record](docs/validation-0.4.3.md) for the separate physical-device scope.

## Control app 1.2.2 (build 10) / bridge 0.4.2 — 2026-09-23

- Include top-level local tasks created through Codex Mac App tools in the task
  catalog. Their `agent_created_thread` source is now recognized alongside `user`
  while preserving desktop ownership and top-level task checks.
- Keep the large-snapshot and failed-attempt repairs from 0.4.1. That installed
  release successfully read all three previously affected tasks; a dedicated
  authorized test then exposed the catalog omission before a bridge prompt was
  sent.
- Preserve bridge 0.4.1 as a supported rollback release and retain existing text
  preferences, adaptive desktop compatibility, and delivery safeguards.

The 498 offline tests, managed installation, and authorized HTTP/SSE message
exchange passed; see [the 0.4.2 record](docs/validation-0.4.2.md). Physical
phone/glasses validation remains separate.

## Control app 1.2.1 (build 9) / bridge 0.4.1 — 2026-09-23

- Decode fragmented desktop snapshots with one frame allocation and direct
  fragment copies. Large task histories no longer repeatedly copy the entire
  accumulated frame and stall other tasks sharing the connection.
- Reuse initial and concurrent snapshot requests. Clear stale task authority
  after a snapshot timeout so a retry must obtain current desktop state.
- Finish repeated provider failures with a visible error and idle status; avoid
  leaving the client falsely busy after a failed attempt.
- Preserve the adaptive compatibility policy and service checks introduced in
  0.4.0, along with delivery correlation and protections against duplicate sends.

All **492 offline tests**, Swift checks, the app build, and signature verification
passed. Managed installation and three installed history reads passed, with
pairing, preferences, and durable state preserved. A dedicated authorized task
was created through Codex Mac App; its bridge prompt was not sent because the
catalog rejected its source. See [the 0.4.1 record](docs/validation-0.4.1.md).
Physical phone/glasses validation remains pending.

## Control app 1.2.0 (build 8) / bridge 0.4.0 — 2026-09-23

- Continue attempting existing functions across Codex Mac App updates without
  requiring an exact app version. Centralize release, runtime, and protocol rules
  in `compatibility.json`, packaged consistently for all components.
- Show individual service and function checks on Overview. Distinguish observed
  success, actual errors, and functions not checked since reconnection. Harmless
  connection/catalogue probes never submit messages or approvals.
- Accept structurally compatible stream updates across version changes, report
  malformed state, and reset health observations after disconnect or app updates.
- Preserve package/Node integrity, the existing Mac task engine, reply correlation,
  durable delivery, queue ordering, and maintenance guards.

Validation is recorded in [the 0.4.0 record](docs/validation-0.4.0.md). Physical
phone/glasses checks remain separate from local and offline checks.

## Control app 1.1.5 (build 7) / bridge 0.3.2 — 2026-09-22

- Refresh the latest Mac state before reconnect replay, message polling, and
  history restoration. Retire answered or obsolete questions so cached controls
  cannot make them actionable again.
- Send ordinary idle follow-ups directly, including after earlier **Add prompt**
  use. Keep explicit confirmation for composition opened while busy, even when
  the response completes during dictation.
- Explain that **New session** is unsupported through the reviewed desktop
  follower connection. Keep existing-task use and no separate CLI engine fallback;
  this does not claim to repair the phone client's microphone behavior.
- Rewrite the README, feature sheet, setup website, and unpublished Even Hub
  guide/listing around Steer / Queue and continuity with Codex Mac App and Remote
  on iPhone. Explain the separate bridge queue and current New session boundary.
- Preserve all reviewed rollback gates, Text settings, queue protections,
  approval correlation, and elapsed-time presentation.

All 451 offline tests, the app build, and managed installation passed.
Pairing and preferences are unchanged. Physical synchronization validation remains
pending; the user reported successful physical Queue use on 0.3.1.
See the [0.3.2 validation record](docs/validation-0.3.2.md).

## Control app 1.1.4 (build 6) / bridge 0.3.1 — 2026-09-21

- Add **Queue** to the captured draft choices, alongside **Steer** / **Send prompt**
  and **Cancel**. Save up to 10 prompts per task in a durable local first-in,
  first-out queue and send one at a time when the Mac task is ready.
- Add optional **View queue** to the existing response-controls menu when nonempty:
  ordered previews, full-text reading, removal, pause/resume, and clearing.
  Reopening an idle task exposes queue controls when attention is needed.
- Keep the Mac App's native queue untouched. Pause waiting prompts after failed,
  interrupted, or explicitly stopped work. Uncertain delivery is never blindly retried.
- Protect nonempty or unreadable queues during maintenance and retain the prior
  release gates, Text settings, reply correlation, and elapsed-time display.

All **416 offline checks** passed, as did the control app build, focused Swift
checks, and signature verification. Control app 1.1.4 build 6 and bridge 0.3.1
are installed; fresh diagnostics passed and pairing/preferences were preserved.
The user reported physical **Add prompt** success on 0.3.0 and subsequently
reported successful **Queue** use on 0.3.1. This does not certify every recovery
case or client version.
See the [0.3.1 validation record](docs/validation-0.3.1.md).

## Control app 1.1.3 (build 5) / bridge 0.3.0 — 2026-09-21

- Add a Stage 1 **Add prompt** prototype behind the existing native interrupt
  confirmation: **Add prompt**, **Stop response**, or **Keep working**.
- Capture a local draft while the Mac turn continues, then offer **Steer** or
  **Cancel**. A finished response needs an explicit **Send prompt** confirmation.
  Later prompts in that conversation retain a preview guard across restarts.
  Timeout or a conflicting interaction closes input without sending.
- Defer **Queue** / queue behavior until physical voice capture
  is verified. Preserve question/approval correlation and compact elapsed labels.
- Update release gates and keep Text settings available for 0.2.8 and 0.2.9.
  Control app 1.1.3 build 5 bundles the updated management helpers.

All 352 offline tests and managed installation passed. The user subsequently
reported successful physical Add prompt use, as recorded with 0.3.1 above.
See the [0.3.0 validation record](docs/validation-0.3.0.md) for the original checks;
the broader physical recovery scenarios were not certified.

## Control app 1.1.2 / bridge 0.2.9 — 2026-09-21

- Compact elapsed timestamps: `[2s]` below a minute, then `[1:04]`, including
  public activity, final answers, and reopened history.

- Show additional public activity in the dim native rows: brief activity headings,
  explicit subagent lifecycle updates, and grouped file-reading, search, and
  command activity when the desktop provides the required metadata.
- Add compact file-change summaries, with line totals only when the available
  diff supports reliable counting; otherwise show the file count alone.
- Keep activity rows out of the final answer, suppress repeated observations,
  and apply the existing **Live progress updates** preference to the added rows.
- Keep Text settings available for both 0.2.9 and the previous 0.2.8 runtime.
  The control app includes the updated version gates.

Offline and installed-service checks passed. Physical-device validation of the
additional rows remains pending. See the [0.2.9 validation record](docs/validation-0.2.9.md)
for the separate results.

## Control app 1.1.1 / Even Hub guide 0.1.1 — 2026-09-21

- Rename the Mac application and source installer to **Even Terminal for Codex Mac App**.
- Use **Even Terminal for Codex Mac App Guide** for the optional Even Hub setup
  companion, shortened to **Codex Mac App Guide** in the Hub manifest, phone
  masthead, and native menu to meet the store's naming rules.
- Update application labels, documentation, and the setup website to explain
  the audience and purpose directly. Existing repository links remain unchanged.
- Preserve the bridge runtime 0.2.8, service identities, and private data paths.
  This is a product-name change, not a network or conversation migration.

## Control app 1.1.0 / bridge 0.2.8 — 2026-09-21

- Add Text settings for timestamps, public progress updates, and paragraph spacing.
  Preserve the 0.2.7 reading experience as the default and keep interactive requests
  and code intact. Settings apply at the next response or reopened history.
- Add a Connect page with an explicitly revealed local pairing QR code and a
  beginner-friendly English GitHub Pages guide.
- Add a guided source installer, private checksum-verified Node download when
  needed, fresh configuration creation, and reuse of supported existing network
  profiles. No separate Codex CLI task engine is installed.
- Default the window app to `/Applications`, while keeping service data per user.
- Show the configured network type, with no changes to its transport. Distinguish
  unverified local-network configuration from the reviewed Tailscale probe.
- Recognize supported desktop builds under either ChatGPT.app or Codex.app in
  standard Applications folders; reject conflicting installed versions.
- Discover Tailscale's existing app-bundled CLI without creating global launchers.
- Provide an optional bounded update command that waits for an idle bridge and
  cancels if the installation or complete candidate changes.

See the [validation record](docs/validation-0.2.8.md) for test results and limits.

## Control app 1.0.0 / repository organization — 2026-09-21

- Establish one source repository with architecture, usage, development,
  maintenance, migration, and provenance documentation.
- Rebuild bridge 0.2.7 from locked Even Terminal 0.10.4 and a reviewed three-file
  patch, without depending on a previously modified global installation.
- Separate source, build artifacts, installed current/previous releases, and
  private configuration/state.
- Add a native macOS control app with a Dock icon, local status, service controls,
  launch-at-login preference, diagnostics, and previous-release rollback.
- Keep the background service independent of the control window and preserve the
  existing pairing and delivery state through managed updates.

These entries describe source changes. Installation and physical-device validation
are separate from the source version and must be recorded when performed.

## Bridge 0.2.7 — imported baseline

- Preserve intermediate public messages in the dim native activity presentation,
  with inline timestamps and no added dash separators.
- Preserve final text timestamps and paragraph breaks, reply correlation,
  deduplication, durable delivery confirmation, and replay behavior.
- Preserve the existing Mac app task engine and managed-service recovery model.

See [import provenance](docs/provenance/import-0.2.7.json) and the
[client contract](client-contract/README.md) for historical validation and limits.
