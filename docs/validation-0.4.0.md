# Validation: bridge 0.4.0 / control app 1.2.0 build 8

Prepared on 23 September 2026 for **Even Terminal for Codex Mac App**.

## Scope

Replace exact desktop build locks with observed service health. Centralize the
desktop policy, release versions, Node pin, and IPC method versions in
`compatibility.json`. Desktop updates and ambiguous installed build metadata do
not disable functions. Real protocol/correlation errors, runtime integrity, and
uncertain delivery protections remain enforced.

Overview lists 15 service/function checks, with Working, Needs attention,
Not checked, and Information states. Read-only checks never create tasks or send
messages/approvals. Function observations are collected during ordinary use and
reset on connection/build changes. A timestamp identifies the last real check;
polling a connected socket does not manufacture a new successful IPC exchange.

## Offline checks — passed

`npm ci --ignore-scripts` restored pinned dependencies. The final `npm run check`
passed **481 tests**: 305 Node unit tests, 24 integration tests, 113 operations
tests, and 39 build/installer tests. Focused Swift tests, the complete native app
build, and signature verification passed. `git diff --check` passed.

Coverage includes unknown future desktop versions, newer structurally compatible
stream notifications, malformed and dangling canonical state, immutable delivery
correlation, no automatic mutation retries, actual-use health recovery, connection
epoch resets, sanitized telemetry, old-controller responses, old installed helper
sets, ambiguous desktop metadata, and policy packaging consistency. Integrity and
pending-delivery guards retain regression coverage.

## Visual and installed-service checks — passed

The synthetic preview was visually inspected on Overview and its service list.
Controls were disabled and preview data was explicitly labeled. The managed
installers then installed bridge **0.4.0** and control app **1.2.0 build 8** after
checking idle state. Bridge **0.3.2** remains the verified rollback release; the
previous native app was saved by the app installer.

Fresh diagnostics against Codex Mac App **26.917.62051 build 10789** returned
`ready`: owned HTTP service, Tailscale, task catalogue, and IPC initialization
were available. Active and previous runtime integrity passed, the installed
policy matched the source, and the installed runtime matched the tested build.
Private before/after fingerprints confirmed unchanged pairing configuration,
text preferences, and durable state files.

The installed window was reopened. **Check services** completed through the UI
and displayed runtime verification while keeping unused message/reply functions
Not checked. The updated application remains open for the user.

## Physical phone/glasses checks — not performed

No live prompt, steering message, question answer, approval, interruption, or task
creation was sent. Message delivery and physical phone/glasses rendering remain
unverified for this release. An available socket or successful handshake does not
certify those functions; their rows update during actual use.

## Limits

This integration still uses a private desktop protocol. Additive compatible
changes are accepted; a real incompatible schema or operation may require a
bridge adaptation. A new app version alone does not. The Node dependency remains
reviewed and pinned separately. No public deployment, push, or release tag was
performed as part of this local update.
