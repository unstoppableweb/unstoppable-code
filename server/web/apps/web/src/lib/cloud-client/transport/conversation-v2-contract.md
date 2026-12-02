# Conversation protocol adapters

Protocol 1 chats are read-only (CAN-7747), and their browser adapter,
`cloud-chat-transport.ts`, was removed (CAN-6924). Their history isn't read on
the web either (CAN-6924): the bootstrap gives a discovered v1 chat an empty
transcript and `chat.history` answers it with an empty page. The conversation
v2 transport backs chats created as protocol 2: the server provisions a chat
on v2 when Core reports conversation readiness, and otherwise refuses the
create (CAN-7747); older chats may still be v1.
`components/chat/cloud-conversation-bindings.tsx` mounts one binding per chat;
discovery reads the chat's protocol and the binding runs the v2 store only for
protocol 2. The client never selects or upgrades a chat's protocol itself.
The binding's client-facing contract is shared: see
`@canopy/app-core/conversation` and `@canopy/app-state/conversation`.

## Entry points

- Protocol 1 chats bind to the read-only `legacyAdapter` in
  `components/chat/cloud-conversation-bindings.tsx`.
- `createConversationV2Transport(options?)` creates the v2 adapter.
- `selectConversationAdapter(binding, adapters)` selects an already-discovered
  adapter. It never probes or falls back.
- `parseConversationSnapshot`, `parseConversationHistoryPage`,
  `parseConversationAcceptedTurn`, `parseConversationCommandReceipt`,
  `parseConversationChangedEvent`, and `parseConversationRecoveryRequired`
  validate v2 wire values without converting decimal strings or opaque tokens.

The v2 transport exposes `discover`, `snapshot`, `send`, `command`, `attach`,
`bind`, and `invalidate`. The exported `ConversationV2Transport`,
`ConversationBinding`, `ConversationResult`, `ConversationStreamFrame`, and
wire types are the W2 integration boundary.

## Discovery and binding

`discover(chatId)` performs an authenticated owned-chat metadata read and
returns `{ chatId, sessionId, protocolVersion, adapter, bindingGeneration }`. A
successful session response without `protocolVersion` is the explicit legacy
backend convention and selects protocol 1. Readiness, 404, authentication,
transient, and malformed responses do not classify a session.

Every response and stream frame carries the binding. `bind` and `invalidate`
cancel active requests and stream attachments. A generation change rejects
late responses even when a promoted session keeps the same session ID.

## Canonical wire values

Snapshots carry canonical messages, turns, session lifecycle, `stateVersion`,
`historyCursor`, `eventAfter`, and `streamResume`. History pages retain their
snapshot watermark. Changed events retain `previousStateVersion`,
`stateVersion`, atomic changes, completion, and command receipts. Decimal
versions, queue orders, costs, and byte sizes remain strings. History and stream
tokens are opaque.

Accepted sends preserve `clientRequestId`, turn, message,
`acceptedStateVersion`, and `replayed`. Queue edit, cancel, and promote use a
stable `commandId` plus `expectedStateVersion`. The known typed conflict bodies
are `AGENT_CONVERSATION_PROTOCOL_MISMATCH`,
`CONVERSATION_VERSION_CONFLICT`, `TURN_NOT_QUEUED`, and
`AGENT_SESSION_QUEUE_CAPACITY_EXCEEDED`. A promote that interrupts no turn
(Run now on a turn Core holds for background work, whose parked bridge moves
the state version as it refreshes output) is sent once more on the recovered
state after a version conflict, unless a turn started meanwhile; edits,
cancels and interrupting promotes are never repeated.

Held-turn preview (CAN-5280, agentic-core REG-3081): when a session advertises
`backgroundWorkHoldPreview`, every turn ref of a queued user turn Core would
hold now carries `backgroundWorkHold: { changes }`, the kinds of setting that
differ (`model`, `thinking_level`, `agent`, `plugins`) in display order; `[]`
is a difference Core cannot name, and `null` (sent once when a preview ends)
and absence both mean no hold. The wire keeps only the names this build knows
(`orderedSettingsHeldChanges`) and reads a malformed hold as none. The queue
projection maps the changes to the row's `restartHeldChanges`, which the shared
row renders as its held-settings warning beside Steer and Interrupt; without
the capability no row gets one. On such a session, Run now (a promote with no
`interruptTurnId`) on a turn Core holds or would hold sends
`runOnKeptSettings: true`, which the promote route forwards only for promote.
An interrupting promote never sends it, so the message then waits for the work.

