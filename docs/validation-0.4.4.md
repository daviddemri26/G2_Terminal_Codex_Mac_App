# Connectivity checks for bridge 0.4.4 and control app 1.2.4

Checked on November 26, 2026 with macOS 26.5.1 on Apple Silicon, Codex Mac App
26.1120.50957 (build 30866), Node 26.9.0 and Even Terminal 0.10.4.

## Offline

The locked dependency restore and `npm run check` passed. The suite ran 324
Node unit tests, 24 integration tests, 127 operations tests and 39 build tests.
The Swift control tests, native build and signature verification also passed.
Regressions cover a cached Tailscale address, an orphaned desktop socket and
recovery when each becomes usable again.

## Installed service

Tailscale was stopped. Its CLI still returned an address, and macOS rejected
a local bind to that address with `EADDRNOTAVAIL`. Reconnecting the existing
profile restored the HTTP service. The authenticated info and task-list
requests returned HTTP 200 over loopback and the Mac's own Tailscale address.
Both list requests returned 100 entries.

The managed installer installed 0.4.4 and retained 0.4.3 for rollback. The
control app installer installed 1.2.4 build 12 and saved the previous bundle.
Both runtime integrity checks passed. Pairing, preferences and the two checked
state files matched their pre-installation fingerprints. No delivery was pending.

## Desktop and physical devices

Codex Mac App was running, but its historical local socket refused connections.
No process held a listener at that path. The installed supervisor and controller
reported `waiting_for_desktop` while HTTP and the catalog remained available.
The app-owned engine on this Mac uses standard streams. No compatible endpoint
for live history, sending, steering or approvals was identified on this build.

No live prompt was sent. Phone connectivity, dictation and rendering on the
G2 were not tested in this run.
