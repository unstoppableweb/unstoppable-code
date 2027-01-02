import { randomUUID } from 'node:crypto';
import {
  mintCanopyScopedAccess,
  type CanopyScopedAccess,
  type CanopyScopedItem,
  type CanopyScopedPermit,
} from '@canopy/core-runtime/node';
import { approvalNeedsDesktop } from '@canopy/core-runtime/node/agent/approvals/daemon-approval-pending-module';
import {
  CORE_CHAT_TURN_EVENT_FAMILY,
  CORE_CHAT_TURN_FRAME_EVENT,
} from '@canopy/core-runtime/node/chat/host/turn-frames';
import {
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_STREAM_DEFINITIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CoreChatSnapshotGetResultSchema,
  CoreChatTurnLaunchReceiptSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionResult,
  type CanopyJsonValue,
  type CoreApprovalPendingPresentation,
  type CoreApprovalPendingSettlement,
  type CoreChatEventsItem,
  type CoreChatTranscriptPageResult,
} from '@canopy/protocol/canopy-core';
import {
  isRevokeNoticeId,
  SCOPED_CALLER_FAMILIES as FAMILY,
  type ScopedCallerFamily,
} from './scoped-caller-families';
import {
  isOrdinaryWorktree,
  isUnapprovableWorkspace,
  type ScopedCallerWorktree,
} from './scoped-caller-places';
import { scopedPrincipalId } from './scoped-caller-runs';

export const SCOPED_CALLER_MAX_WORKTREES = 64;
const MAX_OWN_RECEIPTS = 1_024;
const MAX_OWN_TURNS = 1_024;
const MAX_DELIVERED_CARDS = 4_096;

export interface ScopedCallerNarrowing {
  readonly allow: true;
  readonly result?: (result: unknown) => unknown;
  readonly item?: (item: unknown) => CanopyScopedItem | undefined;
  readonly accepts?: (stored: unknown) => boolean;
}

export interface ScopedCallerApproval {
  readonly worktrees: readonly ScopedCallerWorktree[];
  readonly families: readonly ScopedCallerFamily[];
  readonly launchAndRespond?: true;
  readonly browser?: string;
  readonly narrow?: (
    operation: string,
    params: unknown,
  ) => ScopedCallerNarrowing | undefined;
}

export interface ScopedCallerRecord {
  readonly recordId: string;
  readonly access: CanopyScopedAccess;
  revoke(): void;
}

export interface ScopedCallerRegistry {
  approve(approval: ScopedCallerApproval): ScopedCallerRecord;
  find(recordId: string): CanopyScopedAccess | null;
}

const FAMILY_OPERATIONS: Readonly<
  Record<ScopedCallerFamily, readonly string[]>
> = {
  [FAMILY.send]: ['core.chat.message.send'],
  [FAMILY.launch]: ['core.chat.turn.launch'],
  [FAMILY.stop]: ['core.chat.turn.cancel'],
  [FAMILY.answer]: ['core.chat.question.respond'],
  [FAMILY.events]: [
    'core.chat.events',
    'core.events.subscribe',
    'core.events.ack',
  ],
  [FAMILY.history]: ['core.chat.snapshot.get', 'core.chat.transcript.page'],
  [FAMILY.approvalRead]: [
    'core.approval.pending.list',
    'core.approval.pending.events',
  ],
  [FAMILY.approvalRespond]: [
    'core.approval.pending.respond',
    'core.approval.pending.dismiss',
  ],
};

const BASE_OPERATIONS = [
  'core.client.lease.acquire',
  'core.client.lease.renew',
  'core.client.lease.release',
  'core.events.unsubscribe',
];

const EVENT_CHANGES: ReadonlySet<string> = new Set([
  'transcript.updated',
  'tab.metadata_patched',
  'tab.removed',
  'message.upserted',
  'message.removed',
  'pending_question.upserted',
  'pending_question.removed',
  'runtime.patched',
  'chat.initiated',
]);

function chatToReadAgain(
  change: CoreChatEventsItem['changes'][number],
): string | undefined {
  switch (change.type) {
    case 'tab.upserted':
      return change.tab.id;
    case 'archive.upserted':
      return change.archive.chatId;
    case 'archive.removed':
    case 'archive.read_state_changed':
    case 'delegation.card_state_updated':
    case 'messages.replaced':
      return change.chatId;
    default:
      return undefined;
  }
}