Malformed successful sends and network failures are retryable uncertain
`ConversationTransportError` values that retain the original
`clientRequestId`. Callers must retry the same payload and ID and set
`retryUncertain: true`. The owned-chat service treats that flag only as a
request to search the authenticated Core snapshot and opaque history chain. It
skips new-spend and mutable model-policy gates only after finding the same
`clientRequestId`, then requires Core to return an idempotent replay. The flag
is never forwarded into Core's semantic payload and cannot authorize a new
ungated turn. A typed conflict is exposed as `coreError`. No transport error
authorizes protocol fallback or a fresh prompt send.

`attach` uses the snapshot `streamResume` for initial attachment. Reattach with
the last processed `streamToken`. The transport preserves the raw payload and
parses canonical changed events without projecting tool or artifact identity.

Changed events may carry a `task.upsert` change, and snapshots and history pages
may carry `tasks` (plus `taskStreamResume` on snapshots). Tasks are parsed
tolerantly: an unreadable task becomes `null` in a change and is dropped from a
list. Tasks and task-scoped frames fold into agent parts (`agent-task-fold.ts`), and durable tool activity may carry `taskId` and an attached `agentTask`. The client announces `agent_tasks` in the `x-agent-conversation-capabilities` header.

Wake turns (CAN-5279, agentic-core REG-3078): for `agent_tasks` callers a turn
may carry `origin: 'task_notification'` and `wake: { taskIds, cause }`, both
read leniently. Such a turn keeps a non-empty `clientRequestId`
(`wake:<turnId>`) and its `userMessageId` names a `SYSTEM` anchor message
(`source: 'task_notification'`). The presentation hides that anchor and heads
the turn with a canonical timer whose `spawnedBy` names the first task and its
spawn call, which the shared grouping draws as `WakeTurnBoundary`; a turn
without the fields shows its anchor as before. Snapshots carry top-level
`wakeParked: { reason, since } | null` and changed events carry it only when
Core parks or resumes wake turns; an absent field leaves the state unchanged.
Core sends these fields only to `agent_tasks` callers and starts wake turns
only when it advertises `agentTaskWake`, so against any other Core nothing
changes.

## Fixtures and server facade

Deterministic fixtures are exported from `fixtures/conversation-v2.ts`. Their
contract source is agentic-core C6 SHA
`27655533b2f166895831d6099bb74368157b01a9`, stacked on C5 SHA
`71d27344c0c1eaf4d11fed0397a92c36e6e0368b`. These references define the local
contract and do not assert production availability.

Owned browser routes live under
`/api/cloud/chats/:chatId/conversation`. They resolve account and stored Core
session binding server-side. The send route accepts cloud attachment references
and converts them to scoped Core context. It does not accept ownership,
protocol, raw Core context, or capability bundle routing hints from the client.

### Queued editing authority (CAN-4685)

CAN-5238 adds a browser-only `setDeliveryEditLock(clientRequestId, locked)`
command and transient `editHeld?: true` outbox state. The v2 host adapter forwards
the command to its store; the legacy adapter keeps its unsupported-command
boundary. An eligible queued or continuation-failed entry pauses only in this
tab. The flag is stripped from persistence and incoming records; reconciliation
reapplies only still-active pauses to eligible entries. A held FIFO head blocks
posting and continuation. Pause-only changes do not advance durable conflict
ordering. Save edits content before unlocking, preserving attachments and request
IDs; Cancel resumes the original, while Delete removes it before unlocking.

An open posting editor observes acceptance and acquires the existing hold once.
Save waits for acceptance/protection and uses the accepted turn command. Local
eligibility is revalidated against the store's policy. Uncertain/rebound/retry
restrictions remain in force. Cancellation, binding replacement, terminal
delivery outcomes, and hold loss settle pending operations without submitting
a replacement message. Accepted-row opening still waits for acquisition.

The send API has no reservation field, so acceptance and hold acquisition cannot
be atomic. `TURN_NOT_QUEUED` retains the draft and existing unavailable outcome.
Unsupported holds preserve advisory posting/accepted Edit/CAS behavior; eligible
local entries can still pause without server support. No Core route, protocol
DTO, or server persistence changes are introduced by this local editing flow.

Live snapshots and ordered `conversation.changed` envelopes project optional
`capabilities.queuedEditHold`; absence or false disables support. Unrelated stream
frames and history pages do not change it. Cached data cannot restore live
authority. Binding replacement, revocation, and detachment clear support.

The browser calls authenticated, bound-session `hold/acquire`, `hold/renew`, and
`hold/release` operations and validates receipt identities and lease intervals.
Protected edits carry `holdId` with their original conditional command. Uncertain
saves replay that exact command before another acquisition can begin. Acquisition
keys, hold IDs, and deadlines stay in memory. See
[cloud queued edit holds](../../../../../../docs/cloud-queued-edit-holds.md)
for lifecycle, expiry, capability fences, and rollout requirements.
