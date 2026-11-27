# Architecture

Even Terminal for Codex Mac App has three parts: the source repository, an installed background service,
and a native control app. Only the repository is edited. The installed service is
a frozen copy of a reviewed build, with its own dependencies and integrity record.

```text
Even Terminal on phone/glasses
              │ authenticated HTTP + SSE over the configured network
              ▼
     Managed HTTP bridge ─── private local IPC ─── Codex Mac App
              ▲                                    existing task engine
              │ supervised by
       User LaunchAgent
              ▲
              │ local status/control commands
       Even Terminal for Codex Mac App.app
```

**Remote in the Codex phone app** is a parallel native connection to these Mac
App tasks. It is not part of the Even phone app → bridge message path. This
bridge integrates existing supported Mac tasks, not a separate cloud task engine.

The control window is not in the message path. It calls the bundled
`operations/control.py` using Apple's Python interpreter. Closing the window or
quitting the app does not stop launchd or the bridge. The control app does not send
prompts and does not edit pairing credentials. Its Connect page can reveal the
existing credential as a local QR code only after an explicit button click.

## Source and build

`bridge/` owns the custom implementation. `client-contract/` documents and tests
the adapter in `bridge/client-contract.mjs`; there is one editable adapter source.
The integration patch changes three files in Even Terminal 0.10.4 to connect the
custom provider, preserve event replay, and adapt session behavior.

`scripts/build-runtime.py` validates the npm package version, lockfile integrity,
and original file hashes; applies the patch without fuzzy matching; verifies the
patched hashes; and copies the custom bridge modules into `.build/runtime`.
Build metadata records its input hashes. The development runtime links to local
`node_modules`; installation copies the dependencies into its release directory
and rejects links escaping that frozen package.

## Local storage

The product is named **Even Terminal for Codex Mac App**. Existing internal names such
as `EvenCodexBridge` and the LaunchAgent label remain stable so a display-name
change does not move private data, break pairing, or replace the running service.

| Location | Contents and ownership |
| --- | --- |
| Repository | Editable source, tests, docs, and dependency lock |
| Repository `.build/` | Disposable generated runtime, native app, and local reports |
| `~/Library/Application Support/EvenCodexBridge/releases/` | Installed current and previous frozen packages and manifests |
| `…/EvenCodexBridge/operations/` | Installed supervisor and maintenance helpers |
| `…/EvenCodexBridge/control.json` | References to current/previous releases and existing configuration |
| `…/EvenCodexBridge/preferences.json` | Private display preferences; original formatting is the default |
| `…/EvenCodexBridge/pending-update.json` | Result/status of an explicitly requested bounded idle update |
| `…/EvenCodexBridge/state/` | Durable delivery records, local interaction guards, and prompt queues; must survive updates |
| `…/EvenCodexBridge/run/` and `logs/` | Process locks and bounded operational logs |
| `…/EvenCodexBridge/status.json` and `transition.json` | Latest supervised status and update/recovery record |
| `~/.even-terminal/config.json` | Existing pairing token and network settings; preserved during migration |
| `~/Library/LaunchAgents/com.evencodex.desktop-bridge.plist` | Per-user launchd registration |

Node and `/usr/bin/python3` remain external runtime dependencies. A frozen package
does not freeze these executables or the Codex Mac App. The manifest records the
Node path/version, and validation detects incompatible changes.

## Steer, Queue, and current conversation state

`bridge/local-interaction.mjs` models the temporary controls and draft capture.
The real Mac task remains busy while Even Terminal receives an input-ready view.
A fresh task check precedes each **Steer**, **Send prompt**, or native reply;
stale controls cannot authorize a mutation against a different turn.

`bridge/prompt-queue.mjs` owns a persistent FIFO with up to ten prompts per task.
It stores draft text locally until dispatch, unlike the delivery journal's
identity/acknowledgement records. Queue files are private application state, not
repository content. The queue is separate from the Mac App's native queue and
is not mirrored into that native queue UI. Dispatch uses the existing Mac engine
and delivery correlation; uncertain sends are reconciled rather than retried.

