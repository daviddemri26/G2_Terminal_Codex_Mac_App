# Bridge 0.4.7 validation

Validated on November 26, 2026 with Codex Mac App 26.1120.50957 (build 30866),
Even Terminal 0.10.4 and Node 26.9.0.

## Offline checks

`npm ci --ignore-scripts` restored the locked dependencies. `npm run check`
passed all 568 tests across 374 unit tests, 28 integration tests, 127 operations
tests and 39 build tests. The Swift controller tests passed. The 1.2.7 control
app (build 15) passed macOS bundle signature verification.

## Installed service and older conversations

Before installation, the signed read-only API returned ten visible messages
from an older chat whose archive lacks the account-scoping marker. The creator
and workspace recorded for the chat matched the active account. The sample
contained both user and assistant messages.

The managed idle installer activated the reviewed 0.4.7 build. Diagnostics
verified the active runtime and the previous 0.4.6 rollback release. The
managed app installer installed control app 1.2.7 (build 15), and its installed
signature verified. The pairing configuration, bridge prompt queue and
preferences retained their original fingerprints.

Using the installed runtime, the signed API again returned ten visible messages
from the selected older chat. The paired bridge's authenticated HTTP interface
listed 173 chats, included that chat once, and returned ten messages from it.
The dedicated shared-chat opt-in remained disabled.

## Physical G2 check

The user sent the original test once from the glasses on bridge 0.4.6. Before
installation the pending entry became a delivery receipt. Its client message
ID, turn ID and item ID all matched the saved user item in the selected Codex
Mac App chat. The delivery journal then contained zero pending prompts. The
0.4.7 checks used read-only requests throughout and preserved that receipt.
