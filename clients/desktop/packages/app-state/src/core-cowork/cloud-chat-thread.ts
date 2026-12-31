import {
  CanopyErrorPayloadSchema,
  CoreChatCommandReceiptSchema,
  CORE_CHAT_STREAM_DEFINITIONS,
  CORE_CHAT_LIVE_STREAM_DEFINITIONS,
  CoreChatSendReceiptResultSchema,
  CoreChatSnapshotGetResultSchema,
  CoreChatTranscriptPageResultSchema,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
  type CoreChatBackgroundWork,
  type CoreChatLatestCompaction,
  type CoreChatMessageMeter,
  type CoreChatQueueEntry,
} from '@canopy/protocol/canopy-core';
import {
  parseAgentTaskRows,
  type AgentTaskRow,
} from '@canopy/protocol/cloud-session';
import {
  readRemoteControlChatMessageAttachments,
  type RemoteControlAskUserQuestion,
  type RemoteControlAskUserQuestionAnswer,
  type RemoteControlAskUserQuestionState,
  type RemoteControlChatMessage,
  type RemoteControlChatPart,
  type RemoteControlQueuedMessage,
  type RemoteControlTurnTimerAutoRoutedModel,
} from '@canopy/protocol/remote-control/shell';
import {
  messageRevision,
  type ChatHydrationOptions,
  type ChatStoreState,
} from '../chat/create-chat-store';
import { hasAuthoritativeMatch, isOptimisticMessage } from '../chat/optimistic';
import {
  CoreCoworkRequestError,
  type CanopyCoreRelayLikeReply,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
} from './invoker';
import { isUnknownKeyedWriteOutcome } from './keyed-write-outcome';

export interface CloudChatQueue {
  readonly sessionId: string;
  readonly stateVersion: string;
  readonly entries: readonly CoreChatQueueEntry[];
}

export interface CloudChatSession {
  readonly sessionId: string;
  readonly runtimeStatus: string;
  readonly activeTurnId: string | null;
}

export interface CloudChatConversation {
  readonly sessionId: string;
  readonly value: unknown;
  readonly revision: number;
}

function parseSnapshotRead(
  value: unknown,
): ReturnType<typeof CoreChatSnapshotGetResultSchema.safeParse> {
  const parsed = CoreChatSnapshotGetResultSchema.safeParse(value);
  if (
    parsed.success ||
    typeof value !== 'object' ||
    value === null ||
    !('conversation' in value)
  )
    return parsed;
  return CoreChatSnapshotGetResultSchema.safeParse(
    Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'conversation'),
    ),
  );
}

export interface CloudChatSettledTurn {
  readonly turnId: string;
  readonly status: 'complete' | 'failed';
}

export interface CloudChatMeter {
  readonly messageId: string;
  readonly meter: CoreChatMessageMeter;
}

export interface CloudChatCompactionRead {
  readonly latestCompaction?: CoreChatLatestCompaction;
  readonly first: boolean;
}

export interface CloudChatThreadTarget {
  readonly key: string;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly recipient?: true;
}

export type ProjectCloudChatMessages = (input: {
  readonly chatKey: string;
  readonly messages: readonly unknown[];
  readonly tasks: readonly AgentTaskRow[];
}) => RemoteControlChatMessage[];

export interface CloudChatSendInput {
  readonly text: string;
  readonly optimisticLocalId?: string;
  readonly attachments?: readonly { readonly attachmentId: string }[];
}

export interface CloudChatAgentWork {
  readonly wakeParked: {
    readonly reason: string;
    readonly since: string;
  } | null;
  readonly backgroundWork: CoreChatBackgroundWork | null;
}

export interface CloudChatAgentUpdate {
  readonly tasksChanged: boolean;
  readonly work?: CloudChatAgentWork;
  readonly reread: boolean;
}

export interface CloudChatThread {
  readonly target: CloudChatThreadTarget;
  getConversation(): CloudChatConversation | null;
  readConversation(): Promise<CloudChatConversation | null>;
  send(input: CloudChatSendInput): Promise<void>;
  loadOlder(): Promise<void>;
  getQuestions(): readonly RemoteControlAskUserQuestionState[];
  subscribeQuestions(listener: () => void): () => void;
  getAgentTasks(): readonly AgentTaskRow[];
  subscribeAgentWork(
    listener: (update: CloudChatAgentUpdate) => void,
  ): () => void;
  getMessageIds(): ReadonlySet<string>;
  subscribeMessageIds(listener: () => void): () => void;
  getQueue(): CloudChatQueue | null;
  subscribeQueue(listener: () => void): () => void;
  refreshQueue(): void;
  subscribeTurnSettled(
    listener: (turn: CloudChatSettledTurn) => void,
  ): () => void;
  subscribeFilesChanged(listener: () => void): () => void;
  subscribeMeters(listener: (meter: CloudChatMeter) => void): () => void;
  subscribeCompactionReads(
    listener: (read: CloudChatCompactionRead) => void,
  ): () => void;
  isTurnRunning(): boolean;
  subscribeTurnRunning(listener: () => void): () => void;
  getSession(): CloudChatSession | null | undefined;
  subscribeSession(listener: () => void): () => void;
  subscribeNotFound(listener: () => void): () => void;
  answerQuestion(
    requestId: string,
    answers: readonly RemoteControlAskUserQuestionAnswer[],
  ): Promise<void>;
  dismissQuestion(requestId: string): Promise<void>;
  stop(): Promise<void>;
  noteAutoRouting(
    promptMessageId: string,
    routing: RemoteControlTurnTimerAutoRoutedModel,
  ): void;
  setLive(on: boolean): void;
  close(reason?: 'reset'): void;
}

export interface BindCloudChatThreadOptions {
  readonly invoker: CoreCoworkInvoker;
  readonly target: CloudChatThreadTarget;
  readonly readConversation?: () => boolean;
  readonly agentWorkEvents?: () => boolean;
  readonly chatStore: { getState(): ChatStoreState };
  readonly project: ProjectCloudChatMessages;
  readonly newId?: () => string;
  readonly reopenDelayMs?: number;
  readonly liveReopenDelayMs?: number;
  readonly liveHoldMs?: number;
  readonly hostOwnsRuntime?: boolean;
}

const REOPEN_MAX_MS = 30_000;
const QUIET_REREADS = 3;

const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const TERMINAL_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'unauthenticated',
  'permission_denied',
  'not_found',
  'capability_unavailable',
]);

const LIVE_REPLY_LIMIT = 4;

class EventStreamError extends Error {
  readonly error: unknown;

  constructor(error: unknown) {
    super('The chat event stream failed.');
    this.name = 'EventStreamError';
    this.error = error;
  }
}

function fromEventStream(error: unknown): never {
  throw new EventStreamError(error);
}

interface LiveReply {
  readonly promptMessageId: string | null;
  messageId: string | null;
  text: string;
  reasoning: string;
  readonly tools: Map<string, LiveTool>;
  readonly startedAtMs: number | null;
  finished: boolean;
  readonly createdAtMs: number;
  updatedAtMs: number;
  stoppedAt: number | null;
  readsAtStop: number;
}

interface LiveTool {
  readonly toolName: string;
  readonly input: string;
  readonly textOffset: number;
  readonly result?: { readonly output: string; readonly isError: boolean };
}

type LiveStep =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tools'; readonly blocks: Record<string, unknown>[] };

