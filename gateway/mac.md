# Connect the Codex Mac App to SweetServer

Use the managed Mac bridge and its reviewed Node runtime. Keep the existing
Mac user signed in and Tailscale connected. This feature is independent of
the Even AI chatbot and the existing direct Mac pairing.

## In the Mac app

1. Pair Even Terminal on your phone with the private server endpoint. The
   **Show direct Mac code** button is for a direct Mac connection.
2. Open **Connect → SweetServer → Import private link…** on the Mac. Select
   the private mac-link.json supplied by your server administrator. Keep this
   file confidential. It contains a client key. Importing shares titles and
   allows the server to read existing Mac conversations and their live events.
3. Confirm **Connected** and **Read-only access**. The link starts at login
   and stays active after the management window closes. You can remove the
   downloaded file once import succeeds. The managed copy is private.
4. If desired, choose **Allow actions…** and confirm on the Mac. This permits
   instructions, interruptions and responses to questions and approvals in
   existing Mac conversations. The local bridge keeps its own permission,
   delivery and interaction checks. **Make read-only** revokes remote actions.
   Replacing a pairing in the app always starts in read-only mode.
5. Open the list in Even Terminal. **●** marks a server conversation and **■**
   marks a Mac conversation. **/■** means the Mac is unavailable. The server
   keeps cached titles so the conversation is recognizable. Reopen the list
   after waking the Mac. New conversations always start on the server.

**Stop link** turns off both the connection and its automatic start. **Start
link** enables both. The native bridge and its login preference are managed
separately. Stopping the link does not erase titles already on the server.

## Recovery

| State | What to check |
| --- | --- |
| Reconnecting | Check Tailscale and the private server. A dropped connection retries automatically with jitter, up to 30 seconds between attempts. |
| Waiting for local bridge | Check the desktop bridge service and its pairing. The connector polls the local bridge every five seconds and recovers automatically when it returns. |
| No verified owner | Check that the signed-in Codex Mac App has at least one existing, unarchived conversation owned by that account. Check the bridge service and the current user’s local task index. |
| Multiple owners | The local index includes eligible conversations from more than one account. Use a dedicated Mac user profile for this pairing. No Mac conversations are exported while the owners conflict. |
| Owner changed | The local owner differs from the first verified owner. Restore the original Mac user profile or issue a separate pairing for the other account. |
| Offline | No recent local report. Use **Restart** after a runtime upgrade to validate the installed bridge and refresh the frozen connector. Import a new pairing if the certificate expired. |
| Stopped | Use **Start link** to register the connector again. |
| Status unavailable | Check ownership of the managed files and LaunchAgent. The controller refuses to take over an unfamiliar registration. |

Both peers send a five-second heartbeat and close a silent connection after
14 seconds without a reply. A broken event stream is reopened from a fresh
local replay. Concurrent viewers share one local subscription per conversation.
A disconnected mutation is never automatically repeated. Check the original
conversation before resending an instruction with an uncertain outcome.

## Operations

The app runs the same Python controller as the commands below. These examples
use the repository root on macOS with the current managed bridge installed.
The selected file must be a regular file owned by the current user, without
hard links, symlinks or group or public write permissions. The importer tightens
the permissions on a validated browser download. Only a local control action
can enable writes. A pairing file cannot set that preference.

~~~sh
python3 operations/mac_link.py install "$HOME/Downloads/mac-link.json"
python3 operations/mac_link.py status
python3 operations/mac_link.py access --allow-writes
python3 operations/mac_link.py access
python3 operations/mac_link.py restart
python3 operations/mac_link.py stop
python3 operations/mac_link.py start
~~~

Installation, startup and access changes verify the release and refuse to
interrupt a busy or unconfirmed delivery. The connector is frozen under
~/Library/Application Support/EvenCodexBridge/ServerLink. The per-user
com.evencodex.terminal-link LaunchAgent uses RunAtLoad and KeepAlive. It
checks file and runtime digests on each start. The launcher receives no keys
or tokens as arguments. Status reports omit credentials and conversation data.

## Pairing and isolation

The private JSON record contains version 1, host (a Tailscale IPv4 address),
port (normally 3457), and PEM strings ca, cert and key. Use a dedicated CA
for each pairing. The gateway certificate uses DNS SAN terminal-gateway and
serverAuth. The client certificate uses CN terminal-mac and clientAuth. The
server pins the first authenticated client certificate for that CA. Rotate
the CA and both certificates together to replace a lost client. A different
CA creates a separate identity and title cache.

The connector reads only IDs and ownership metadata from the latest local
Codex task index in read-only mode. Only eligible desktop conversations with
both creator fields can cross the link. Older, shared or ambiguous rows stay
out of the remote catalog. A private digest binds the first consistent owner
to this pairing. The connector checks this on every catalog poll and before
forwarding requests. It reads no Codex login secrets and cannot independently
verify the currently signed-in account from the legacy bridge. The desktop
bridge still validates operations. Stop the link before switching accounts.
Use a separate pairing for a different owner.

The Mac opens an outbound TLS 1.3 connection. The gateway can request only
fixed operations on existing IDs in the authenticated Codex Mac App catalog.
The connector accesses the bridge on IPv4 loopback, never follows redirects
and keeps its bearer token on the Mac. No working directory, bearer or local
configuration is sent with the catalog. The link introduces no inbound Mac
listener and does not change existing direct bridge network settings.

Offline tests use a temporary CA, synthetic conversations, loopback HTTP
and simulated launchd. Run the Node tests with the repository's pinned runtime.

~~~sh
node --test gateway/mac-link.test.mjs
python3 -m unittest discover -s operations -p 'test_mac_link.py'
~~~

A Mac build, a signed-in desktop session and physical glasses are required
to verify the native controls, sleep and wake, and visual rendering.
