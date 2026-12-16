# Maintenance

Use Even Terminal for Codex Mac App for ordinary status, start/stop, launch-at-login settings, diagnostics,
and rollback. Runtime updates are reviewed local installations; there is no remote
update feed or automatic download of GitHub code.

## Update an existing managed Mac installation

Download the complete reviewed source and unzip it in a fresh directory.
Keep the Codex Mac App running. Quit the **Even Terminal for Codex Mac App**
controller with ⌘Q, then double-click **Update Even Terminal for Codex Mac
App.command** in Finder. Opening this file starts the update. Keep the
Terminal window open until it reports that both components passed verification.

The updater recognizes a single signed controller in `/Applications` or
`~/Applications` and uses the existing managed installation for the signed-in
Mac user. It checks the old release and its Node executable before building
the new release. It restores pinned packages with lifecycle scripts disabled,
runs the offline suites and native checks, and waits up to five minutes for
the controller window process to quit. The existing update queue then waits
up to 20 minutes for three consecutive idle checks. It never forces a quit or
retries an uncertain delivery.

The updater checks the bridge, its rollback release and local settings before
replacing the controller in the same Applications folder. The old app is
saved under `~/Library/Application Support/EvenCodexBridge/app-backups`.
If the bridge verifies but the controller replacement fails, close the
controller and reopen the same updater. It skips a matching runtime to
preserve the original rollback. A failed idle check leaves the controller
untouched. Leave the old Node executable in place for rollback.

Pairing, launch-at-login and formatting preferences remain in place. The
updater does not import private links, enable write access or send prompts.
Once the controller opens, follow [Connect the Mac](../gateway/mac.md) to
import your private link explicitly. Device connectivity still needs a test
from the phone and glasses.

To inspect the prerequisites without starting an update, run
`/usr/bin/python3 -IB scripts/guided-update.py --check` from the repository
root. Using `--apply` starts the same update as the Finder launcher. The
separate **Install** launcher is for new installations.

## Read status first

These commands do not submit prompts or change the service:

```sh
python3 operations/control.py status
python3 operations/control.py diagnose
python3 operations/manage.py health
```

`status` is a lightweight live summary. `diagnose` performs full runtime and
previous-release integrity checks and returns a restricted diagnostic summary.
The older `manage.py check-update` command is a local health/source-change check,
not a query for an available online release.

## Install a reviewed runtime

For the first repository migration of an already managed, identical 0.2.7 release,
use the [adoption procedure](migration.md) to preserve its running processes and
previous release. The following procedure is for an actual runtime replacement or
an initial installation after its local configuration and prerequisites exist.

Keep Node 26.9.0 at its recorded path for the old frozen release. The Mac
installer can download and verify Node 26.15.0 in a separate directory when
the version on your path differs. From the repository root, select the
reviewed executable and use it for all subsequent commands in the same shell.

```sh
NODE_BIN="$(python3 scripts/ensure-node.py --apply --path-only)" && export PATH="$(dirname "$NODE_BIN"):$PATH"
```

Restore, build and pass the offline checks in [development](development.md).
Preview the runtime installation without staging a new release.

```sh
python3 operations/manage.py install --source "$PWD/.build/runtime" --node "$NODE_BIN"
```

After reviewing the candidate, install it when the service is idle.

```sh
python3 operations/manage.py install --source "$PWD/.build/runtime" --node "$NODE_BIN" --apply
```

The manager verifies compatibility and stages a full release while the old service
remains available. It checks idle/pending-delivery state again before switching,
records a recovery transition, installs the operations helpers, and checks the new
authenticated HTTP version. Pairing configuration stays at its existing path.

The current release becomes the previous release. A successful installation keeps
those two releases and prunes older managed release directories. Source archives
and independent backups are not removed. Do not edit an installed release: its
manifest verifies file content and links.

On startup failure, the manager attempts to restore the verified previous release
only when no interaction may be active. An uncertain delivery defers recovery;
inspect the Mac task and diagnostics instead of forcing a switch or deleting state.

A first migration from an **unmanaged** bridge needs a freshly verified listener
PID and a reviewed `--previous-source` for recovery. Do not reuse an old PID or
invoke the older global-package installer. An already managed installation uses
its saved current release automatically and needs neither of those arguments.