function liveSteps(reply: {
  readonly text: string;
  readonly tools: ReadonlyMap<string, LiveTool>;
}): LiveStep[] {
  const steps: LiveStep[] = [];
  let at = 0;
  for (const [toolUseId, tool] of reply.tools) {
    const cut = Math.min(Math.max(tool.textOffset, at), reply.text.length);
    if (cut > at) steps.push({ kind: 'text', text: reply.text.slice(at, cut) });
    at = cut;
    const last = steps[steps.length - 1];
    const run: LiveStep =
      last?.kind === 'tools' ? last : { kind: 'tools', blocks: [] };
    if (run !== last) steps.push(run);
    const { toolName, input, result } = tool;
    if (run.kind === 'tools') {
      run.blocks.push({ type: 'tool_use', toolUseId, toolName, input });
      if (result !== undefined)
        run.blocks.push({
          type: 'tool_result',
          toolUseId,
          toolName,
          ...result,
        });
    }
  }
  if (reply.text.length > at)
    steps.push({ kind: 'text', text: reply.text.slice(at) });
  return steps;
}

function replySteps(message: unknown): unknown[] {
  const id = messageId(message);
  if (!isRecord(message) || message.role !== 'assistant' || id === null)
    return [message];
  const blocks: readonly unknown[] = Array.isArray(message.blocks)
    ? message.blocks
    : [];
  const steps: unknown[][] = [[]];
  let text = false;
  let tools = false;
  for (const block of blocks) {
    const type = isRecord(block) ? block.type : undefined;
    const tool = type === 'tool_use' || type === 'tool_result';
    if ((type === 'text' && tools) || (tool && text)) {
      steps.push([]);
      text = false;
      tools = false;
    }
    steps[steps.length - 1]?.push(block);
    text ||= type === 'text';
    tools ||= tool;
  }
  if (steps.length === 1) return [message];
  return steps.map((step, index) => ({
    ...message,
    id: index === 0 ? id : `${id}:step-${index}`,
    blocks: step,
  }));
}

function servedArtifactParts(value: unknown): RemoteControlChatPart[] {
  return Array.isArray(value)
    ? value.flatMap((part: unknown) =>
        isRecord(part) && part.kind === 'attachment' && isRecord(part.data)
          ? [{ kind: 'attachment' as const, data: part.data }]
          : [],
      )
    : [];
}

export function projectCloudChatTranscript({
  chatKey,
  messages: raw,
  tasks,
  project,
}: {
  readonly chatKey: string;
  readonly messages: readonly unknown[];
  readonly tasks: readonly AgentTaskRow[];
  readonly project: ProjectCloudChatMessages;
}): {
  messages: RemoteControlChatMessage[];
  rowOf: (id: string) => string;
} {
  const attachments = new Map(
    raw.flatMap((each) => {
      const id = messageId(each);
      const read = isRecord(each)
        ? readRemoteControlChatMessageAttachments(each.attachments)
        : undefined;
      return id === null || read === undefined ? [] : [[id, read] as const];
    }),
  );
  const cancelled = new Set(
    raw.flatMap((each) =>
      isRecord(each) && each.cancelled === true ? (messageId(each) ?? []) : [],
    ),
  );
  const stepRows = new Map<string, string>();
  const rowOf = (id: string): string => stepRows.get(id) ?? id;
  const artifacts = new Map<
    string,
    { before: RemoteControlChatPart[]; after: RemoteControlChatPart[] }
  >();
  const place = (
    id: string | null,
    key: 'before' | 'after',
    parts: RemoteControlChatPart[],
  ): void => {
    if (id === null || parts.length === 0) return;
    const entry = artifacts.get(id) ?? { before: [], after: [] };
    entry[key].push(...parts);
    artifacts.set(id, entry);
  };
  const messages = project({
    chatKey,
    messages: raw.flatMap((each) => {
      const steps = replySteps(each);
      const row = messageId(each);
      for (const step of steps.slice(1)) {
        const id = messageId(step);
        if (row !== null && id !== null) stepRows.set(id, row);
      }
      const served = isRecord(each) ? servedArtifactParts(each.parts) : [];
      const isDeliverable = (part: RemoteControlChatPart): boolean =>
        isRecord(part.data) && 'deliverable' in part.data;
      place(
        row,
        'before',
        served.filter((part) => !isDeliverable(part)),
      );
      place(
        messageId(steps[steps.length - 1]),
        'after',
        served.filter(isDeliverable),
      );
      return steps;
    }),
    tasks,
  }).map((projected) => {
    const shown = withTimerEndReason(projected);
    const served = artifacts.get(shown.messageId);
    const ended =
      served === undefined
        ? shown
        : {
            ...shown,
            parts: [...served.before, ...(shown.parts ?? []), ...served.after],
          };
    const files = attachments.get(ended.messageId);
    return files === undefined && !cancelled.has(ended.messageId)
      ? ended
      : {
          ...ended,
          ...(cancelled.has(ended.messageId)
            ? { status: 'cancelled' as const }
            : {}),
          ...(files === undefined ? {} : { attachments: files }),
        };
  });
  return { messages, rowOf };
}

export class CloudChatSendRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudChatSendRejectedError';
  }
}

export class CloudChatSendUnknownError extends Error {
  constructor() {
    super('Your message may have sent.');
    this.name = 'CloudChatSendUnknownError';
  }
}

