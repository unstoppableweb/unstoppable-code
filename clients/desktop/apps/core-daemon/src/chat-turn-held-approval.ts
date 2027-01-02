import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { readableSessionRules } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import {
  turnSessionApprovalRules,
  type ApprovalRule,
} from '@canopy/protocol/approval-policy';
import {
  CoreChatTurnLaunchIntentSchema,
  type CoreChatTurnLaunchIntent,
  WORKER_AGENT_APPROVAL_MODES,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  parseChatAgentSentInfo,
  readAutoResumeMetadata,
} from '@canopy/protocol/remote-control/shell';
import { isExternalAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  limitsRules,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import {
  isScheduledMessage,
  resumedBy,
  startNoticeId,
  turnStartOf,
  type OutsideAgentInput,
} from './chat-turn-starter';

type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
export type HeldApprovalMode = (typeof WORKER_AGENT_APPROVAL_MODES)[number];

type ChatMessages = ChatTab['messages'];

export function withMessages(tab: ChatTab, more: ChatMessages): ChatTab {
  const loaded = new Set(tab.messages.map(({ id }) => id));
  return {
    ...tab,
    messages: [...more.filter(({ id }) => !loaded.has(id)), ...tab.messages],
  };
}

export async function readMessagesBehind(
  repository: Pick<ChatStateV2Repository, 'getState' | 'hasMessage'>,
  scope: { readonly projectId: string; readonly worktreeId: string },
  tab: ChatTab,
  resumed: readonly string[],
): Promise<ChatMessages> {
  const found: ChatMessages = [];
  const seen = new Set<string>();
  const waiting = [...resumed];
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const messageId of [id, startNoticeId(id)]) {
      if (
        tab.messages.some((message) => message.id === messageId) ||
        !(await repository.hasMessage(scope, tab.id, messageId))
      )
        continue;
      const { tabsFile } = await repository.getState(scope, {
        chatIds: [tab.id],
        messageAnchor: { messageId },
      });
      const saved = tabsFile.tabs
        .find((each) => each.id === tab.id)
        ?.messages.find((message) => message.id === messageId);
      if (saved) found.push(saved);
    }
    const known = withMessages(tab, found);
    const start = turnStartOf(known.messages, id);
    waiting.push(
      ...resumedBy(known, id),
      ...(start === undefined ? [] : [start]),
    );
  }
  return found;
}

export async function unacceptedAgentsBehind(
  repository: Pick<
    ChatStateV2Repository,
    'getState' | 'hasMessage' | 'hasMutation'
  >,
  scope: { readonly projectId: string; readonly worktreeId: string },
  tab: ChatTab,
  resumed: readonly string[],
): Promise<readonly OutsideAgentInput[]> {
  if (resumed.length === 0 || isBotProjectId(scope.projectId)) return [];
  const whole = withMessages(
    tab,
    await readMessagesBehind(repository, scope, tab, resumed),
  );
  const ids = new Set(resumed);
  for (const id of ids) {
    for (const next of resumedBy(whole, id)) ids.add(next);
    const start = turnStartOf(whole.messages, id);
    if (start !== undefined) ids.add(start);
  }
  const found: OutsideAgentInput[] = [];
  for (const id of ids) {
    const agent = whole.messages.find((each) => each.id === id)?.agentSent;
    if (
      agent &&
      isExternalAgentSent(agent) &&
      tab.lastAcceptedUserMessageId !== id &&
      !(await repository.hasMutation(scope, `${tab.id}:${id}:accepted`))
    )
      found.push({ id, connectionId: agent.connectionId });
  }
  return found;
}

function hasUnknownSender(
  tab: ChatTab,
  messageId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
): boolean {
  return (
    !tab.messages.some(({ id }) => id === messageId) &&
    view?.forMessage(tab.id, messageId) === undefined
  );
}

function notTypedByPerson(
  tab: ChatTab,
  messageId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (seen.has(messageId)) return false;
  const message = tab.messages.find(({ id }) => id === messageId);
  const attempt = view?.forMessage(tab.id, messageId);
  if (
    hasUnknownSender(tab, messageId, view) ||
    message?.agentSent !== undefined ||
    message?.userMessageSource === 'agent' ||
    message?.userMessageSource === 'hook' ||
    message?.continuesAutomated === true ||
    attempt?.continuesAutomated === true ||
    attempt?.agentSend !== undefined ||
    attempt?.agentSent !== undefined ||
    attempt?.automationRun === true ||
    isScheduledMessage(tab, messageId)
  )
    return true;
  const next = new Set([...seen, messageId]);
  return resumedBy(tab, messageId).some((resumed) =>
    notTypedByPerson(tab, resumed, view, next),
  );
}

export function heldApprovalMode(
  tab: ChatTab,
  messageId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
  seen: ReadonlySet<string> = new Set(),
): HeldApprovalMode | undefined {
  if (seen.has(messageId) || !notTypedByPerson(tab, messageId, view))
    return undefined;
  const attempt = view?.forMessage(tab.id, messageId);
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(attempt?.intent);
  const own = intent.success
    ? intent.data.approval.mode
    : WORKER_AGENT_APPROVAL_MODES[0];
  const heldWhenSaved = attempt?.continuesAutomated === true;
  if (heldWhenSaved) return own;
  const next = new Set([...seen, messageId]);
  return strictestHeldMode([
    own,
    ...resumedBy(tab, messageId).map((resumed) =>
      heldApprovalMode(tab, resumed, view, next),
    ),
  ]);
}

type HeldRules = readonly ApprovalRule[];

function isReadable(rules: HeldRules): boolean {
  try {
    return readableSessionRules([...rules]) !== undefined;
  } catch {
    return false;
  }
}