Reconnect replay, message polling, and history restoration refresh authoritative
Mac state before presenting choices. Completed or superseded native interactions
are removed from replay. Accepted ordinary Mac steering messages are displayed
once by their native identity. This keeps the bridge's menus aligned with work
and answers entered through the native apps.

The catalog is read directly from the local task index with Node's SQLite API in
read-only mode. It admits eligible new task subscriptions; an existing
subscription does not need another catalog read to use its controls. Fresh
native state remains the authority for every prompt, steering request, and
answer. Catalog errors use a fixed public message without local database paths.

When the desktop socket is missing or refuses a connection, a paired client
can open saved messages for an eligible local conversation. The reader checks
the account and conversation identity in the index and in the local session
file. It projects completed public user and assistant text from a bounded
portion of the file. It omits tools, reasoning and native action data.
Old or ambiguous storage formats can make saved history unavailable.

A saved-history view suppresses live event replay and interactive controls.
Reopening the conversation requests fresh native state. When the Mac owner
enables native dictation, the provider can submit text in eligible chats through
the signed Codex Mac App utility. It opens the selected chat with its documented
deep link. The utility runs a short stdio session and requests queue listing and
one queue insertion. The open Mac App consumes queued messages for loaded idle
chats. Each submit reserves a unique identifier in the delivery journal before
writing. A native queue acknowledgment records admission. A completed user
item carrying the same identifier in the same chat confirms delivery. The
provider never retries an uncertain insertion. Approvals, steering and
interruptions continue to require the live desktop connection.

For legacy histories the bridge can request public chat items from the signed
app service instead of decoding the transcript. For histories with creator
metadata, the service must confirm both the active user and workspace. For a
user-created fork the native chat must identify the same parent that the bridge
verified locally. Tools, internal messages and control frames are excluded
from the glasses view. Older local chats without creator metadata require the
owner's separate shared-history preference.

## Lifecycle and delivery

The LaunchAgent starts at graphical login when enabled. The supervisor waits for
the configured network, checks the selected release, and starts only its HTTP
child. It can restart that child after failure while leaving the Mac task engine
alone. Network address changes are deferred until the bridge is idle and no
delivery is pending. The service cannot keep the Mac awake or run before login.
Its LaunchAgent uses the `Interactive` process type because phone/glasses
requests need timely responses. Ownership checks also recognize the exact
previous `Background` registration so managed updates can replace it safely.

The reviewed network probe watches Tailscale. Existing LAN/interface modes use
Even Terminal's own resolver; they are shown as configured rather than independently
verified by the controller. No LAN roaming or discovery layer is added.

Prompts and action replies use a durable journal to avoid duplicate submissions.
After an uncertain acknowledgement, the bridge reconciles state instead of
blindly resending. Lifecycle operations refuse changes when an interaction or
unconfirmed delivery may be active. A completed task may remain open on the
glasses; an idle event-stream connection alone does not block maintenance.

The desktop adapter uses private IPC, including the local socket at
`~/.codex/ipc/ipc.sock`. `compatibility.json` is the source for release versions,
the recorded desktop baseline, protocol method versions, and the nonblocking
desktop policy. Builds package copies beside the runtime and operations helpers
and in the native app; installed copies are never edited manually.

Desktop versions do not authorize or disable functions. The adapter attempts
existing methods and checks response identity and structure. Compatible stream
updates with a newer version can still be consumed; malformed state is reported.
Protocol failures do not trigger blind retries of messages or approvals. The
[client contract](../client-contract/README.md) continues to apply.

The authenticated info response includes sanitized observations for connection,
catalogue, history, messages, steering, questions, approvals, interruption, and
queue. Read-only probes check connection and catalogue only. Other functions
become checked through ordinary use, and observations reset on reconnect or a
desktop build change. No health probe creates a task or sends a prompt. The
control UI keeps unobserved features and physical glasses connectivity explicit.
