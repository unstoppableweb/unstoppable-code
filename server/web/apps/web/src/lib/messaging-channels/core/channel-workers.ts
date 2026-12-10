// ---------------------------------------------------------------------------
// The channel core's workers for a channel on the channel-neutral tables
// (CAN-9003): one adapter plus the store ports give its webhook endpoint,
// its dispatch worker and its reply worker. Telegram, the personal webhook
// and Discord compose this; Slack keeps its own stores over the same tables
// and binds the same engines through `adapters/slack/*-binding.ts`.
//
// The stores, the Orchestrator session, the publishers and the resolver
// arrive injected, so the core holds the policy and nothing here imports a
// database, a queue or an app SDK.
// ---------------------------------------------------------------------------

import 'server-only';
import { errorLogFields } from './log-fields';
import type { PublishResult } from '@canopy/pubsub';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import type {
  ChannelAdapter,
  ChannelMessageKind,
  InboundMessage,
} from './contract';
import {
  handleChannelDispatchJob,
  isChannelStopCommand,
  type ChannelDispatchBinding,
  type ChannelDispatchContext,
  type ChannelWorkerLogger,
} from './dispatch';
import {
  channelCommandId,
  channelPostKey,
  channelTabChatId,
  channelUserMessageId,
  type ChannelEventKey,
} from './ids';
import {
  CHANNEL_DISPATCH_JOB_SCHEMA_VERSION,
  decryptChannelEventText,
  receiveChannelWebhook,
  receiveTrustedChannelEvent,
  type ChannelDispatchJobBody,
  type ChannelEventRecord,
  type ChannelIngressDeps,
  type ChannelRecordOutcome,
  type ChannelReplyJobBody,
  type ChannelWebhookResponse,
} from './ingress';
import type { ChannelLinkTarget } from './link-evaluation';
import type {
  ChannelSessionOpenResult,
  ChannelSessionTarget,
} from './orchestrator-session';
import type {
  ChannelDispatchEventStore,
  ChannelDispatchRow,
  ChannelDispatchStore,
  ChannelEventIngressStore,
  ChannelFollowUpStore,
  ChannelReplyRow,
  ChannelReplyStore,
  ChannelSetupNotice,
  ChannelSetupNoticeStore,
} from './ports';
import {
  handleChannelReplyJob,
  surfaceOfReply,
  type ChannelReplyBinding,
  type ChannelReplyContext,
} from './reply';
import { findTaskHandoff } from './turn-reading';

/** What a channel-table row carries for its bindings. */
export interface ChannelTableRow extends ChannelEventKey {
  /** Arrival order on the table, for follow-ups. */
  readonly id: bigint;
  readonly eventTime: Date;
  readonly conversationId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly senderId: string;
}

/** The stores a channel on the channel-neutral tables runs on. */
export interface ChannelTableStores<R extends ChannelTableRow> {
  readonly events: ChannelEventIngressStore<
    ChannelEventKey,
    ChannelEventRecord
  >;
  readonly dispatchEvents: ChannelDispatchEventStore<ChannelEventKey, R>;
  readonly dispatches: ChannelDispatchStore<ChannelEventKey>;
  readonly notices: ChannelSetupNoticeStore<R>;
  readonly followUps: ChannelFollowUpStore<R>;
  readonly replies: ChannelReplyStore<ChannelEventKey, R>;
}

export interface ChannelWorkerDeps<C, R extends ChannelTableRow> {
  readonly stores: ChannelTableStores<R>;
  /** Resolves a sender to their linked computer (`resolveLinkTarget`). */
  resolve(row: R): Promise<ChannelLinkTarget>;
  /** The realm's credential; null when the channel is off for it. */
  credential(realm: string): Promise<C | null>;
  /** Whether the channel takes messages for this realm right now. */
  isIngressEnabled(realm: string): Promise<boolean>;
  openSession(input: ChannelSessionTarget): Promise<ChannelSessionOpenResult>;
  publishDispatch(job: ChannelDispatchJobBody): Promise<PublishResult>;
  publishReply(job: ChannelReplyJobBody): Promise<PublishResult>;
  markConnectionUsed(connectionId: number): Promise<void>;
  readonly dispatchActionToolNames: ReadonlySet<string>;
  readonly logger: ChannelWorkerLogger;
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  newToken(): string;
}

