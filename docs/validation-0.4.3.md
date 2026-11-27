# Validation: bridge 0.4.3 / control app 1.2.3 build 11

Prepared on 23 September 2026 for **Even Terminal for Codex Mac App**.

## Scope and reproduced failure

This repair addresses catalog failures encountered while using **Steer**. The
previous implementation launched Python to read the local task index, including
when an already selected task needed its controls refreshed.

A controlled reproduction of that Python catalog command under Darwin
`Background` scheduling exceeded the five-second timeout and terminated with
`SIGTERM` after approximately **5,155 milliseconds**. Its captured stdout and
stderr were empty. The foreground comparison completed successfully in **six of
six runs**, taking **119–635 milliseconds**. This confirms a scheduling-sensitive
failure in the previous catalog path; it is not a validation of the new release.

## Changes prepared

- Read the task index through the pinned Node runtime's SQLite API, opened with
  `readOnly: true` and `PRAGMA query_only=ON`. Task listing no longer launches
  Python. Preserve the eligible desktop-originator, top-level-task, and source
  filters from 0.4.2.
- Check catalog membership when admitting a new task subscription. Existing
  subscriptions use freshly read native state for their controls. **Steer** and
  other mutations retain their final turn/action checks, request correlation,
  durable delivery records, and protection against automatic resubmission.
- Use `ProcessType: Interactive` for the managed LaunchAgent. Accept the exact
  owned legacy `Background` registration during maintenance, with the remaining
  ownership checks unchanged.
- Replace raw catalog/database failures with a fixed public error message that
  does not include local paths or private identifiers.

Release metadata records bridge **0.4.3** and control app **1.2.3 build 11**.
All earlier supported bridge releases, including **0.4.2**, remain accepted for
verified rollback and their existing text preferences.

## Final offline release checks — passed

`npm run check` passed **510 tests**: 324 Node unit tests, 24 integration tests,
123 operations tests, and 39 build/installer tests. Focused Swift checks, the
native app build, signature verification, and `git diff --check` also passed.

Regressions cover catalog outage during a correlated Steer draft, unknown-task
admission, refusal after failed native refresh, private-error sanitization,
locked or missing indexes, read-only files, and exact legacy LaunchAgent
ownership during scheduling migration. No failed or uncertain mutation is retried.

Six direct reads with the new Node reader under the same Darwin background
policy all succeeded in **6–13 milliseconds**. These are local diagnostic
measurements, not a universal response-time guarantee. The implementation uses
the pinned runtime's [SQLite read-only connection](https://nodejs.org/api/sqlite.html#new-databasesyncpath-options)
with a bounded lock wait and no additional package dependency.

## Managed installation checks — passed

The guarded installer waited for the phone connection to close, then installed
bridge **0.4.3** without forcing an active-session restart. Control app
**1.2.3 build 11** was installed with its previous bundle retained. The registered
LaunchAgent reports `spawn type = interactive (4)`. Before the live test, hashes
of all four checked pairing/preferences/state files matched their pre-maintenance
values. Final diagnostics verified the active and previous runtimes and the
tested source, reported `ready`, and found no pending delivery.

## Authorized live Steer check — passed

The user explicitly authorized a short waiting response followed by
`Réponds : STEER OK` in the existing dedicated test task. The installed HTTP/SSE
bridge exercised **Add prompt → draft → Steer** while the native turn was busy.
After twelve seconds, catalog/history/actions refreshes preserved the same
draft and presentation token. One explicit Steer selection returned HTTP 200.

The native state contains exactly one accepted steering item with a server
receipt, in the same turn that was already running. The model returned
`STEER OK`; SSE delivered its successful result followed by idle, without errors.
There was no second turn and no pending delivery afterward. No mutation was
retried. The installed Overview and diagnostics show **Steer: Working**, along
with the catalog, native protocol, history, and message checks.

The first manual check expected steering to appear as a separate user row in
the simplified history. This assertion failed because that view omits steering
items with a server message identifier. The follow-up was read-only and verified
the exact accepted native receipt instead; it did not send the instruction again.

## Physical phone/glasses checks — separate

The user reported that physical task viewing worked on 0.4.2 and supplied the
failed Steer capture. The 0.4.3 test exercised the installed phone HTTP/SSE contract
and the real Mac task engine; physical dictation, selection, and glasses rendering
remain to be retested by the user. Ordinary diagnostics still send no prompts.

No private task IDs, raw logs, configuration, or credentials are included in
this record. Preparing this release does not publish it or create a release tag.