const TURN_FAMILIES: ReadonlySet<string> = new Set([
  CORE_CHAT_TURN_EVENT_FAMILY,
  CORE_CHAT_TURN_FRAME_EVENT,
]);

const FRAME_TYPES: ReadonlySet<string> = new Set([
  'assistant',
  'codex',
  'result',
  'stream_event',
  'system',
  'user',
]);
const FRAME_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex']);

function portableFrame(
  payload: Readonly<Record<string, unknown>>,
): Record<string, CanopyJsonValue> {
  const { sequence, data, providerType, turnUserMessageId } = payload;
  const type: unknown =
    typeof data === 'object' && data !== null
      ? Reflect.get(data, 'type')
      : undefined;
  return {
    ...(typeof sequence === 'number' && { sequence }),
    data: {
      type: typeof type === 'string' && FRAME_TYPES.has(type) ? type : 'other',
    },
    ...(typeof providerType === 'string' &&
      FRAME_PROVIDERS.has(providerType) && { providerType }),
    ...(typeof turnUserMessageId === 'string' && { turnUserMessageId }),
  };
}

const SKIP: CanopyScopedItem = { kind: 'skip' };

function hasOnly(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function allNull(value: object | undefined): boolean {
  return (
    value === undefined || Object.values(value).every((each) => each === null)
  );
}

function portableCard(
  presentation: CoreApprovalPendingPresentation,
): CoreApprovalPendingPresentation {
  const card = { ...presentation };
  delete card.suggestedTarget;
  delete card.timerPauseOwnerId;
  return card;
}

function portableSettlement(
  settlement: CoreApprovalPendingSettlement,
): CoreApprovalPendingSettlement {
  switch (settlement.state) {
    case 'allowed':
      return {
        state: 'allowed',
        by: settlement.by,
        secret: null,
        decision: {
          behavior: settlement.decision.behavior,
          scope: settlement.decision.scope,
        },
      };
    case 'denied':
      return {
        state: 'denied',
        by: settlement.by,
        ...(settlement.reason !== undefined && { reason: settlement.reason }),
      };
    case 'cancelled':
    case 'failed':
      return { state: settlement.state, reason: settlement.reason };
    case 'expired':
      return { state: 'expired' };
  }
}

const SNAPSHOT_FIELDS = CoreChatSnapshotGetResultSchema.shape;
const OwnSnapshotSchema = CoreChatSnapshotGetResultSchema.pick({
  workspaceId: true,
  worktreeId: true,
  revision: true,
  eventsCursor: true,
  archives: true,
  runtimeByChatId: true,
  queue: true,
  pendingQuestions: true,
  answeredQuestions: true,
}).extend({
  tabs: SNAPSHOT_FIELDS.tabs.extend({
    items: SNAPSHOT_FIELDS.tabs.shape.items.element
      .omit({ saved: true })
      .array(),
  }),
});

function placesWithout(
  notices: ReadonlySet<string>,
  { messages, messageOrdinals, before = 0 }: CoreChatTranscriptPageResult,
): Record<string, number> | undefined {
  const places =
    notices.size > 0
      ? Object.fromEntries(messages.map(({ id }, at) => [id, before + at]))
      : undefined;
  const known = messageOrdinals ?? places;
  return (
    known &&
    Object.fromEntries(Object.entries(known).filter(([id]) => !notices.has(id)))
  );
}

const ownSummary = (
  summary: CanopyInstructionResult<'core.chat.turn.cancel'>,
): unknown => ({
  chatId: summary.chatId,
  workspaceId: summary.workspaceId,
  worktreeId: summary.worktreeId,
  title: '',
  state: summary.state,
  revision: summary.revision,
  createdAt: summary.createdAt,
  updatedAt: summary.updatedAt,
  ...(summary.attemptStop !== undefined && {
    attemptStop: summary.attemptStop,
  }),
});

const worktreeKey = ({
  workspaceId,
  worktreeId,
}: ScopedCallerWorktree): string => JSON.stringify([workspaceId, worktreeId]);

type Rule = (params: unknown) => CanopyScopedPermit | undefined;

export function remember(
  kept: Set<string>,
  value: string,
  limit: number,
): void {
  kept.delete(value);
  kept.add(value);
  for (const oldest of kept) {
    if (kept.size <= limit) break;
    kept.delete(oldest);
  }
}

interface SeenFrom {
  saw(sequence: number): void;
  allows(cursor: { readonly sequence: number } | null | undefined): boolean;
}

function seenFrom(): SeenFrom {
  let first: number | undefined;
  return {
    saw: (sequence) => {
      first = Math.min(first ?? sequence, sequence);
    },
    allows: (cursor) =>
      cursor === null ||
      cursor === undefined ||
      (first !== undefined && cursor.sequence >= first),
  };
}

function rulesFor(
  worktrees: ReadonlySet<string>,
  families: ReadonlySet<ScopedCallerFamily>,
  approvedAt: number,
): ReadonlyMap<string, Rule> {
  const sinceApproval = (occurredAt: string): boolean =>
    Date.parse(occurredAt) >= approvedAt;
  const inScope = (workspaceId: string, worktreeId: string): boolean =>
    worktrees.has(worktreeKey({ workspaceId, worktreeId }));
  const receipts = new Set<string>();
  const receiptKey = (
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    chatId: string,
    messageId: string,
    receipt: {
      readonly attemptRef: string;
      readonly admissionGeneration: number;
    },
  ): string =>
    JSON.stringify([
      scope.workspaceId,
      scope.worktreeId,
      chatId,
      messageId,
      receipt.attemptRef,
      receipt.admissionGeneration,
    ]);
  const turns = new Set<string>();
  const turnKey = (
    scope: { readonly workspaceId: string; readonly worktreeId?: string },
    chatId: unknown,
    messageId: unknown,
  ): string =>
    JSON.stringify([scope.workspaceId, scope.worktreeId, chatId, messageId]);
  const turnEventsFrom = seenFrom();
  const chatEventsFrom = new Map<string, SeenFrom>();
  const chatEventsAt = (workspaceId: string, worktreeId: string): SeenFrom => {
    const place = worktreeKey({ workspaceId, worktreeId });
    const from = chatEventsFrom.get(place) ?? seenFrom();
    chatEventsFrom.set(place, from);
    return from;
  };

  const send: Rule = (input) => {
    const parsed =
      CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'].params.safeParse(
        input,
      );
    if (!parsed.success) return undefined;
    const params = parsed.data;
    if (
      !hasOnly(params, [
        'scope',
        'commandId',
        'chatId',
        'messageId',
        'text',
        '_meta',
      ]) ||
      !inScope(params.scope.workspaceId, params.scope.worktreeId)
    )
      return undefined;
    return {
      family: FAMILY.send,
      committed: (value) => {
        const minted = CoreChatTurnLaunchReceiptSchema.safeParse(value);
        if (minted.success)
          remember(
            receipts,
            receiptKey(
              params.scope,
              params.chatId,
              params.messageId,
              minted.data,
            ),
            MAX_OWN_RECEIPTS,
          );
      },
      result: (output) => {
        const sent =
          CORE_INSTRUCTION_DEFINITIONS[
            'core.chat.message.send'
          ].result.safeParse(output);
        if (!sent.success) return undefined;
        const { commandId, revision, outcome, reason, launchReceipt } =
          sent.data;
        const key =
          launchReceipt &&
          receiptKey(
            params.scope,
            params.chatId,
            params.messageId,
            launchReceipt,
          );
        return {
          commandId,
          revision,
          outcome,
          ...(reason !== undefined && { reason }),
          entityId: params.chatId,
          messageId: params.messageId,
          ...(launchReceipt &&
            key !== undefined &&
            receipts.has(key) && { launchReceipt }),
        };
      },
    };
  };

  const launch: Rule = (input) => {
    const parsed =
      CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.launch'].params.safeParse(
        input,
      );
    if (!parsed.success) return undefined;
    const { scope, chatId, messageId, receipt, launchRequestId, intent } =
      parsed.data;
    if (
      !hasOnly(parsed.data, [
        'scope',
        'chatId',
        'messageId',
        'receipt',
        'launchRequestId',
        'intent',
        'revision',
        '_meta',
      ]) ||
      !inScope(scope.workspaceId, scope.worktreeId) ||
      !receipts.has(receiptKey(scope, chatId, messageId, receipt)) ||
      /^(queue|retry):|^resume-/i.test(launchRequestId) ||
      !hasOnly(intent, [
        'cwdRootId',
        'model',
        'approval',
        'mode',
        'capabilities',
        'harness',
        'inputMode',
        'resume',
        'reseed',
      ]) ||
      intent.approval.mode !== 'ask' ||
      !allNull(intent.model) ||
      !allNull(intent.mode) ||
      !allNull(intent.capabilities) ||
      !allNull(intent.harness) ||
      (intent.inputMode ?? 'typed') !== 'typed' ||
      intent.resume !== true ||
      intent.reseed === true
    )
      return undefined;
    remember(turns, turnKey(scope, chatId, messageId), MAX_OWN_TURNS);
    return { family: FAMILY.launch };
  };

  const stop: Rule = (input) => {
    const parsed =
      CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'].params.safeParse(
        input,
      );
    if (!parsed.success) return undefined;
    const { attempt, reason } = parsed.data;
    if (
      !hasOnly(parsed.data, ['chatId', 'attempt', 'reason', '_meta']) ||
      attempt === undefined ||
      !hasOnly(attempt, [
        'scope',
        'messageId',
        'eventNamespace',
        'attemptRef',
        'admissionGeneration',
        'turnRunId',
        'stopRequestId',
      ]) ||
      reason !== 'user' ||
      !inScope(attempt.scope.workspaceId, attempt.scope.worktreeId)
    )
      return undefined;
    return {
      family: FAMILY.stop,
      result: (output) => {
        const stopped =
          CORE_INSTRUCTION_DEFINITIONS[
            'core.chat.turn.cancel'
          ].result.safeParse(output);
        return stopped.success ? ownSummary(stopped.data) : undefined;
      },
    };
  };

  const answer: Rule = (input) => {
    const definition =
      CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS['core.chat.question.respond'];
    const parsed = definition.params.safeParse(input);
    if (!parsed.success) return undefined;
    const { scope } = parsed.data;
    if (
      !hasOnly(parsed.data, [
        'scope',
        'chatId',
        'questionId',
        'answers',
        'dismissed',
        'commandId',
        '_meta',
      ]) ||
      !scope ||
      !inScope(scope.workspaceId, scope.worktreeId)
    )
      return undefined;
    return {
      family: FAMILY.answer,
      result: (output) => {
        const settled = definition.result.safeParse(output);
        return settled.success ? ownSummary(settled.data) : undefined;
      },
    };
  };

  const snapshot: Rule = (input) => {
    const parsed =
      CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].params.safeParse(input);
    if (!parsed.success) return undefined;
    const { scope, chatId } = parsed.data;
    const { workspaceId, worktreeId } = scope;
    if (
      chatId === undefined ||
      !hasOnly(parsed.data, ['scope', 'chatId']) ||
      !hasOnly(scope, ['workspaceId', 'worktreeId']) ||
      !inScope(workspaceId, worktreeId)
    )
      return undefined;
    return {
      family: FAMILY.history,
      result: (output) => {
        const read = OwnSnapshotSchema.safeParse(output);
        if (!read.success) return undefined;
        const { data } = read;
        const named = [
          ...data.tabs.items,
          ...data.archives,
          ...data.queue,
          ...(data.pendingQuestions ?? []),
          ...(data.answeredQuestions ?? []),
        ].map((entry) => entry.chatId);
        if (
          data.workspaceId !== workspaceId ||
          data.worktreeId !== worktreeId ||
          [...named, ...Object.keys(data.runtimeByChatId)].some(
            (id) => id !== chatId,
          )
        )
          return undefined;
        if (data.eventsCursor)
          chatEventsAt(workspaceId, worktreeId).saw(data.eventsCursor.sequence);
        return { ...data, tabs: { ...data.tabs, activeTabId: '' } };
      },
    };
  };

  const transcript: Rule = (input) => {
    const definition = CORE_QUERY_DEFINITIONS['core.chat.transcript.page'];
    const parsed = definition.params.safeParse(input);
    if (!parsed.success) return undefined;
    const { scope } = parsed.data;
    if (
      !hasOnly(parsed.data, ['scope', 'before', 'transcriptRevision']) ||
      !hasOnly(scope, ['workspaceId', 'worktreeId', 'chatId']) ||
      !inScope(scope.workspaceId, scope.worktreeId)
    )
      return undefined;
    return {
      family: FAMILY.history,
      result: (output) => {
        const read = definition.result.safeParse(output);
        if (!read.success) return undefined;
        const { messages, view, turns } = read.data;
        if (view !== undefined || turns !== undefined) return undefined;
        const notices = new Set(
          messages
            .filter(({ id, role }) => role === 'system' && isRevokeNoticeId(id))
            .map(({ id }) => id),
        );
        const messageOrdinals = placesWithout(notices, read.data);
        return {
          ...read.data,
          messages: messages.filter(({ id }) => !notices.has(id)),
          ...(messageOrdinals && { messageOrdinals }),
        };
      },
    };
  };

  const chatEvents: Rule = (input) => {
    const parsed =
      CORE_STREAM_DEFINITIONS['core.chat.events'].params.safeParse(input);
    if (!parsed.success) return undefined;
    const { scope, cursor } = parsed.data;
    if (
      !hasOnly(parsed.data, ['scope', 'cursor', 'revision']) ||
      scope === 'all' ||
      !hasOnly(scope, ['projectId', 'worktreeId']) ||
      !inScope(scope.projectId, scope.worktreeId)
    )
      return undefined;
    const from = chatEventsAt(scope.projectId, scope.worktreeId);
    if (!from.allows(cursor)) return undefined;
    return {
      family: FAMILY.events,
      item: (output) => {
        const event =
          CORE_STREAM_DEFINITIONS['core.chat.events'].item.safeParse(output);
        if (
          !event.success ||
          event.data.projectId !== scope.projectId ||
          event.data.worktreeId !== scope.worktreeId
        )
          return undefined;
        if (!sinceApproval(event.data.occurredAt)) return SKIP;
        from.saw(event.data.revision);
        const told = event.data.changes.map((change) => {
          const chatId = chatToReadAgain(change);
          return chatId === undefined
            ? change
            : {
                type: 'transcript.updated' as const,
                chatId,
                transcript: {},
                reset: false,
              };
        });
        const changes = told.filter(
          (change) =>
            EVENT_CHANGES.has(change.type) &&
            !(
              (change.type === 'message.upserted' &&
                change.message.role === 'system' &&
                isRevokeNoticeId(change.message.id)) ||
              (change.type === 'message.removed' &&
                isRevokeNoticeId(change.messageId))
            ),
        );
        return changes.length === 0
          ? SKIP
          : { kind: 'item', item: { ...event.data, changes } };
      },
    };
  };

  const turnEvents: Rule = (input) => {
    const parsed =
      CORE_TRANSPORT_STREAM_DEFINITIONS[
        'core.events.subscribe'
      ].params.safeParse(input);
    if (!parsed.success) return undefined;
    const { families: names, scope, cursor } = parsed.data;
    if (
      !hasOnly(parsed.data, ['families', 'scope', 'cursor', 'maxInFlight']) ||
      !names.every((name) => TURN_FAMILIES.has(name)) ||
      scope?.workspaceId === undefined ||
      scope.worktreeId === undefined ||
      !hasOnly(scope, ['workspaceId', 'worktreeId', 'chatId']) ||
      !inScope(scope.workspaceId, scope.worktreeId) ||
      !turnEventsFrom.allows(cursor)
    )
      return undefined;
    return {
      family: FAMILY.events,
      item: (output) => {
        const event =
          CORE_TRANSPORT_STREAM_DEFINITIONS[
            'core.events.subscribe'
          ].item.safeParse(output);
        if (
          !event.success ||
          !event.data.name.startsWith(`${CORE_CHAT_TURN_EVENT_FAMILY}.`)
        )
          return undefined;
        const { cursor: at, eventId, name, occurredAt, payload } = event.data;
        const { workspaceId, worktreeId, chatId } = event.data.scope;
        if (
          workspaceId === undefined ||
          workspaceId !== scope.workspaceId ||
          worktreeId !== scope.worktreeId
        )
          return undefined;
        turnEventsFrom.saw(at.sequence);
        const own =
          name === CORE_CHAT_TURN_FRAME_EVENT &&
          sinceApproval(occurredAt) &&
          turns.has(
            turnKey(
              { workspaceId, worktreeId },
              chatId,
              payload.turnUserMessageId,
            ),
          );
        return {
          kind: 'item',
          item: {
            cursor: at,
            eventId,
            name: CORE_CHAT_TURN_FRAME_EVENT,
            scope: { workspaceId, worktreeId, ...(own && { chatId }) },
            occurredAt,
            payload: own ? portableFrame(payload) : {},
          },
        };
      },
    };
  };

  const ack: Rule = () => ({ family: FAMILY.events });

  const approvalList: Rule = (input) => {
    const parsed =
      CORE_APPROVAL_PENDING_QUERY_DEFINITIONS[
        'core.approval.pending.list'
      ].params.safeParse(input);
    if (
      !parsed.success ||
      !hasOnly(parsed.data, ['projectId', 'worktreeId', 'chatId']) ||
      parsed.data.projectId === null ||
      parsed.data.worktreeId === null ||
      !inScope(parsed.data.projectId, parsed.data.worktreeId)
    )
      return undefined;
    const { projectId, worktreeId } = parsed.data;
    return {
      family: FAMILY.approvalRead,
      result: (output) => {
        const listed =
          CORE_APPROVAL_PENDING_QUERY_DEFINITIONS[
            'core.approval.pending.list'
          ].result.safeParse(output);
        if (!listed.success) return undefined;
        const { pending } = listed.data;
        if (
          pending.some(
            ({ presentation }) =>
              presentation.projectId !== projectId ||
              presentation.worktreeId !== worktreeId,
          )
        )
          return undefined;
        return {
          pending: pending
            .filter(({ presentation }) => !approvalNeedsDesktop(presentation))
            .map((card) => ({
              ...card,
              presentation: portableCard(card.presentation),
            })),
        };
      },
    };
  };

  const approvalEvents: Rule = (input) => {
    const parsed =
      CORE_APPROVAL_PENDING_STREAM_DEFINITIONS[
        'core.approval.pending.events'
      ].params.safeParse(input);
    if (
      !parsed.success ||
      !hasOnly(parsed.data, ['projectId', 'worktreeId', 'chatId', 'cursor']) ||
      !inScope(parsed.data.projectId, parsed.data.worktreeId)
    )
      return undefined;
    const { projectId, worktreeId } = parsed.data;
    const delivered = new Set<string>();
    return {
      family: FAMILY.approvalRead,
      item: (output) => {
        const parsedItem =
          CORE_APPROVAL_PENDING_STREAM_DEFINITIONS[
            'core.approval.pending.events'
          ].item.safeParse(output);
        if (!parsedItem.success) return undefined;
        const item = parsedItem.data;
        if (item.kind === 'deliver') {
          const { presentation } = item;
          if (
            presentation.projectId !== projectId ||
            presentation.worktreeId !== worktreeId
          )
            return undefined;
          if (approvalNeedsDesktop(presentation)) return SKIP;
          delivered.add(item.requestId);
          for (const oldest of delivered) {
            if (delivered.size <= MAX_DELIVERED_CARDS) break;
            delivered.delete(oldest);
          }
          return {
            kind: 'item',
            item: { ...item, presentation: portableCard(presentation) },
          };
        }
        if (!delivered.has(item.requestId)) return SKIP;
        if (item.kind === 'withdraw') return { kind: 'item', item };
        delivered.delete(item.requestId);
        return {
          kind: 'item',
          item: { ...item, settlement: portableSettlement(item.settlement) },
        };
      },
    };
  };

  const respond: Rule = (input) => {
    const parsed =
      CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
        'core.approval.pending.respond'
      ].params.safeParse(input);
    if (!parsed.success) return undefined;
    const { projectId, worktreeId, decision, policyRevision } = parsed.data;
    if (
      !hasOnly(parsed.data, [
        'requestId',
        'projectId',
        'worktreeId',
        'chatId',
        'decision',
        'policyRevision',
        '_meta',
      ]) ||
      !inScope(projectId, worktreeId) ||
      !hasOnly(decision, ['behavior', 'scope', 'message', 'stopTurn']) ||
      decision.scope !== 'once' ||
      (decision.behavior === 'allow' && policyRevision === null) ||
      (decision.stopTurn === true && !families.has(FAMILY.stop)) ||
      (decision.message !== undefined && !families.has(FAMILY.send))
    )
      return undefined;
    return { family: FAMILY.approvalRespond };
  };

  const dismiss: Rule = (input) => {
    const parsed =
      CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
        'core.approval.pending.dismiss'
      ].params.safeParse(input);
    return parsed.success &&
      hasOnly(parsed.data, [
        'requestId',
        'projectId',
        'worktreeId',
        'chatId',
      ]) &&
      inScope(parsed.data.projectId, parsed.data.worktreeId)
      ? { family: FAMILY.approvalRespond }
      : undefined;
  };

  return new Map<string, Rule>([
    ['core.chat.message.send', send],
    ['core.chat.turn.launch', launch],
    ['core.chat.turn.cancel', stop],
    ['core.chat.question.respond', answer],
    ['core.chat.snapshot.get', snapshot],
    ['core.chat.transcript.page', transcript],
    ['core.chat.events', chatEvents],
    ['core.events.subscribe', turnEvents],
    ['core.events.ack', ack],
    ['core.approval.pending.list', approvalList],
    ['core.approval.pending.events', approvalEvents],
    ['core.approval.pending.respond', respond],
    ['core.approval.pending.dismiss', dismiss],
  ]);
}