export class CloudChatStopUnavailableError extends Error {
  constructor() {
    super('No running turn this client can stop.');
    this.name = 'CloudChatStopUnavailableError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function withTimerEndReason(
  message: RemoteControlChatMessage,
): RemoteControlChatMessage {
  let ended = false;
  const parts = message.parts?.map((part) => {
    const data =
      part.kind === 'turn_timer' && isRecord(part.data) ? part.data : undefined;
    if (data?.outcome !== 'failed' && data?.outcome !== 'cancelled')
      return part;
    ended = true;
    return { ...part, data: { ...data, endReason: data.outcome } };
  });
  return ended ? { ...message, parts } : message;
}

function isAskUserQuestion(
  value: unknown,
): value is RemoteControlAskUserQuestion {
  return (
    isRecord(value) &&
    typeof value.question === 'string' &&
    Array.isArray(value.options) &&
    value.options.every((option) => typeof option === 'string')
  );
}

function messageId(message: unknown): string | null {
  return isRecord(message) && typeof message.id === 'string'
    ? message.id
    : null;
}

function unwrap(reply: CanopyCoreRelayLikeReply): unknown {
  if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
  return reply.value;
}

function invalid(what: string): CoreCoworkRequestError {
  return new CoreCoworkRequestError({
    kind: 'internal',
    message: `The web core sent an invalid ${what}.`,
    retry: { kind: 'never' },
  });
}

function defaultId(): string {
  return globalThis.crypto.randomUUID();
}

export function bindCloudChatThread(
  options: BindCloudChatThreadOptions,
): CloudChatThread {
  const { invoker, target, chatStore, project } = options;
  const newId = options.newId ?? defaultId;
  const reopenDelayMs = options.reopenDelayMs ?? 1_000;
  const liveReopenDelayMs = options.liveReopenDelayMs ?? 1_000;
  const liveHoldMs = options.liveHoldMs ?? 5_000;
  let closed = false;
  let epoch = 0;
  let stream: CoreCoworkStream | null = null;
  let appliedRevision = -1;
  let runtimeRevision = -1;
  let conversation: CloudChatConversation | null = null;
  const snapshotParams = (): {
    readonly scope: typeof scope;
    readonly chatId: string;
    readonly conversation?: true;
  } => ({
    scope,
    chatId: target.chatId,
    ...(options.readConversation?.() === true
      ? { conversation: true as const }
      : {}),
  });
  const conversationOf = (read: {
    readonly revision: number;
    readonly sessionId?: string;
    readonly conversation?: unknown;
  }): CloudChatConversation | null =>
    read.conversation === undefined || read.sessionId === undefined
      ? null
      : {
          sessionId: read.sessionId,
          value: read.conversation,
          revision: read.revision,
        };
  const freshConversation = (): CloudChatConversation | null =>
    conversation !== null && conversation.revision >= runtimeRevision
      ? conversation
      : null;
  let raw: unknown[] = [];
  let runtimeStatus = 'idle';
  let activeTurnId: string | null = null;
  let pendingTurnId: string | null = null;
  let runtimeReports = 0;
  let turnNews = false;
  let raisedFrom: Pick<ChatHydrationOptions, 'status' | 'turnActive'> | null =
    null;
  let reopenTimer: ReturnType<typeof setTimeout> | null = null;
  let reopenBackoffMs = reopenDelayMs;
  let quietRereads = { denied: 0, again: 0 };
  let wholeReads = 0;
  let rereadIdle = false;
  let liveSaidIdle = false;
  const startedTurnIds: string[] = [];
  let olderBefore: number | null = null;
  let loadedOlder = false;
  let transcriptGeneration = 0;
  const revisions = new Map<string, number>();
  const agentCards = new Map<string, string>();
  const autoRouting = new Map<string, RemoteControlTurnTimerAutoRoutedModel>();
  const withAutoRouting = (
    message: RemoteControlChatMessage,
  ): RemoteControlChatMessage => {
    const routed = autoRouting.get(message.messageId);
    return routed === undefined
      ? message
      : {
          ...message,
          parts: message.parts?.map((part) =>
            part.kind === 'turn_timer' && isRecord(part.data)
              ? { ...part, data: { ...part.data, ...routed } }
              : part,
          ),
        };
  };
  const sentPrompts = new Map<string, { text: string; at: number }>();
  let queuedMessageIds: readonly string[] = [];
  let questions: readonly RemoteControlAskUserQuestionState[] = [];
  const questionListeners = new Set<() => void>();
  let agentTasks: readonly AgentTaskRow[] = [];
  const agentListeners = new Set<(update: CloudChatAgentUpdate) => void>();
  let messageIds: ReadonlySet<string> = new Set();
  const messageIdListeners = new Set<() => void>();
  let queue: CloudChatQueue | null = null;
  const queueListeners = new Set<() => void>();
  let queueRead: Promise<void> | null = null;
  let queueReadAgain = false;
  const turnSettledListeners = new Set<(turn: CloudChatSettledTurn) => void>();
  const filesChangedListeners = new Set<() => void>();
  const meterListeners = new Set<(meter: CloudChatMeter) => void>();
  const runningListeners = new Set<() => void>();
  let reportedRunning = false;
  let sessionId: string | null = null;
  let session: CloudChatSession | null | undefined;
  const sessionListeners = new Set<() => void>();
  const notFoundListeners = new Set<() => void>();
  let notFound = false;
  const compactionListeners = new Set<
    (read: CloudChatCompactionRead) => void
  >();
  const metered = new Set<string>();
  let newestReads = 0;
  const liveReplies = new Map<string, LiveReply>();
  let live: CoreCoworkStream | null = null;
  let liveOpening = false;
  let liveWanted = false;
  let liveRefused = false;
  let liveTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let transcriptReads = 0;
  let publishedLive: ReadonlySet<string> = new Set();
  let failed = false;
  let noticeShown = false;
  const claim = options.hostOwnsRuntime === true ? {} : undefined;
  let claimed = false;
  let heldSends: RemoteControlChatMessage[] = [];

  const scope = {
    workspaceId: target.workspaceId,
    worktreeId: target.worktreeId,
  };

  function turnRuns(): boolean {
    return (
      pendingTurnId !== null ||
      (ACTIVE_STATUSES.has(runtimeStatus) &&
        (runtimeStatus !== 'awaiting_input' || activeTurnId !== null))
    );
  }

  function statusOptions(): Pick<
    ChatHydrationOptions,
    'status' | 'turnActive' | 'error'
  > {
    const active = turnRuns();
    return {
      status: active ? 'streaming' : 'idle',
      turnActive: active,
      error: null,
    };
  }

  function queuedMessages(): RemoteControlQueuedMessage[] {
    return queuedMessageIds.flatMap((id) => {
      const sent = sentPrompts.get(id);
      return sent === undefined
        ? []
        : [
            {
              id,
              text: sent.text,
              origin: 'desktop',
              enqueuedAtMs: sent.at,
              supersedesUserMessageId: id,
            },
          ];
    });
  }

  function turnStillRuns(turnId: string): boolean {
    if (!turnRuns()) return false;
    const current = activeTurnId ?? pendingTurnId;
    return current === null || current === turnId;
  }

  function committed(turnId: string, reply: LiveReply): boolean {
    if (reply.messageId !== null)
      return raw.some((each) => messageId(each) === reply.messageId);
    if (
      (!reply.finished && turnStillRuns(turnId)) ||
      reply.promptMessageId === null
    )
      return false;
    const at = raw.findIndex(
      (each) => messageId(each) === reply.promptMessageId,
    );
    return (
      at !== -1 &&
      raw
        .slice(at + 1)
        .some((each) => isRecord(each) && each.role === 'assistant')
    );
  }

  function liveMessages(
    after: number,
    shown: ReadonlySet<string>,
  ): RemoteControlChatMessage[] {
    const now = Date.now();
    for (const [turnId, reply] of liveReplies) {
      if (committed(turnId, reply)) {
        liveReplies.delete(turnId);
        continue;
      }
      if (turnStillRuns(turnId)) {
        reply.stoppedAt = null;
        continue;
      }
      if (reply.stoppedAt === null) {
        reply.stoppedAt = now;
        reply.readsAtStop = transcriptReads;
      } else if (
        transcriptReads > reply.readsAtStop ||
        now - reply.stoppedAt >= liveHoldMs
      )
        liveReplies.delete(turnId);
    }
    const held = [...liveReplies.values()].flatMap((reply) =>
      reply.stoppedAt === null ? [] : [reply.stoppedAt + liveHoldMs],
    );
    if (held.length > 0 && holdTimer === null)
      holdTimer = setTimeout(
        () => {
          holdTimer = null;
          publishLive();
        },
        Math.max(0, Math.min(...held) - now),
      );
    let order = after;
    return [...liveReplies].flatMap(([turnId, reply]) => {
      const messageId = `${target.key}:live:${turnId}`;
      const status: RemoteControlChatMessage['status'] = reply.finished
        ? 'complete'
        : 'streaming';
      const steps: LiveStep[] =
        reply.tools.size > 0
          ? liveSteps(reply)
          : reply.text.length > 0 || reply.reasoning.length > 0
            ? [{ kind: 'text', text: reply.text }]
            : [];
      const messages = steps.flatMap(
        (step, index): RemoteControlChatMessage[] => {
          const id = index === 0 ? messageId : `${messageId}:${index}`;
          const tools =
            step.kind === 'tools'
              ? project({
                  chatKey: target.key,
                  messages: [
                    ...raw.filter(
                      (each) =>
                        isRecord(each) &&
                        typeof each.parentToolUseId === 'string',
                    ),
                    {
                      id,
                      role: 'assistant',
                      blocks: step.blocks,
                      timestamp: reply.createdAtMs,
                    },
                  ],
                  tasks: agentTasks,
                }).find((each) => each.messageId === id)
              : undefined;
          if (step.kind === 'tools' && tools === undefined) return [];
          const thinking: RemoteControlChatPart[] =
            index === 0 && reply.reasoning.length > 0
              ? [{ kind: 'thinking', data: { text: reply.reasoning } }]
              : [];
          const parts = [...thinking, ...(tools?.parts ?? [])];
          return [
            {
              ...(tools ?? {}),
              messageId: id,
              chatId: target.key,
              role: 'assistant',
              status: index === steps.length - 1 ? status : 'complete',
              text: step.kind === 'text' ? step.text : '',
              ...(parts.length > 0 ? { parts } : {}),
              createdAtMs: reply.createdAtMs,
              updatedAtMs: reply.updatedAtMs,
              presentationOrder: order++,
            },
          ];
        },
      );
      const timerId =
        reply.promptMessageId === null
          ? null
          : `${reply.promptMessageId}:turn-timer`;
      if (
        timerId !== null &&
        reply.startedAtMs !== null &&
        !shown.has(timerId) &&
        !reply.finished &&
        turnStillRuns(turnId)
      )
        messages.push({
          messageId: timerId,
          chatId: target.key,
          role: 'system',
          status: 'streaming',
          text: '',
          parts: [
            {
              kind: 'turn_timer',
              data: {
                startedAt: reply.startedAtMs,
                pausedAt: null,
                resumedAt: null,
                accumulatedPausedDurationMs: 0,
                completedAt: null,
              },
            },
          ],
          createdAtMs: reply.startedAtMs,
          updatedAtMs: reply.updatedAtMs,
          presentationOrder: order++,
        });
      return messages;
    });
  }

  function noteAgentCards(
    message: RemoteControlChatMessage,
    revisionKey = message.messageId,
  ): void {
    const cards = message.parts?.filter((part) => part.kind === 'agent') ?? [];
    const fingerprint = cards.length === 0 ? '' : JSON.stringify(cards);
    const known = agentCards.get(message.messageId);
    agentCards.set(message.messageId, fingerprint);
    if (known === undefined || known === fingerprint) return;
    revisions.set(
      revisionKey,
      Math.max((revisions.get(revisionKey) ?? 0) + 1, Date.now()),
    );
  }

  function reportSession(): void {
    const named =
      sessionId === null ? null : { sessionId, runtimeStatus, activeTurnId };
    if (
      session !== undefined &&
      named?.sessionId === session?.sessionId &&
      named?.runtimeStatus === session?.runtimeStatus &&
      named?.activeTurnId === session?.activeTurnId
    )
      return;
    session = named;
    for (const listener of sessionListeners) listener();
  }

  function publish(replaceMessages: boolean): void {
    if (closed) return;
    const ids = new Set(raw.flatMap((each) => messageId(each) ?? []));
    if (
      ids.size !== messageIds.size ||
      [...ids].some((id) => !messageIds.has(id))
    ) {
      messageIds = ids;
      for (const listener of messageIdListeners) listener();
    }
    if (turnRuns() !== reportedRunning) {
      reportedRunning = !reportedRunning;
      for (const listener of runningListeners) listener();
    }
    reportSession();
    const { messages: rows, rowOf } = projectCloudChatTranscript({
      chatKey: target.key,
      messages: raw,
      tasks: agentTasks,
      project,
    });
    const projected = rows.map((row, presentationOrder) => {
      const message = withAutoRouting(row);
      noteAgentCards(message, rowOf(message.messageId));
      const revision = revisions.get(rowOf(message.messageId));
      return revision === undefined
        ? { ...message, presentationOrder }
        : {
            ...message,
            presentationOrder,
            updatedAtMs: Math.max(
              message.updatedAtMs ?? message.createdAtMs,
              revision,
            ),
          };
    });
    const provisional = liveMessages(
      projected.length,
      new Set(projected.map((each) => each.messageId)),
    ).map((live) => {
      const message = withAutoRouting(live);
      noteAgentCards(message);
      const revision = revisions.get(message.messageId);
      return revision === undefined
        ? message
        : {
            ...message,
            updatedAtMs: Math.max(
              message.updatedAtMs ?? message.createdAtMs,
              revision,
            ),
          };
    });
    const shown = new Set(provisional.map((each) => each.messageId));
    const dropped = [...publishedLive].some((id) => !shown.has(id));
    publishedLive = shown;
    const shownIn = (message: RemoteControlChatMessage): boolean =>
      projected.some((each) => each.messageId === message.messageId) ||
      hasAuthoritativeMatch(projected, message);
    const heldBefore = heldSends.length;
    if (claim !== undefined && !claimed && newestReads > 0) {
      claimed = true;
      const newest = Math.max(0, ...projected.map((each) => each.createdAtMs));
      heldSends = (
        chatStore.getState().threads[target.key]?.messages ?? []
      ).filter(
        (message) =>
          message.role === 'user' &&
          !isOptimisticMessage(message) &&
          !shownIn(message) &&
          message.createdAtMs > newest,
      );
      chatStore.getState().claimTranscript(target.key, claim);
    } else heldSends = heldSends.filter((message) => !shownIn(message));
    const heldDropped = heldSends.length < heldBefore;
    const keepSends =
      claim === undefined
        ? dropped && !replaceMessages
        : dropped || heldDropped || replaceMessages;
    const pending = keepSends
      ? (chatStore.getState().threads[target.key]?.messages ?? []).filter(
          (message) =>
            isOptimisticMessage(message) &&
            !hasAuthoritativeMatch(projected, message),
        )
      : [];
    if (claim === undefined || claimed)
      chatStore
        .getState()
        .hydrate(
          target.key,
          [...projected, ...provisional, ...pending, ...heldSends],
          {
            replaceMessages: replaceMessages || dropped || heldDropped,
            hasOlderMessages: olderBefore !== null,
            ...(claim === undefined
              ? { queuedMessages: queuedMessages(), ...statusOptions() }
              : { transcriptOwner: claim }),
          },
        );
    if (claim !== undefined) {
      const turn = hostRuntime();
      const runtime = {
        ...turn,
        ...clearNotice(turn),
        ...(runtimeReports > 0 &&
        chatStore.getState().threads[target.key]?.turnInterrupted === true
          ? { turnInterrupted: false }
          : {}),
      };
      if (Object.keys(runtime).length > 0)
        chatStore.getState().hydrate(target.key, [], runtime);
    }
    ensureLive();
  }

  function publishLive(): void {
    if (!failed) publish(false);
  }

  function applyLive(item: unknown): boolean {
    const parsed =
      CORE_CHAT_LIVE_STREAM_DEFINITIONS['core.chat.live.events'].item.safeParse(
        item,
      );
    if (!parsed.success) throw invalid('live reply');
    const event = parsed.data;
    if (event.chatId !== target.chatId) return true;
    if (event.kind === 'idle') {
      for (const reply of liveReplies.values()) reply.finished = true;
      return true;
    }
    if (event.kind === 'files') {
      for (const listener of filesChangedListeners) listener();
      return true;
    }
    const held = liveReplies.get(event.turnId);
    const updatedAtMs = Math.max((held?.updatedAtMs ?? 0) + 1, Date.now());
    if (event.kind === 'tool') {
      if (held === undefined) return true;
      const { toolName, input, textOffset, result } = event;
      held.tools.set(event.toolUseId, {
        toolName,
        input,
        textOffset,
        ...(result === undefined ? {} : { result }),
      });
      held.updatedAtMs = updatedAtMs;
      return true;
    }
    if (event.kind === 'turn') {
      const startedAtMs =
        event.startedAt === undefined ? NaN : Date.parse(event.startedAt);
      liveReplies.set(event.turnId, {
        promptMessageId: event.promptMessageId,
        messageId: event.messageId ?? null,
        text: event.text,
        reasoning: event.reasoning,
        tools:
          event.state === 'streaming' || held === undefined
            ? new Map<string, LiveTool>()
            : held.tools,
        startedAtMs: Number.isFinite(startedAtMs)
          ? startedAtMs
          : (held?.startedAtMs ?? null),
        finished: event.state === 'finished',
        createdAtMs: held?.createdAtMs ?? Date.now(),
        updatedAtMs,
        stoppedAt: held?.stoppedAt ?? null,
        readsAtStop: held?.readsAtStop ?? 0,
      });
      while (liveReplies.size > LIVE_REPLY_LIMIT) {
        const [oldest] = liveReplies.keys();
        if (oldest === undefined) break;
        liveReplies.delete(oldest);
      }
      return true;
    }
    if (
      held === undefined ||
      held.text.length !== event.textOffset ||
      held.reasoning.length !== event.reasoningOffset
    )
      return false;
    held.text += event.text;
    held.reasoning += event.reasoning;
    held.updatedAtMs = updatedAtMs;
    return true;
  }

  function scheduleLive(): void {
    if (closed || liveRefused || liveTimer !== null) return;
    liveTimer = setTimeout(() => {
      liveTimer = null;
      ensureLive();
    }, liveReopenDelayMs);
  }

  async function pumpLive(opened: CoreCoworkStream): Promise<void> {
    let reopen = true;
    let gap = false;
    let idle = false;
    try {
      for (;;) {
        const next = await opened.next();
        if (closed || live !== opened || next.done) break;
        const frame = next.value;
        if (isRecord(frame) && frame.kind === 'item') {
          if (!applyLive(frame.item)) {
            gap = true;
            break;
          }
          idle = isRecord(frame.item) && frame.item.kind === 'idle';
          if (!idle) reopenBackoffMs = reopenDelayMs;
          publishLive();
          continue;
        }
        if (isRecord(frame) && frame.kind === 'end') {
          const error = CanopyErrorPayloadSchema.safeParse(frame.error);
          if (error.success && TERMINAL_KINDS.has(error.data.kind)) {
            refuseLive(error.data.kind);
            reopen = false;
          }
        }
        break;
      }
    } finally {
      void opened.close();
      if (live === opened) live = null;
      if (reopen && !closed) {
        if (!gap && turnRuns()) {
          if (idle) {
            liveSaidIdle = true;
            scheduleReopen(epoch);
          } else scheduleLive();
        }
        publishLive();
      }
    }
  }

  function refuseLive(kind: string): void {
    liveRefused = true;
    if (kind !== 'not_found' || target.recipient !== true) return;
    liveReplies.clear();
    if (failed) dropPublishedLive();
    else publishLive();
    reportNotFound();
  }

  function dropPublishedLive(): void {
    if (closed || publishedLive.size === 0) return;
    const gone = publishedLive;
    publishedLive = new Set();
    chatStore.getState().hydrate(
      target.key,
      (chatStore.getState().threads[target.key]?.messages ?? []).filter(
        (message) => !gone.has(message.messageId),
      ),
      {
        replaceMessages: true,
        ...(claim === undefined ? {} : { transcriptOwner: claim }),
      },
    );
  }

  function ensureLive(): void {
    if (
      closed ||
      liveRefused ||
      live !== null ||
      liveOpening ||
      !liveWanted ||
      liveTimer !== null ||
      liveSaidIdle ||
      !turnRuns()
    )
      return;
    liveOpening = true;
    void invoker
      .openStream('core.chat.live.events', {
        scope: { ...scope, chatId: target.chatId },
      })
      .then(
        (opened) => {
          liveOpening = false;
          if (closed || !liveWanted) {
            void opened.close();
            return;
          }
          live = opened;
          void pumpLive(opened).catch(() => undefined);
        },
        (error: unknown) => {
          liveOpening = false;
          if (
            error instanceof CoreCoworkRequestError &&
            TERMINAL_KINDS.has(error.payload.kind)
          )
            refuseLive(error.payload.kind);
          else scheduleLive();
        },
      );
  }

  function upsert(message: unknown): void {
    const id = messageId(message);
    if (id === null) return;
    const index = raw.findIndex((each) => messageId(each) === id);
    if (index !== -1 && JSON.stringify(raw[index]) !== JSON.stringify(message))
      revisions.set(id, Math.max((revisions.get(id) ?? 0) + 1, Date.now()));
    raw =
      index === -1
        ? [...raw, message]
        : raw.map((each, at) => (at === index ? message : each));
  }

  function setQuestions(
    next: readonly RemoteControlAskUserQuestionState[],
  ): void {
    questions = next;
    for (const listener of questionListeners) listener();
  }

  function queueOf(
    data: ReturnType<typeof CoreChatSnapshotGetResultSchema.parse>,
  ): CloudChatQueue | null {
    const summary = data.queue.find((each) => each.chatId === target.chatId);
    return summary?.stateVersion === undefined ||
      summary.sessionId === undefined
      ? null
      : {
          sessionId: summary.sessionId,
          stateVersion: summary.stateVersion,
          entries: summary.entries,
        };
  }

  function setQueue(next: CloudChatQueue | null): void {
    if (
      next !== null &&
      queue !== null &&
      next.sessionId === queue.sessionId &&
      BigInt(next.stateVersion) < BigInt(queue.stateVersion)
    )
      return;
    queue = next;
    for (const listener of queueListeners) listener();
  }

  function queueMatches(ids: readonly string[]): boolean {
    if (queue === null) return true;
    const held = new Set(queue.entries.map((entry) => entry.messageId));
    return held.size === ids.length && ids.every((id) => held.has(id));
  }

  function refreshQueue(): void {
    if (closed) return;
    if (queueRead !== null) {
      queueReadAgain = true;
      return;
    }
    const current = epoch;
    queueRead = (async (): Promise<void> => {
      try {
        const reply = parseSnapshotRead(
          unwrap(
            await Promise.resolve().then(() =>
              invoker.request('core.chat.snapshot.get', snapshotParams()),
            ),
          ),
        );
        if (!reply.success) conversation = null;
        if (reply.success && !closed && current === epoch) {
          conversation = conversationOf(reply.data);
          setQueue(queueOf(reply.data));
          const next = reply.data.sessionId ?? null;
          if (next !== sessionId && reply.data.revision < runtimeRevision)
            queueReadAgain = true;
          else if (next !== sessionId) {
            const runtime = reply.data.runtimeByChatId[target.chatId];
            runtimeStatus = runtime?.status ?? 'idle';
            liveSaidIdle = false;
            setActiveTurn(runtime?.activeTurnId ?? null);
            runtimeRevision = reply.data.revision;
            sessionId = next;
            publish(false);
          }
        }
      } catch {
        conversation = null;
      } finally {
        queueRead = null;
        if (queueReadAgain && !closed) {
          queueReadAgain = false;
          refreshQueue();
        }
      }
    })();
  }

  function setActiveTurn(next: string | null): void {
    const ended = activeTurnId;
    activeTurnId = next;
    if (ended === null || ended === next) return;
    const turn: CloudChatSettledTurn = {
      turnId: ended,
      status: runtimeStatus === 'failed' ? 'failed' : 'complete',
    };
    for (const listener of turnSettledListeners) listener(turn);
  }

  function reportAgent(update: CloudChatAgentUpdate): void {
    if (update.tasksChanged || update.reread || update.work !== undefined)
      for (const listener of agentListeners) listener(update);
  }

  function applyAgentChanges(
    changes: ReturnType<
      (typeof CORE_CHAT_STREAM_DEFINITIONS)['core.chat.events']['item']['parse']
    >['changes'],
  ): CloudChatAgentUpdate {
    let tasksChanged = false;
    let listed = false;
    let work: CloudChatAgentWork | undefined;
    for (const change of changes)
      if (!('chatId' in change) || change.chatId !== target.chatId) continue;
      else if (change.type === 'agent_tasks.replaced') {
        const rows = parseAgentTaskRows(change.tasks);
        listed ||= rows.length > 0 || agentTasks.length > 0;
        tasksChanged = setAgentTasks(rows) || tasksChanged;
      } else if (change.type === 'agent_work.changed')
        work = {
          wakeParked: change.wakeParked,
          backgroundWork: change.backgroundWork,
        };
    if (listed && options.agentWorkEvents?.() !== true) tasksChanged = true;
    return {
      tasksChanged,
      reread: false,
      ...(work === undefined ? {} : { work }),
    };
  }

  function setAgentTasks(next: readonly AgentTaskRow[]): boolean {
    if (JSON.stringify(next) === JSON.stringify(agentTasks)) return false;
    agentTasks = next;
    return true;
  }

  function toQuestionState(question: {
    readonly requestId: string;
    readonly questions: readonly unknown[];
    readonly toolUseId?: unknown;
  }): RemoteControlAskUserQuestionState {
    return {
      requestId: question.requestId,
      ...(typeof question.toolUseId === 'string'
        ? { toolUseId: question.toolUseId }
        : {}),
      questions: question.questions.filter(isAskUserQuestion),
      answered: false,
    };
  }

  async function readTranscript(current: number): Promise<void> {
    const page = CoreChatTranscriptPageResultSchema.safeParse(
      unwrap(
        await invoker.request('core.chat.transcript.page', {
          scope: { ...scope, chatId: target.chatId },
        }),
      ),
    );
    if (!page.success) throw invalid('transcript page');
    if (current !== epoch) return;
    const newest = page.data.messages;
    seedMetered(newest);
    newestReads += 1;
    const read: CloudChatCompactionRead = {
      ...(page.data.latestCompaction === undefined
        ? {}
        : { latestCompaction: page.data.latestCompaction }),
      first: newestReads === 1,
    };
    for (const listener of compactionListeners) listener(read);
    const newestIds = new Set(newest.map(messageId));
    const firstNewest = newest.length > 0 ? messageId(newest[0]) : null;
    const overlap =
      firstNewest === null
        ? -1
        : raw.findIndex((each) => messageId(each) === firstNewest);
    if (loadedOlder && overlap > 0) {
      raw = [
        ...raw
          .slice(0, overlap)
          .filter((each) => !newestIds.has(messageId(each))),
        ...newest,
      ];
      return;
    }
    loadedOlder = false;
    transcriptGeneration += 1;
    transcriptReads += 1;
    raw = [...newest];
    olderBefore =
      page.data.before !== undefined && page.data.before > 0
        ? page.data.before
        : null;
  }

  function seedMetered(
    messages: readonly { readonly id: string; readonly meter?: unknown }[],
  ): void {
    for (const each of messages)
      if (each.meter !== undefined) metered.add(each.id);
  }

  function openAfter(delayMs: number, current: number): void {
    if (reopenTimer !== null) clearTimeout(reopenTimer);
    reopenTimer = setTimeout(() => {
      reopenTimer = null;
      if (!closed && current === epoch) void open();
    }, delayMs);
  }

  function scheduleReopen(current: number): void {
    if (closed || current !== epoch || reopenTimer !== null) return;
    openAfter(reopenBackoffMs, current);
    reopenBackoffMs = Math.min(reopenBackoffMs * 2, REOPEN_MAX_MS);
  }

  function rereadOrFail(thrown: unknown, current: number): void {
    const streamFailed = thrown instanceof EventStreamError;
    const error = streamFailed ? thrown.error : thrown;
    const refusal =
      error instanceof CoreCoworkRequestError ? error.payload : null;
    const ends = refusal !== null && TERMINAL_KINDS.has(refusal.kind);
    const quiet = ends
      ? streamFailed && refusal.kind === 'permission_denied'
      : refusal?.retry.kind === 'same_request';
    const cause = ends ? 'denied' : 'again';
    if (quiet && quietRereads[cause] < QUIET_REREADS) {
      openAfter(reopenDelayMs * 2 ** quietRereads[cause], current);
      quietRereads[cause] += 1;
      return;
    }
    fail(error);
    if (!ends) scheduleReopen(current);
  }

  function reportNotFound(): void {
    if (notFound) return;
    notFound = true;
    for (const listener of notFoundListeners) listener();
  }

  function fail(error: unknown): void {
    if (closed) return;
    failed = true;
    if (
      error instanceof CoreCoworkRequestError &&
      error.payload.kind === 'not_found'
    )
      reportNotFound();
    noticeShown = options.hostOwnsRuntime === true;
    const message =
      error instanceof Error ? error.message : 'Cloud chat unavailable.';
    const terminal =
      error instanceof CoreCoworkRequestError &&
      TERMINAL_KINDS.has(error.payload.kind);
    chatStore.getState().hydrate(target.key, [], {
      status: 'error',
      error: message,
      ...(options.hostOwnsRuntime === true ? {} : { turnActive: false }),
      ...(terminal &&
      chatStore.getState().threads[target.key]?.turnInterrupted === true
        ? { turnInterrupted: false }
        : {}),
    });
  }

  function hostRuntime(): Pick<
    ChatHydrationOptions,
    'status' | 'error' | 'turnActive'
  > {
    const entry = chatStore.getState().threads[target.key];
    if (turnRuns()) {
      turnNews = true;
      if (entry?.status === 'streaming' && entry.turnActive) return {};
      raisedFrom ??= {
        status: entry?.status ?? 'idle',
        turnActive: entry?.turnActive ?? false,
      };
      return {
        status: 'streaming',
        turnActive: true,
        error: entry?.error ?? null,
      };
    }
    raisedFrom = null;
    if (entry === undefined) return {};
    if (rereadIdle) {
      rereadIdle = false;
      turnNews = false;
      if (entry.turnActive)
        return { status: 'idle', turnActive: false, error: entry.error };
    }
    const sending =
      heldSends.length > 0 || entry.messages.some(isOptimisticMessage);
    if (!entry.turnActive || sending) {
      turnNews = false;
      return entry.turnActive || sending
        ? {}
        : { status: 'idle', error: entry.error };
    }
    if (!turnNews) return {};
    turnNews = false;
    return { status: 'idle', turnActive: false, error: entry.error };
  }

  function clearNotice(
    turn: Pick<ChatHydrationOptions, 'turnActive'> = {},
  ): Pick<ChatHydrationOptions, 'status' | 'error'> {
    if (!noticeShown) return {};
    noticeShown = false;
    const turnActive =
      turn.turnActive ??
      chatStore.getState().threads[target.key]?.turnActive === true;
    return {
      status: turnActive || turnRuns() ? 'streaming' : 'idle',
      error: null,
    };
  }

  async function apply(item: unknown, current: number): Promise<boolean> {
    const batch =
      CORE_CHAT_STREAM_DEFINITIONS['core.chat.events'].item.safeParse(item);
    if (!batch.success) throw invalid('chat event');
    const agent = applyAgentChanges(batch.data.changes);
    if (batch.data.revision <= appliedRevision) {
      if (agent.tasksChanged) publish(false);
      reportAgent(agent);
      return true;
    }
    if (batch.data.baseRevision !== appliedRevision) {
      reportAgent(agent);
      return false;
    }
    let replace = false;
    for (const change of batch.data.changes) {
      if (change.type === 'pending_question.upserted') {
        if (change.question.chatId === target.chatId)
          setQuestions([
            ...questions.filter(
              (each) => each.requestId !== change.question.requestId,
            ),
            toQuestionState(change.question),
          ]);
        continue;
      }
      if (change.type === 'pending_question.removed') {
        if (change.chatId === target.chatId)
          setQuestions(
            questions.filter((each) => each.requestId !== change.requestId),
          );
        continue;
      }
      if (
        change.type === 'agent_tasks.replaced' ||
        change.type === 'agent_work.changed'
      )
        continue;
      if (!('chatId' in change) || change.chatId !== target.chatId) continue;
      switch (change.type) {
        case 'message.upserted': {
          upsert(change.message);
          const { id, role, meter, parentToolUseId } = change.message;
          if (
            role === 'assistant' &&
            parentToolUseId === undefined &&
            meter !== undefined &&
            !metered.has(id)
          ) {
            metered.add(id);
            for (const listener of meterListeners)
              listener({ messageId: id, meter });
          }
          break;
        }
        case 'message.removed':
          raw = raw.filter((each) => messageId(each) !== change.messageId);
          replace = true;
          break;
        case 'messages.replaced':
          transcriptGeneration += 1;
          seedMetered(change.messages);
          raw = [...change.messages];
          replace = true;
          break;
        case 'transcript.updated':
          if (change.reset) {
            loadedOlder = false;
            transcriptGeneration += 1;
            olderBefore = null;
          }
          await readTranscript(current);
          replace = true;
          break;
        case 'runtime.patched': {
          runtimeStatus = change.runtime.status;
          runtimeRevision = batch.data.revision;
          pendingTurnId = null;
          runtimeReports += 1;
          liveSaidIdle = false;
          queuedMessageIds = [...change.runtime.queuedMessageIds];
          if (queueRead !== null || !queueMatches(queuedMessageIds))
            refreshQueue();
          setActiveTurn(
            typeof change.runtime.activeTurnId === 'string'
              ? change.runtime.activeTurnId
              : null,
          );
          if (turnRuns()) turnNews = true;
          break;
        }
        default:
          break;
      }
    }
    if (current !== epoch) return true;
    appliedRevision = batch.data.revision;
    publish(replace);
    reportAgent(agent);
    return true;
  }

  async function pump(
    opened: CoreCoworkStream,
    current: number,
  ): Promise<void> {
    const openedAt = Date.now();
    try {
      for (;;) {
        const next = await opened.next().catch(fromEventStream);
        if (closed || current !== epoch) return;
        if (next.done) break;
        const frame = next.value;
        if (isRecord(frame) && frame.kind === 'item') {
          const before = appliedRevision;
          if (!(await apply(frame.item, current))) {
            break;
          }
          if (appliedRevision > before) reopenBackoffMs = reopenDelayMs;
          continue;
        }
        if (isRecord(frame) && frame.kind === 'end') {
          const error = CanopyErrorPayloadSchema.safeParse(frame.error);
          if (error.success && TERMINAL_KINDS.has(error.data.kind))
            fromEventStream(new CoreCoworkRequestError(error.data));
        }
        break;
      }
    } finally {
      if (Date.now() - openedAt >= REOPEN_MAX_MS)
        quietRereads = { denied: 0, again: 0 };
      void opened.close();
      if (stream === opened) stream = null;
    }
    scheduleReopen(current);
  }

  async function open(): Promise<void> {
    epoch += 1;
    const current = epoch;
    const readStart = Date.now();
    const previous = stream;
    stream = null;
    if (previous !== null) void previous.close();
    try {
      const snapshot = parseSnapshotRead(
        unwrap(
          await invoker.request('core.chat.snapshot.get', snapshotParams()),
        ),
      );
      if (!snapshot.success) throw invalid('chat snapshot');
      if (closed || current !== epoch) return;
      await readTranscript(current);
      if (closed || current !== epoch) return;
      appliedRevision = snapshot.data.revision;
      runtimeRevision = snapshot.data.revision;
      conversation = conversationOf(snapshot.data);
      const runtime = snapshot.data.runtimeByChatId[target.chatId];
      sessionId = snapshot.data.sessionId ?? null;
      runtimeStatus = runtime?.status ?? 'idle';
      setActiveTurn(runtime?.activeTurnId ?? null);
      pendingTurnId = null;
      runtimeReports += 1;
      turnNews = true;
      wholeReads += 1;
      rereadIdle =
        wholeReads > 1 &&
        !turnRuns() &&
        !(chatStore.getState().threads[target.key]?.messages ?? []).some(
          (message) =>
            message.role === 'user' && message.createdAtMs >= readStart,
        );
      liveSaidIdle = false;
      queuedMessageIds = runtime?.queuedMessageIds ?? [];
      setQueue(queueOf(snapshot.data));
      setQuestions(
        (snapshot.data.pendingQuestions ?? [])
          .filter((question) => question.chatId === target.chatId)
          .map(toQuestionState),
      );
      const tasksChanged = setAgentTasks(
        parseAgentTaskRows(snapshot.data.tasks ?? []),
      );
      failed = false;
      publish(true);
      reportAgent({ tasksChanged, reread: true });
      const cursor: CanopyStreamCursor | null =
        snapshot.data.eventsCursor ?? null;
      const opened = await invoker
        .openStream('core.chat.events', {
          scope: {
            projectId: target.workspaceId,
            worktreeId: target.worktreeId,
            ...(target.recipient === true ? { chatId: target.chatId } : {}),
          },
          cursor,
        })
        .catch(fromEventStream);
      if (closed || current !== epoch) {
        void opened.close();
        return;
      }
      stream = opened;
      void pump(opened, current).catch((error: unknown) => {
        if (closed || current !== epoch) return;
        rereadOrFail(error, current);
      });
    } catch (error) {
      if (closed || current !== epoch) return;
      rereadOrFail(error, current);
    }
  }

  async function sendOnce(params: Record<string, unknown>): Promise<unknown> {
    const reply = await invoker.request('core.chat.message.send', params);
    if (reply.ok) return reply.value;
    if (
      !isUnknownKeyedWriteOutcome(reply.error) &&
      reply.error.retry.kind !== 'same_request'
    )
      throw new CoreCoworkRequestError(reply.error);
    const read = await invoker
      .request('core.chat.send.receipt', {
        scope: { ...scope, chatId: target.chatId },
        commandId: params.commandId,
      })
      .catch(() => null);
    const receipt = CoreChatSendReceiptResultSchema.safeParse(
      read?.ok === true ? read.value : undefined,
    );
    if (!receipt.success) throw new CloudChatSendUnknownError();
    if (receipt.data.outcome === 'matched') return receipt.data.receipt;
    if (receipt.data.outcome === 'conflict')
      throw new CloudChatSendRejectedError(
        'This send conflicts with an earlier one.',
      );
    throw new CloudChatSendUnknownError();
  }

  async function send(input: CloudChatSendInput): Promise<void> {
    if (closed) throw new CloudChatSendRejectedError('The chat is closed.');
    const commandId = newId();
    const userMessageId = newId();
    const reportsAtSend = runtimeReports;
    const store = chatStore.getState();
    if (input.optimisticLocalId !== undefined)
      store.bindOptimisticSend(target.key, {
        optimisticLocalId: input.optimisticLocalId,
        userMessageId,
      });
    try {
      const value = await sendOnce({
        scope,
        commandId,
        chatId: target.chatId,
        messageId: userMessageId,
        text: input.text,
        ...(input.attachments && input.attachments.length > 0
          ? {
              attachments: input.attachments.map(({ attachmentId }) => ({
                attachmentId,
              })),
            }
          : {}),
        _meta: { idempotencyKey: commandId },
      });
      const receipt = CoreChatCommandReceiptSchema.safeParse(value);
      if (!receipt.success) throw invalid('send receipt');
      const {
        outcome,
        entityId,
        reason,
        messageId: canonicalId,
      } = receipt.data;
      if (outcome !== 'applied' && outcome !== 'already_applied')
        throw new CloudChatSendRejectedError(
          reason ?? 'The web core did not accept the message.',
        );
      if (entityId !== undefined) {
        startedTurnIds.push(entityId);
        if (!turnRuns() && runtimeReports === reportsAtSend) {
          pendingTurnId = entityId;
          publish(false);
        }
      }
      if (canonicalId !== undefined) {
        sentPrompts.set(canonicalId, { text: input.text, at: Date.now() });
        if (raw.some((each) => messageId(each) === canonicalId)) {
          publish(true);
        } else if (input.optimisticLocalId !== undefined) {
          chatStore.getState().bindOptimisticSend(target.key, {
            optimisticLocalId: input.optimisticLocalId,
            userMessageId: canonicalId,
          });
        }
        if (queuedMessageIds.includes(canonicalId)) publish(false);
      }
    } catch (error) {
      const unknown = error instanceof CloudChatSendUnknownError;
      if (input.optimisticLocalId !== undefined && !unknown)
        chatStore.getState().rollbackOptimisticSend(target.key, {
          localId: input.optimisticLocalId,
        });
      if (!closed)
        chatStore.getState().hydrate(target.key, [], {
          ...statusOptions(),
          error: unknown
            ? error.message
            : error instanceof Error
              ? `Your message wasn't sent: ${error.message}`
              : "Your message wasn't sent.",
        });
      throw error;
    }
  }

  async function stop(): Promise<void> {
    const turnId =
      activeTurnId ??
      pendingTurnId ??
      startedTurnIds[startedTurnIds.length - 1];
    if (turnId === undefined || !turnRuns())
      throw new CloudChatStopUnavailableError();
    unwrap(
      await invoker.request('core.chat.turn.cancel', {
        chatId: target.chatId,
        turnId,
        reason: 'user',
      }),
    );
  }

  async function loadOlder(): Promise<void> {
    const before = olderBefore;
    if (closed || before === null) return;
    const current = epoch;
    const generation = transcriptGeneration;
    const page = CoreChatTranscriptPageResultSchema.safeParse(
      unwrap(
        await invoker.request('core.chat.transcript.page', {
          scope: { ...scope, chatId: target.chatId },
          before,
        }),
      ),
    );
    if (!page.success) throw invalid('transcript page');
    if (
      closed ||
      current !== epoch ||
      generation !== transcriptGeneration ||
      olderBefore !== before
    )
      return;
    seedMetered(page.data.messages);
    const known = new Set(raw.map(messageId));
    raw = [
      ...page.data.messages.filter((each) => !known.has(messageId(each))),
      ...raw,
    ];
    olderBefore =
      page.data.before !== undefined && page.data.before > 0
        ? page.data.before
        : null;
    loadedOlder = true;
    publish(false);
  }

  async function respond(
    requestId: string,
    body: { answers?: Record<string, unknown>; dismissed?: true },
  ): Promise<void> {
    unwrap(
      await invoker.request('core.chat.question.respond', {
        chatId: target.chatId,
        questionId: requestId,
        ...body,
      }),
    );
    setQuestions(questions.filter((each) => each.requestId !== requestId));
  }

  function answerQuestion(
    requestId: string,
    answers: readonly RemoteControlAskUserQuestionAnswer[],
  ): Promise<void> {
    const question = questions.find((each) => each.requestId === requestId);
    const keyed: Record<string, unknown> = {};
    answers.forEach((answer, index) => {
      const id = answer.questionId ?? question?.questions[index]?.id;
      if (id === undefined) return;
      keyed[id] = {
        selectedOptions: [...answer.selectedOptions],
        ...(answer.freeformText === undefined
          ? {}
          : { freeformText: answer.freeformText }),
      };
    });
    return respond(requestId, { answers: keyed });
  }

  function noteAutoRouting(
    promptMessageId: string,
    routing: RemoteControlTurnTimerAutoRoutedModel,
  ): void {
    if (closed) return;
    const timerId = `${promptMessageId}:turn-timer`;
    autoRouting.set(timerId, routing);
    const shown = chatStore
      .getState()
      .threads[target.key]?.messages.find((each) => each.messageId === timerId);
    revisions.set(
      timerId,
      Math.max(
        (revisions.get(timerId) ?? 0) + 1,
        Date.now(),
        shown === undefined ? 0 : messageRevision(shown) + 1,
      ),
    );
    if (wholeReads > 0 && !failed) publish(false);
  }

  function setLive(on: boolean): void {
    if (closed || on === liveWanted) return;
    liveWanted = on;
    if (on) {
      ensureLive();
      return;
    }
    if (liveTimer !== null) clearTimeout(liveTimer);
    liveTimer = null;
    const following = live;
    live = null;
    if (following !== null) void following.close();
    liveReplies.clear();
    if (publishedLive.size > 0) publishLive();
  }

  function close(reason?: 'reset'): void {
    if (closed) return;
    closed = true;
    epoch += 1;
    if (reopenTimer !== null) clearTimeout(reopenTimer);
    reopenTimer = null;
    const open = stream;
    stream = null;
    if (open !== null) void open.close();
    if (liveTimer !== null) clearTimeout(liveTimer);
    liveTimer = null;
    if (holdTimer !== null) clearTimeout(holdTimer);
    holdTimer = null;
    const following = live;
    live = null;
    if (following !== null) void following.close();
    liveReplies.clear();
    setAgentTasks([]);
    agentListeners.clear();
    messageIdListeners.clear();
    queueListeners.clear();
    turnSettledListeners.clear();
    filesChangedListeners.clear();
    meterListeners.clear();
    compactionListeners.clear();
    runningListeners.clear();
    sessionListeners.clear();
    notFoundListeners.clear();
    const store = chatStore.getState();
    const entry = store.threads[target.key];
    if (claim === undefined) {
      store.reset(target.key);
      return;
    }
    const sends = entry?.messages.filter(isOptimisticMessage) ?? [];
    const unraise =
      raisedFrom !== null &&
      sends.length === 0 &&
      entry?.status === 'streaming' &&
      entry.turnActive
        ? raisedFrom
        : {};
    const handBack = {
      ...(claimed ? { replaceMessages: true, transcriptOwner: claim } : {}),
      ...clearNotice(),
      ...unraise,
      ...(reason === 'reset' && reportedRunning
        ? { turnInterrupted: true }
        : {}),
    };
    store.releaseTranscript(target.key, claim);
    if (entry !== undefined && Object.keys(handBack).length > 0)
      store.hydrate(target.key, claimed ? sends : [], handBack);
  }

  void open();
  return {
    target,
    send,
    stop,
    noteAutoRouting,
    loadOlder,
    getQuestions: () => questions,
    subscribeQuestions: (listener) => {
      questionListeners.add(listener);
      return () => {
        questionListeners.delete(listener);
      };
    },
    getAgentTasks: () => agentTasks,
    subscribeAgentWork: (listener) => {
      agentListeners.add(listener);
      return () => {
        agentListeners.delete(listener);
      };
    },
    subscribeTurnSettled: (listener) => {
      turnSettledListeners.add(listener);
      return () => {
        turnSettledListeners.delete(listener);
      };
    },
    subscribeFilesChanged: (listener) => {
      filesChangedListeners.add(listener);
      return () => {
        filesChangedListeners.delete(listener);
      };
    },
    subscribeMeters: (listener) => {
      meterListeners.add(listener);
      return () => {
        meterListeners.delete(listener);
      };
    },
    subscribeCompactionReads: (listener) => {
      compactionListeners.add(listener);
      return () => {
        compactionListeners.delete(listener);
      };
    },
    isTurnRunning: () => reportedRunning,
    getSession: () => session,
    getConversation: freshConversation,
    readConversation: async () => {
      if (closed) return null;
      refreshQueue();
      let pending = queueRead;
      while (pending !== null) {
        await pending;
        pending = queueRead === pending ? null : queueRead;
      }
      return closed ? null : freshConversation();
    },
    subscribeSession: (listener) => {
      sessionListeners.add(listener);
      return () => {
        sessionListeners.delete(listener);
      };
    },
    subscribeNotFound: (listener) => {
      if (notFound) listener();
      notFoundListeners.add(listener);
      return () => {
        notFoundListeners.delete(listener);
      };
    },
    subscribeTurnRunning: (listener) => {
      runningListeners.add(listener);
      return () => {
        runningListeners.delete(listener);
      };
    },
    getMessageIds: () => messageIds,
    subscribeMessageIds: (listener) => {
      messageIdListeners.add(listener);
      return () => {
        messageIdListeners.delete(listener);
      };
    },
    getQueue: () => queue,
    subscribeQueue: (listener) => {
      queueListeners.add(listener);
      return () => {
        queueListeners.delete(listener);
      };
    },
    refreshQueue,
    answerQuestion,
    dismissQuestion: (requestId) => respond(requestId, { dismissed: true }),
    setLive,
    close,
  };
}