## Control commands

```sh
python3 operations/control.py start --apply
python3 operations/control.py stop --apply
python3 operations/control.py restart --apply
python3 operations/control.py rollback --apply
```

These commands check installation ownership and refuse unsafe lifecycle changes.
Start can resume the same verified release when the service is completely stopped,
even if its delivery journal needs reconciliation. It keeps the journal intact and
does not resend messages. Uncertain delivery still blocks stop, restart, rollback,
and runtime replacement.
Stopping the bridge does not stop the Mac task engine. A manual start/stop does not
rewrite the saved launch-at-login preference. Rollback exchanges current and
previous release references after verifying the previous runtime; it never falls
back to an unpatched global npm provider.

The launch preference is passed as JSON on standard input:

```sh
printf '%s\n' '{"launchAtLogin":true}' | python3 operations/control.py set-preferences --apply
```

This changes launchd's saved login preference. Use Start or Stop for an immediate
service change. All control mutations require `--apply`; omitting it returns an
error without changing the service. The native app supplies it for explicit button
actions. The separate `manage.py` installer supports a non-mutating plan.

Text preferences are separate display settings. They do not restart the service,
change permissions, or edit the delivery journal:

```sh
printf '%s\n' '{"showTimestamps":true,"showProgressUpdates":true,"paragraphSpacing":"original"}' | python3 operations/control.py set-formatting --apply
python3 operations/control.py reset-formatting --apply
```

For an authorized update while a conversation is active, a bounded worker can wait
for three consecutive idle observations before invoking the normal guarded manager:

```sh
python3 scripts/install-when-idle.py --source "$PWD/.build/runtime" --node "$NODE_BIN" --apply
```

This waits at most 20 minutes by default. It cancels if the installed release or
candidate changes, never forces a restart, and never retries an uncertain install.
Its local result is in `pending-update.json` under Application Support. This is a
single explicitly requested update, not an online update feed.

## Recovery after an update

After a Mac App update, the bridge reconnects and attempts its existing functions.
A version change alone does not disable observation, messages, Steer, Queue, or
replies. Open **Overview → Service checks** to see observed health. **Check services**
also verifies installed files; it never sends a test message or approval. Functions
not used since reconnection remain **Not checked**. Connection probes do not
certify message or approval behavior.

Update this bridge when an actual protocol change requires adaptation. Record
method versions and release rules in the single `compatibility.json` policy.
The Node runtime remains a pinned dependency: its version and package integrity
require review, so reinstalling cannot silently approve a Node upgrade.
An unsupported release must not silently start a second task engine. Restoring a
previous bridge cannot by itself restore an older Mac App or Node executable.

If Tailscale reports **Stopped**, reconnect its existing profile. Its CLI can
still return a cached IP while stopped. Bridge 0.4.4 checks that macOS can bind
the address before starting the HTTP service or offering it for pairing.

If the service and task catalog respond but **Desktop protocol** fails, open
Codex Mac App and check again after it finishes starting. A socket file can
remain on disk after its listener disappears. On the Mac tested on November 26,
2026, Codex Mac App 26.1120.50957 build 30866 was open and the endpoint still
refused connections. Bridge 0.4.5 can still show the task list and open saved
messages for supported conversations. A **Saved history only** notice means
the client is displaying messages recorded on the Mac. Reopen the conversation
when the desktop connection returns to regain live controls.

On 0.4.6 the owner can enable dictation through the signed utility bundled in Codex
Mac App. The setting applies across eligible chats. A paired client shows whether
dictation is available for the selected chat. A queued or unconfirmed delivery
protects the installation until the corresponding user message is observed.
Keep the existing delivery journal when restarting or updating. See the
[dictation instructions](usage.md#dictation-in-an-existing-chat).

If the bridge port belongs to another process,
inspect the owner rather than killing unrelated processes.

To remove automatic service registration while retaining configuration, state,
logs, and releases:

```sh
python3 operations/manage.py uninstall --apply
```

Do not delete the support directory or delivery journal as an uninstall shortcut.
Removing the native control app alone does not uninstall the background service.
