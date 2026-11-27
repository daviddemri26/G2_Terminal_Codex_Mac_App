# Dictation stability on bridge 0.4.9

Validated on November 26, 2026 with Codex Mac App 26.1120.50957 (build
30866), Even Terminal 0.10.4 and Node 26.9.0.

## Offline

The locked build passed 582 tests, including 384 Node unit tests, 31
integration tests, 128 operations tests and 39 build tests. The Swift tests,
the 1.2.9 native panel build (build 17) and its macOS signature check passed.

The tests cover opening and reconnecting a dictation-enabled stream while a
composer may be open. These transitions produce no artificial question or
end-of-input events. A real prompt request delivers its completion or
failure to the originating open view. Requests with an empty transcript are
counted separately from requests carrying text.

## Installed system

The managed update verified the active runtime and its 0.4.8 rollback. Source
and runtime fingerprints matched. The controller reported queued dictation
mode and retained the independent desktop protocol and network checks.
The previously refused shared user fork passed the native queue preflight
and returned ten public history messages through the signed Mac App API.

## Voice and delivery

The user had previously dictated one real message from the G2. Its client,
turn and item identities matched the native message received by this Mac App
chat. When investigating an intermittent blank dictation dialog, the user
also confirmed that Translate displayed French speech from the glasses
microphone. That comparison tests voice capture independently of Codex.

With 0.4.9 installed, the user saw text appear on both physical Terminal
dictations, including the second test after reopening the chat. The Mac
observed an incoming request containing text. Codex Mac App accepted it
and recorded a user message with the matching external message identity in
the selected chat. The dictated text matched the bridge's delivery fingerprint.

The installed bridge reported two prompt requests during the physical test.
The verified delivery reached its terminal received state and the pending
journal was empty. Three authenticated stream reconnections on the Mac
passed their observation windows without an input-control reset. The signed
read-only queue preflight passed on all 173 catalog entries, including all
40 shared local chats. Only the designated maintenance chat was used for
the physical message test.
