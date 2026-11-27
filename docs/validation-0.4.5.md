# Saved conversation history on bridge 0.4.5

Checked on November 26, 2026 with control app 1.2.5 build 13, Codex Mac App
26.1120.50957 build 30866, Even Terminal 0.10.4 and Node 26.9.0.

## Desktop restart

The maintenance chat was the only active chat on the local host. macOS closed
and reopened the recognized Codex Mac App. Its new process still had no
listener on the bridge's desktop socket. The installed 0.4.4 bridge could
list the maintenance chat but could not open it.

## Offline

The locked dependency restore and `npm run check` passed 528 tests, including
336 Node unit tests, 26 integration tests, 127 operations tests and 39 build
tests. Swift control tests, the native build and signature verification also
passed.

## Installed service

The managed installer installed bridge 0.4.5 and retained 0.4.4 for rollback.
The native app installer saved the previous control app. From the Mac's
Tailscale address, the authenticated catalog returned 100 chats. The history
endpoint returned ten public messages from the designated maintenance chat.
The event stream delivered the saved-history notice and idle state. Polling
reported a read-only view, and the actions endpoint returned an empty list.

The user authorized one test message to that chat. The installed prompt
endpoint rejected it with HTTP 503 and an explicit read-only message before
delivery. No delivery was pending. The four checked pairing, preferences and
state files matched their pre-installation fingerprints.

## Physical G2 check

The user opened the designated maintenance chat in Even Terminal on the G2
and confirmed that its messages were visible on the glasses. The authorized
send attempt above went through the installed HTTP interface and stopped
before delivery. Physical dictation and successful message delivery remain
unverified.