export interface ChannelWorkers {
  receiveWebhook(
    headers: Headers,
    rawBody: string,
  ): Promise<ChannelWebhookResponse>;
  /**
   * Records a message a trusted in-process worker received and verified
   * (a gateway connection), for a channel with no webhook to verify.
   */
  receiveTrustedEvent(
    message: InboundMessage,
  ): Promise<ChannelRecordOutcome | 'disabled' | 'wrong_channel' | 'error'>;
  handleDispatch(
    job: ChannelDispatchJobBody | null,
    context: ChannelDispatchContext,
  ): Promise<'ack' | 'nack'>;
  handleReply(
    job: ChannelReplyJobBody | null,
    context: ChannelReplyContext,
  ): Promise<'ack' | 'nack'>;
}

/**
 * The kind a stored `event_type` dispatches as; the tables store kinds. An
 * ambient message (CAN-9801) is unsupported here: these stores can't hold
 * one to its claim, stop and limits, so it is acked unsent.
 */
function storedKindOf(eventType: string): ChannelMessageKind | null {
  switch (eventType) {
    case 'mention':
    case 'follow_up':
    case 'direct_message':
      return eventType;
    default:
      return null;
  }
}

/** The notice a refusal earns: the channel-neutral resolver's reasons. */
export function channelNoticeForRefusal(
  target: Extract<ChannelLinkTarget, { ok: false }>,
): ChannelSetupNotice | null {
  switch (target.reason) {
    case 'not_linked':
      return { kind: 'connect' };
    case 'connection_revoked':
    case 'connection_expired':
    case 'connection_invalid':
    case 'desktop_unpaired':
      return { kind: 'reconnect' };
    case 'connection_paused':
      return {
        kind: 'paused',
        connectionExternalId: target.connectionExternalId,
      };
    case 'not_enabled':
    case 'client_disabled':
      return { kind: 'not_available' };
    // An inactive account isn't told why.
    case 'account_inactive':
      return null;
  }
}

function keyLog(key: ChannelEventKey): Record<string, unknown> {
  return { channel: key.channel, realm: key.realm, eventKey: key.eventKey };
}

function dispatchBinding<C, R extends ChannelTableRow>(
  adapter: ChannelAdapter<C>,
  deps: ChannelWorkerDeps<C, R>,
): ChannelDispatchBinding<ChannelEventKey, R, C, ChannelLinkTarget> {
  const { copy } = adapter;
  return {
    channel: adapter.id,
    logPrefix: `${adapter.id}_dispatch`,
    errorField: 'platformError',
    logIds: keyLog,
    kindOf: storedKindOf,
    events: deps.stores.dispatchEvents,
    dispatches: deps.stores.dispatches,
    notices: deps.stores.notices,
    followUps: deps.stores.followUps,
    resolve: (row: ChannelDispatchRow<R>) => deps.resolve(row.native),
    noticeForRefusal: channelNoticeForRefusal,
    markConnectionUsed: (connectionId) => deps.markConnectionUsed(connectionId),
    openSession: (input) => deps.openSession(input),
    credential: (key) => deps.credential(key.realm),
    isCredentialRefreshError: () => false,
    egress: adapter.dispatch,
    prepareText: (raw, credential) => adapter.prepareText(raw, credential),
    isStopCommand: isChannelStopCommand,
    tab: (row) => {
      const address = {
        channel: row.native.channel,
        realm: row.native.realm,
        conversationId: row.native.conversationId,
        threadId: row.native.threadId,
        senderId: row.native.senderId,
      };
      return {
        chatId: channelTabChatId(address),
        userMessageId: channelUserMessageId(address, row.native.messageId),
      };
    },
    commandId: channelCommandId,
    greetingKey: (key) => channelPostKey(key, 'greeting'),
    publishReply: (key) =>
      deps.publishReply({
        schemaVersion: CHANNEL_DISPATCH_JOB_SCHEMA_VERSION,
        ...key,
      }),
    decryptText: decryptChannelEventText,
    copy: {
      stale: (surface) => copy.stale(surface),
      offline: (name, surface) => copy.offline(name, surface),
      threadRefused: (surface) => copy.threadRefused(surface),
      desktopRefused: (surface) => copy.desktopRefused(surface),
      gaveUp: (surface) => copy.gaveUp(surface),
      greeting: (row, surface) =>
        copy.greeting(row.native.eventKey, row.target, surface),
      setupNotice: (notice, surface) => copy.setupNotice(notice, surface),
      compose: (prepared, input) => copy.compose(prepared, input),
      sessionTitle: (prepared) => copy.sessionTitle(prepared),
    },
    logger: deps.logger,
    now: () => deps.now(),
    sleep: (ms, signal) => deps.sleep(ms, signal),
    newToken: () => deps.newToken(),
  };
}