export function strictestHeldRules(
  held: readonly (HeldRules | undefined)[],
): HeldRules | undefined {
  const known = held.filter((rules) => rules !== undefined);
  return (
    known.find((rules) => !isReadable(rules)) ??
    known.reduce<HeldRules | undefined>(
      (strictest, rules) =>
        strictest
          ? turnSessionApprovalRules(strictest, undefined, rules)
          : rules,
      undefined,
    )
  );
}

export function heldSessionRules(
  tab: ChatTab,
  messageId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
  seen: ReadonlySet<string> = new Set(),
): HeldRules | undefined {
  if (seen.has(messageId)) return undefined;
  const attempt = view?.forMessage(tab.id, messageId);
  if (attempt?.agentSessionRules) return attempt.agentSessionRules;
  const message = tab.messages.find(({ id }) => id === messageId);
  const sender = parseChatAgentSentInfo(message?.agentSent)?.sender.kind;
  const limited = attempt?.agentSend
    ? limitsRules(attempt.agentSend)
    : sender === 'project' || sender === 'pipeline';
  if (limited || hasUnknownSender(tab, messageId, view)) return [];
  const resumed = resumedBy(tab, messageId);
  const rulesAreLost =
    message?.continuesAutomated === true && !attempt && resumed.length === 0;
  if (rulesAreLost) return [];
  const next = new Set([...seen, messageId]);
  return strictestHeldRules(
    resumed.map((id) => heldSessionRules(tab, id, view, next)),
  );
}

export function strictestHeldMode(
  modes: readonly (HeldApprovalMode | undefined)[],
): HeldApprovalMode | undefined {
  return WORKER_AGENT_APPROVAL_MODES.find((mode) => modes.includes(mode));
}

interface ResumeRequest {
  readonly autoResume?: unknown;
  readonly resumesInterruptedTurn?: unknown;
}

export function namedByResume(
  request: ResumeRequest | undefined,
): string | undefined {
  return readAutoResumeMetadata(request?.autoResume)?.resumesUserMessageId;
}

export interface HeldByResume {
  readonly interrupted?: CoreChatTurnLaunchIntent;
  readonly mode?: HeldApprovalMode;
  readonly rules?: HeldRules;
}

export function resumedByWaiting(
  tab: ChatTab,
  messageId: string,
  request: ResumeRequest | undefined,
): readonly string[] {
  const named = namedByResume(request);
  const linked = new Set([
    ...(named === undefined ? [] : [named]),
    ...resumedBy(tab, messageId),
  ]);
  const latest = tab.messages
    .filter(({ id, role }) => role === 'user' && id !== messageId)
    .pop();
  if (linked.size === 0 && request?.resumesInterruptedTurn && latest)
    linked.add(latest.id);
  return [...linked];
}

export function heldByWaitingResume(
  tab: ChatTab,
  record: ChatTurnLaunchAttemptRecord,
  request: ResumeRequest | undefined,
  view: ChatTurnLaunchAttemptsView,
): HeldByResume {
  if (record.agentSend || record.agentSent) return {};
  const resumed = resumedByWaiting(tab, record.messageId, request);
  const mode = record.continuesAutomated
    ? undefined
    : strictestHeldMode(resumed.map((id) => heldApprovalMode(tab, id, view)));
  const rules = record.agentSessionRules
    ? undefined
    : strictestHeldRules(resumed.map((id) => heldSessionRules(tab, id, view)));
  return { ...(mode && { mode }), ...(rules && { rules }) };
}

type ResumeRecord = Pick<
  ChatTurnLaunchAttemptRecord,
  'chatId' | 'automatic' | 'queueEntryId' | 'intent'
>;

export function keepsInterruptedLimits({
  automatic,
  queueEntryId,
  intent,
}: ResumeRecord): boolean {
  if (!automatic) return false;
  if (queueEntryId !== undefined) return true;
  const billing =
    CoreChatTurnLaunchIntentSchema.safeParse(intent).data?.billing;
  return (
    !billing ||
    (billing.from === 'no_composer' && billing.sender === 'usage-resume')
  );
}

export function interruptedByResume(
  record: ResumeRecord,
  request: ResumeRequest | undefined,
  view: ChatTurnLaunchAttemptsView,
): CoreChatTurnLaunchIntent | 'unreadable' | undefined {
  const named = keepsInterruptedLimits(record) && namedByResume(request);
  const stored = named && view.forMessage(record.chatId, named)?.intent;
  return stored
    ? (CoreChatTurnLaunchIntentSchema.safeParse(stored).data ?? 'unreadable')
    : undefined;
}

export function intentOfResume(
  intent: CoreChatTurnLaunchIntent,
  { interrupted, mode: held }: HeldByResume,
): CoreChatTurnLaunchIntent {
  let resumed = intent;
  if (interrupted) {
    const { approval, capabilities, mode, billing } = interrupted;
    resumed = {
      ...resumed,
      ...(isWiderThan(resumed.approval.mode, approval.mode) && {
        approval: { ...resumed.approval, mode: approval.mode },
      }),
      ...(capabilities?.deferredToolsAllowed !== true && {
        capabilities: { deferredToolsAllowed: false },
      }),
      ...(mode?.planMode && {
        mode: { ...(resumed.mode ?? mode), planMode: true },
      }),
      ...(billing?.from === 'composer' && { billing }),
    };
  }
  return held && isWiderThan(resumed.approval.mode, held)
    ? { ...resumed, approval: { ...resumed.approval, mode: held } }
    : resumed;
}

export function isWiderThan(
  asked: HeldApprovalMode | undefined,
  held: HeldApprovalMode,
): boolean {
  const rank = (mode: HeldApprovalMode): number =>
    WORKER_AGENT_APPROVAL_MODES.indexOf(mode);
  return rank(asked ?? 'full-access') > rank(held);
}