export function createScopedCallerRegistry(options: {
  readonly authorityId: string;
  readonly now?: () => number;
}): ScopedCallerRegistry {
  const known: ReadonlySet<string> = new Set(Object.values(FAMILY));
  const live = new Map<string, CanopyScopedAccess>();
  return {
    approve: (approval) => {
      const worktrees = new Set(approval.worktrees.map(worktreeKey));
      const families = new Set(approval.families);
      if (worktrees.size === 0 || worktrees.size > SCOPED_CALLER_MAX_WORKTREES)
        throw new Error('A scoped caller needs 1 to 64 worktrees.');
      if (
        approval.worktrees.some(({ workspaceId }) =>
          isUnapprovableWorkspace(workspaceId),
        )
      )
        throw new Error('This kind of workspace cannot be approved.');
      if (!approval.worktrees.every(isOrdinaryWorktree))
        throw new Error('This kind of worktree cannot be approved.');
      if (
        families.size === 0 ||
        [...families].some((family) => !known.has(family))
      )
        throw new Error('A scoped caller needs known families.');
      if (
        families.has(FAMILY.launch) &&
        families.has(FAMILY.approvalRespond) &&
        approval.launchAndRespond !== true
      )
        throw new Error('Launch and respond together need launchAndRespond.');
      const recordId = randomUUID();
      const grants: CanopyCallerDescriptor['grants'] = ['core.client.manage'];
      const ended = new AbortController();
      const { narrow } = approval;
      const rules = rulesFor(worktrees, families, (options.now ?? Date.now)());
      const access = mintCanopyScopedAccess({
        caller: {
          principalId: scopedPrincipalId(recordId, approval.browser),
          clientInstanceId: `scoped-client:${randomUUID()}`,
          authorityId: options.authorityId,
          interfaceKind: 'http',
          grants,
        },
        operations: new Set([
          ...BASE_OPERATIONS,
          ...[...families].flatMap((family) => FAMILY_OPERATIONS[family]),
        ]),
        families,
        signal: ended.signal,
        admit: (operation, params) => {
          const rule = rules.get(operation);
          if (!rule || !narrow) return rule?.(params);
          const narrowed = narrow(operation, params);
          if (narrowed?.allow !== true) return undefined;
          const permit = rule(params);
          const { accepts, item, result } = narrowed;
          return (
            permit && {
              ...permit,
              ...(accepts && { accepts }),
              ...(item && {
                item: (output): CanopyScopedItem | undefined => {
                  const shown = permit.item
                    ? permit.item(output)
                    : { kind: 'item' as const, item: output };
                  return shown?.kind === 'item' ? item(shown.item) : shown;
                },
              }),
              ...(result && {
                result: (output): unknown => {
                  const shown = permit.result ? permit.result(output) : output;
                  return shown === undefined ? undefined : result(shown);
                },
              }),
            }
          );
        },
      });
      live.set(recordId, access);
      return {
        recordId,
        access,
        revoke: (): void => {
          live.delete(recordId);
          ended.abort();
        },
      };
    },
    find: (recordId) => live.get(recordId) ?? null,
  };
}
