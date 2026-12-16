# Even Terminal gateway

Even Terminal on the phone connects to one private server endpoint. It sees
one provider, `codex`, with a merged list of conversations from the server and
the [paired Codex Mac App](mac.md). Even AI's custom chatbot is a separate service.
The gateway never starts a second desktop engine or connects to a shell.

## Reading the G2 list

| Example | Owner | Availability |
| --- | --- | --- |
| ● Release checklist | Server | Online |
| ■ Travel notes | Codex Mac App | Online |
| ■! Travel notes | Codex Mac App | Offline |
| ●! Release checklist | Server | Offline |

An exclamation mark immediately after the symbol means the host is unavailable
or its catalog could not be validated. Some clients add a slash before a title
even when both hosts are online. Only the gateway sets the offline flag.
A source that withholds its working directory uses the virtual folder G2.
Reopen the list after reconnecting. An online conversation can still be
read-only. The phone controls how titles are truncated and how glyphs render.
Physical validation is needed for each client and glasses firmware combination.

The gateway merges complete adapter snapshots by actual activity time, newest
first, before applying the requested limit. It never moves offline entries to
the bottom or merges two conversations just because their titles match.
A repeated native ID within one source uses its most recent row. The same ID
on the other source is a different conversation.

New conversations start on the server in the configured workspace. A request
for an existing conversation goes only to its owner, including questions,
permissions and interrupts. The Mac relay connects outbound using a dedicated
mutually authenticated TLS pairing. The Mac remains responsible for desktop
permissions, pending actions, steering and its native queue. A missing Mac
does not prevent creating or using server conversations.

## HTTP contract

The reference is [Even Terminal 0.20.1](https://www.npmjs.com/package/@evenrealities/even-terminal/v/0.20.1).
The [pinned archive metadata](compatibility.json) is used for verification only.
The gateway implements the client contract with Node built-ins.

All routes require the gateway bearer credential. Prefer the Authorization
header. The token query parameter is accepted for compatible EventSource
clients. Invalid authorization headers cannot fall back to a query token.
Keep the endpoint private. Do not log request URLs, authorization headers,
request bodies, or event streams. JSON POST bodies are limited to 1 MiB.
An omitted provider selects Codex.

| Request | Behavior |
| --- | --- |
| GET /api/providers | One Codex provider, independent of a Mac connection |
| GET /api/info | Provider, model and version, with no account details |
| GET /api/sessions | Merged titles, opaque IDs, timestamps, status, read-only and offline flags. Limit defaults to 10 and is capped at 1,000. An optional cwd filters exact online paths |
| GET /api/sessions/:id/history | Last user and assistant messages in chronological order, up to 10. Unavailable histories return an empty array and an error |
| GET /api/status | Current status for sessionId. Offline conversations report idle, read-only and offline |
| GET /api/messages | Status and retained events for sessionId after a numeric cursor |
| GET /api/events | Server-sent events for sessionId. Supports needReplay=true and Last-Event-ID |
| POST /api/prompt | Text and optional sessionId. HTTP 202 returns the routed ID and available draft or queue flags |
| POST /api/question-response | Answer for the selected conversation. Preserves requestId and actionToken when supplied |
| POST /api/permission-response | Decision with the same correlation rules |
| POST /api/interrupt | Requests interruption on the original owner |

Terminal attachment is deliberately unavailable. A successful prompt response
means acceptance by the owner. A draft or queue receipt does not establish that
Codex completed a turn. Unknown IDs, unavailable owners and read-only rows fail
closed. No writes are deferred until the Mac comes back.

## Working on a busy server conversation

Opening the interrupt control displays a menu. Choose **Keep working** to
leave the active response alone, **Stop response** to request cancellation,
or **Add prompt** to dictate a follow-up. Review the exact draft before
choosing **Steer**, **Queue** or **Cancel**. If the response finishes first,
the server asks for a new **Send prompt** decision. Old question numbers
cannot authorize a later draft.

An explicitly queued instruction waits for an idle thread on the same account.
Use **View queue** to inspect individual entries. The queue supports up to
10 drafts per conversation and 16,000 characters per draft. Pausing or
removing a waiting entry does not send it. Unconfirmed entries cannot be
resubmitted from this menu.

## Recovery and privacy

Use a private state directory owned by the service user with mode 0700.
The gateway stores `gateway.sqlite` there with mode 0600. It maps a random
public ID to the owner, hashed adapter identity and native thread ID. This
persists across restarts and separates identical native IDs on different
adapters or adapter identities. The Mac pairing certificate identifies the
paired installation. The Mac connector checks the provenance of local
threads. The bridge remains responsible for native access checks.
The offline catalog retains titles and activity times. Titles can contain
sensitive content. The routing database
also holds keyed delivery fingerprints and receipts. It does not cache the
transcript, working directory, prompt body, bearer credential or SSE payloads.

The server adapter uses a separate `local.sqlite` for the last account,
question numbering and instructions explicitly placed in the queue. It stores
queued text until delivery or removal. A restart marks an interrupted
submission as unconfirmed and preserves it for review. Protect the directory
and backups accordingly.

A prompt reservation commits before dispatch. The gateway serializes mutations
per conversation and never resends one automatically. If delivery cannot be
confirmed, even after a restart, repeating the same prompt is blocked. Check the
conversation on its owner before deciding whether to send a different instruction.
Do not delete receipts to force a retry. Explicit rejection permits correction.
A supplied Idempotency-Key retains an acknowledged response for 24 hours.
Without a client key, the gateway coalesces identical successful submissions
for five seconds. It cannot identify a later identical submission as a retry.

The gateway preloads both catalogs independently. It waits at most 400 ms per
refresh for a Mac listing, even during a cold start. A first server listing
has a 2.5 second allowance. Owner or account changes invalidate stale snapshots.
During a disconnect, an open stream clears interactive controls and shows an
offline notification. A new Mac watch requests a fresh replay from the source.
A gateway restart drops the in-memory stream buffer. Reopen history to recover
older content.

SSE sends a heartbeat every 15 seconds. In-memory replay retains up to 500
events and 1 MiB per conversation, favoring open questions and the current
prompt. Retired controls and transient composer events are excluded. At most
16 clients and 32 conversation buffers are retained. Slow clients may need to
reconnect. A live control still requires native validation on submission.

## Offline verification

From the repository root, use Node 26.15.0 and run
`npm --prefix gateway test`. Tests use local synthetic fixtures, temporary state
and loopback listeners. They do not address a real user conversation.
`npm --prefix gateway run verify:reference` separately downloads the pinned
upstream archive into memory and checks its hashes and routes without installing
or executing it. Successful fixtures do not verify a physical phone, glasses,
Mac or production service.
