# Validation: bridge 0.4.2 / control app 1.2.2 build 10

Prepared on 23 September 2026 for **Even Terminal for Codex Mac App**.

## Scope and confirmed cause

Include eligible top-level local tasks created through Codex Mac App tools in
the bridge catalog. A dedicated task, explicitly authorized by the user for a
live message test, was created successfully in Codex Mac App but could not be
selected through the bridge. The catalog accepted only the `user` source.

The new task had the expected `Codex Desktop` originator, no agent path, and a
source of `agent_created_thread`. The catalog now accepts that source alongside
`user` while retaining its desktop-originator, local-task, and top-level-task
checks. This does not make delegated subagent tasks eligible or permit the
bridge to create tasks itself.

The repair retains the adaptive compatibility policy from 0.4.0 and the decoder,
snapshot coordination, and failed-attempt fixes from 0.4.1. A timed-out snapshot
cannot regain authority through incremental patches alone. Shared requests
expire at their original deadline so overlapping callers cannot indefinitely
extend a lost request. Bridge **0.4.1**
remains supported for rollback and text preferences.

## Installed predecessor checks — passed on 0.4.1

Managed bridge **0.4.1** successfully read all **three** previously affected
tasks in approximately **5,860**, **746**, and **144 milliseconds** through the
installed provider, including provider processing. These measurements cover
more work than the source follow/refresh timings in the 0.4.1 record and are not
directly comparable to those timings.

Active and previous runtime integrity passed. Before/after fingerprints of four
private files confirmed preservation of the checked configuration, preferences,
and durable state. These checks validate the installed predecessor's recovery; they do not
certify the new 0.4.2 build.

## Authorized live message check — passed

The user authorized creation of a dedicated task and a test prompt. Task
creation completed in Codex Mac App and returned the expected initial `TEST OK`
response. The first bridge attempt stopped at catalog selection, before the
bridge sent the test prompt. The initial Mac App response does not certify
bridge message delivery.

After installation of 0.4.2, the task appeared in the catalog. One prompt,
`Réponds : TEST OK`, was sent through the installed authenticated HTTP bridge.
It returned HTTP 202 and produced exactly one new native turn, with the new
user input and expected assistant reply. The live SSE stream delivered the
successful `TEST OK` result and then idle, with no error event. A subsequent
history read confirmed that this was a new response, not the initial Mac App
reply. The durable delivery journal had no pending submission afterward.

Private task identifiers, contents, configuration hashes, and raw diagnostics
are omitted from this record. Authorization for this dedicated test does not
make ordinary health checks send prompts.

## Final offline release and installation checks — passed

`npm run check` passed **498 tests**: 319 Node unit tests, 24 integration tests,
116 operations tests, and 39 build/installer tests. The Swift controller checks,
native app build, signature verification, and `git diff --check` passed.
New regressions cover fragmented histories larger than 32 MiB, concurrent
snapshot requests, bounded timeout recovery, stale patches, repeated failed
attempts, maintenance guards, and both eligible desktop task sources.

Managed installers installed bridge **0.4.2** and control app **1.2.2 build 10**.
Before the live test, fingerprints of all four checked private files still
matched the pre-maintenance values. Pairing, preferences, and durable state
were preserved; the authorized live test subsequently updated delivery records
normally. The previous bridge and controller were retained by their installers.
Final diagnostics reported `ready`, verified both active 0.4.2 and previous
0.4.1 runtimes, matched the tested source, and found no pending delivery.

The installed Overview was reopened. **Check services** displayed Working for
the background service, HTTP bridge, phone network, installed runtime, catalog,
desktop protocol, history, and messages. Untested interactions remain Not checked.
Codex Mac App **26.917.62051 build 10789** remains informational and does not
block these functions. No repository push, public deployment, or release tag
was performed.

## Physical phone/glasses checks — pending

No physical phone/glasses validation is recorded for 0.4.2. A successful local
message exchange does not itself verify voice input or rendering on the phone
and glasses.
