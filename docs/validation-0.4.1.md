# Validation: bridge 0.4.1 / control app 1.2.1 build 9

Prepared on 23 September 2026 for **Even Terminal for Codex Mac App**.

## Scope and confirmed cause

Repair task opening and refresh after an observed stall in the desktop
connection. The affected task produced a **33,378,081-byte snapshot**. The old
decoder used `Buffer.concat` for every fragment, repeatedly copying all bytes
already received. Its total copying work grew quadratically with the number of
fragments, and processing the large snapshot stalled the shared connection for
more than ten seconds. Other tasks using that connection were delayed too.

The decoder now allocates each frame once and copies incoming fragments into
that allocation. Initial and concurrent snapshot requests share their work
instead of requesting the same large state repeatedly. A snapshot timeout clears
stale task authority, requiring a fresh desktop observation before reuse.

Provider failures now emit a visible error and idle status on repeated failed
attempts, and failed operations do not leave the client falsely busy. These
repairs preserve the adaptive desktop compatibility policy from 0.4.0, the
existing Codex Mac App engine, and delivery correlation. They do not introduce
automatic message retries.

## Read-only source checks — observed

The repaired source was exercised against the existing task through follow and
refresh reads. Two checks of the large task completed in approximately **1.2
seconds** and **718 milliseconds**. Smaller task reads completed in **21–50
milliseconds**. These are individual diagnostic observations, not a general
performance guarantee; task size and desktop activity affect response time.

No prompt, steering message, question answer, approval, interruption, or task
creation was sent during these read-only source checks. Task identifiers,
content, raw snapshots, and diagnostic logs are deliberately omitted from this
record.

## Offline release validation — passed

The final suite passed **492 tests**: 316 Node unit tests, 24 integration tests,
113 operations tests, and 39 build/installer tests. Focused Swift checks, the
native app build, and signature verification passed for bridge **0.4.1** /
control app **1.2.1 build 9**.

## Managed installation and installed-service checks — passed

The managed installers installed bridge **0.4.1** and control app **1.2.1 build
9**. Active and previous runtime integrity passed. Before/after fingerprints of
four private configuration, preference, and durable state files confirmed that
their contents were preserved.

All three previously affected task histories were read successfully through the
installed provider, taking approximately **5,860**, **746**, and **144
milliseconds**. Those calls include provider processing and cover more work than
the source follow/refresh measurements above.

## Authorized live test — stopped before the bridge prompt

The user authorized a dedicated task and test prompt. The task was created
through the Codex Mac App tool and returned the expected initial `TEST OK`
response. The bridge's history preflight then rejected the task before sending
the bridge test prompt: its catalog accepted `user` tasks but excluded the new
task's `agent_created_thread` source despite its desktop origin and top-level
identity. Bridge **0.4.2** addresses that catalog selection issue. The initial
Mac App response does not verify bridge message delivery.

## Physical phone/glasses checks — pending

No physical phone/glasses test has been performed for this repair. A successful
local follow or refresh does not verify microphone input, message delivery, or
rendering on the glasses. Those checks must be recorded separately.