function replyBinding<C, R extends ChannelTableRow>(
  adapter: ChannelAdapter<C>,
  deps: ChannelWorkerDeps<C, R>,
): ChannelReplyBinding<ChannelEventKey, R, C, ChannelLinkTarget> {
  const { copy } = adapter;
  return {
    channel: adapter.id,
    logPrefix: `${adapter.id}_reply`,
    errorField: 'platformError',
    clearErrorField: 'platformError',
    logIds: keyLog,
    store: deps.stores.replies,
    // The channel tables don't track work yet: an acknowledgment that armed
    // a watcher waits for one result instead.
    trackingEnabled: false,
    resolve: (row: ChannelReplyRow<R>) => deps.resolve(row.native),
    // The gate reads off: retry, never read the computer.
    isGateRefusal: (reason) => reason === 'not_enabled',
    openSession: (input) => deps.openSession(input),
    credential: (row) => deps.credential(row.native.realm),
    egress: adapter.reply,
    postKey: (key, slot) => channelPostKey(key, slot),
    findHandoff: (reply: readonly RemoteControlChatMessage[]) => {
      const found = findTaskHandoff(reply, deps.dispatchActionToolNames);
      if (found === null) return null;
      return {
        title: found.title === null ? null : copy.handoffTitle(found.title),
      };
    },
    dispatchActionToolNames: deps.dispatchActionToolNames,
    copy: {
      replyBodyMax: copy.replyBodyMax,
      statusLineMax: copy.statusLineMax,
      render: (markdown, budget) => copy.render(markdown, budget),
      truncationNote: () => copy.truncationNote(),
      handoffNote: (title) => copy.handoffNote(title),
      prefix: (row) => copy.mentionPrefix(row.target, surfaceOfReply(row)),
      attentionPrefix: (row) =>
        copy.mentionPrefix(row.target, surfaceOfReply(row)),
      approval: (row) => copy.approval(row.target, surfaceOfReply(row)),
      status: (row, kind) => copy.status(row.target, surfaceOfReply(row), kind),
      statusLine: (raw) => copy.statusLine(raw),
      cardText: (base, line) => copy.cardText(base, line),
      cardBase: (text, edited) => copy.cardBase(text, edited),
      trackingLine: (kind) => copy.trackingLine(kind),
      trackingExpiredPost: () => copy.trackingExpiredPost(),
      trackingTurnStopped: (row) =>
        copy.trackingTurnStopped(row.target, surfaceOfReply(row)),
    },
    logger: deps.logger,
    now: () => deps.now(),
    sleep: (ms, signal) => deps.sleep(ms, signal),
    newToken: () => deps.newToken(),
  };
}

/** The webhook endpoint and the two workers for one adapter. */
export function createChannelWorkers<C, R extends ChannelTableRow>(
  adapter: ChannelAdapter<C>,
  deps: ChannelWorkerDeps<C, R>,
): ChannelWorkers {
  const dispatch = dispatchBinding(adapter, deps);
  const reply = replyBinding(adapter, deps);
  const ingressDeps: ChannelIngressDeps = {
    store: deps.stores.events,
    publishDispatch: (job) => deps.publishDispatch(job),
    isEnabled: (message) => deps.isIngressEnabled(message.address.realm),
    now: () => deps.now(),
    onStampFailed: (key) =>
      deps.logger.warn(`${adapter.id}_ingress.stamp_failed`, keyLog(key)),
    // The error's name and code, as Slack logs them, never its message: a
    // message could carry what the person wrote.
    onIngressFailed: (key, error) => {
      const fields = errorLogFields(error);
      deps.logger.error(`${adapter.id}_ingress.failed`, {
        ...keyLog(key),
        // A throw that isn't an Error and has no code still says something.
        ...(Object.keys(fields).length === 0
          ? { errorName: 'unknown' }
          : fields),
      });
    },
  };
  return {
    receiveWebhook: async (headers, rawBody) => {
      const { ingress } = adapter;
      if (ingress === undefined) {
        return { status: 200, body: '', outcome: 'ignored:no_ingress' };
      }
      return receiveChannelWebhook(
        adapter.id,
        ingress,
        headers,
        rawBody,
        ingressDeps,
      );
    },
    receiveTrustedEvent: async (message) => {
      if (message.address.channel !== adapter.id) return 'wrong_channel';
      return receiveTrustedChannelEvent(message, ingressDeps);
    },
    handleDispatch: (job, context) =>
      handleChannelDispatchJob(
        job === null || job.channel !== adapter.id
          ? null
          : {
              key: {
                channel: job.channel,
                realm: job.realm,
                eventKey: job.eventKey,
              },
              eventType: job.eventType,
            },
        context,
        dispatch,
      ),
    handleReply: (job, context) =>
      handleChannelReplyJob(
        job === null || job.channel !== adapter.id
          ? null
          : { channel: job.channel, realm: job.realm, eventKey: job.eventKey },
        context,
        reply,
      ),
  };
}
