import {
  FAIL_CLOSED_APPROVAL_MODE,
  type ApprovalMode,
  type ApprovalRule,
  type ChatSendAdmittedApproval,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  narrowApprovalMode,
  turnSessionApprovalRules,
} from '@canopy/desktop-shared/lib/send-approval-narrowing';
import { isDisconnectedChatRead } from '../agent-runs/background-service-refusal';
import { boundingApprovalMode } from '../approvals/live-approval-modes';
import { noteSessionRulesRead } from '../approvals/unread-session-rules';
import {
  getApprovalSettingsRevision,
  getChatApprovalStateRevision,
} from '../approvals/rule-revisions';
import {
  ChatSendAdmissionRefusedError,
  chatSendAdmissionCheck,
} from '../services/chat-send-admission';
import { resolvePersistedApprovalMode } from './approval-mode-resolution';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';
import { readRepeatingWhileBusy } from '../canopy-runtime/service-overload-repeat';
import { readChatTabsFile } from './chat-tabs-reader';
import { logMainProcessWarn } from './main-process-logging';

export interface ChatTurnApprovalTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: readonly ApprovalRule[];
  admittedApproval?: ChatSendAdmittedApproval;
  autoResume?: ChatSendMessageRequest['autoResume'];
  resumesInterruptedTurn?: boolean;
  runsInCoreDaemon?: true;
}

export interface ChatTurnApprovalAuthority {
  approvalMode: ApprovalMode;
  sessionApprovalRules: ApprovalRule[];
  chatApprovalMode: ApprovalMode;
}

const MISSING_CHAT_REFUSAL = 'The chat for this message could not be found.';

async function readMainChatTab(
  target: ChatTurnApprovalTarget,
): Promise<PersistedChatTab | undefined> {
  const { tabs } = await readChatTabsFile(target.projectId, target.worktreeId, {
    chatIds: [target.chatId],
  });
  return tabs.find((candidate) => candidate.id === target.chatId);
}

async function heldToResumedRules(
  target: ChatTurnApprovalTarget,
): Promise<ChatTurnApprovalTarget> {
  if (
    !target.autoResume &&
    !target.resumesInterruptedTurn &&
    !target.runsInCoreDaemon
  )
    return target;
  try {
    const { readResumedAgentLimits } = await import('./resumed-agent-rules');
    const { approvalMode, sessionApprovalRules } =
      await readResumedAgentLimits(target);
    return {
      ...target,
      ...(approvalMode && {
        approvalMode: narrowApprovalMode(approvalMode, target.approvalMode),
      }),
      ...(sessionApprovalRules && {
        admittedApproval: {
          approvalMode: target.admittedApproval?.approvalMode ?? 'full-access',
          sessionApprovalRules,
        },
      }),
    };
  } catch (error) {
    logMainProcessWarn(
      `[chat-turn] Could not read the rules a resumed turn is held to in ${target.projectId}/${target.worktreeId}/${target.chatId}; the turn asks for everything`,
      error,
    );
    return {
      ...target,
      admittedApproval: {
        approvalMode: FAIL_CLOSED_APPROVAL_MODE,
        sessionApprovalRules: [],
      },
    };
  }
}

export async function resolveChatTurnApprovalAuthority(
  target: ChatTurnApprovalTarget,
  {
    checkAdmission = true,
    preserveDisconnect = false,
    throwUnread = false,
    readTab = readMainChatTab,
  }: {
    checkAdmission?: boolean;
    preserveDisconnect?: boolean;
    throwUnread?: boolean;
    readTab?: (
      target: ChatTurnApprovalTarget,
    ) => Promise<PersistedChatTab | undefined>;
  } = {},
): Promise<ChatTurnApprovalAuthority> {
  let tab: PersistedChatTab | undefined;
  let savedRules: readonly ApprovalRule[] = [];
  let readable = true;
  try {
    tab = await readTab(target);
    savedRules = tab?.sessionApprovalRules ?? [];
  } catch (error) {
    if (preserveDisconnect && isDisconnectedChatRead(error)) throw error;
    if (throwUnread) {
      noteSessionRulesRead(target, false);
      throw error;
    }
    readable = false;
    logMainProcessWarn(
      `[chat-turn] Could not read the approval settings of ${target.projectId}/${target.worktreeId}/${target.chatId}; the turn starts without grants`,
      error,
    );
  }
  if (readTab === readMainChatTab) noteSessionRulesRead(target, readable);
  const check = checkAdmission ? chatSendAdmissionCheck(target) : undefined;
  if (check) {
    const refusal = tab ? check(tab) : MISSING_CHAT_REFUSAL;
    if (refusal !== undefined) throw new ChatSendAdmissionRefusedError(refusal);
  }
  const savedMode = readable
    ? await resolvePersistedApprovalMode(
        target.projectId,
        target.worktreeId,
        tab?.approvalMode,
      )
    : FAIL_CLOSED_APPROVAL_MODE;
  return chatTurnApprovalAuthorityFor(
    await heldToResumedRules(target),
    savedMode,
    savedRules,
  );
}

const COMMITTED_APPROVAL_READER = desktopChatReader('send-approval');

export async function readCommittedApprovalMode(
  {
    projectId,
    worktreeId,
    chatId,
  }: Pick<ChatTurnApprovalTarget, 'projectId' | 'worktreeId' | 'chatId'>,
  { askOnce = false }: { readonly askOnce?: boolean } = {},
): Promise<{ readonly saved: ApprovalMode | undefined } | undefined> {
  const { readChatSnapshot } = await import('./chat-snapshot-reader');
  const read = (): ReturnType<typeof readChatSnapshot> =>
    readChatSnapshot(
      { projectId, worktreeId },
      COMMITTED_APPROVAL_READER,
      chatId,
    );
  const snapshot = await (askOnce ? read() : readRepeatingWhileBusy(read));
  const item = snapshot.tabs.items.find((each) => each.chatId === chatId);
  if (item === undefined) return undefined;
  if (item.settings === undefined)
    throw new Error('The chat snapshot carries no settings.');
  return { saved: item.settings.approvalMode ?? undefined };
}

export async function resolveCommittedChatApprovalMode(
  target: ChatTurnApprovalTarget,
  { askOnce = false }: { readonly askOnce?: boolean } = {},
): Promise<ApprovalMode> {
  let savedMode: ApprovalMode;
  try {
    const committed = await readCommittedApprovalMode(target, { askOnce });
    savedMode = await resolvePersistedApprovalMode(
      target.projectId,
      target.worktreeId,
      committed?.saved,
    );
  } catch (error) {
    logMainProcessWarn(
      `[chat-turn] Could not read the approval settings of ${target.projectId}/${target.worktreeId}/${target.chatId}; the turn starts without grants`,
      error,
    );
    savedMode = FAIL_CLOSED_APPROVAL_MODE;
  }
  return chatTurnApprovalAuthorityFor(target, savedMode, []).chatApprovalMode;
}

export function chatTurnApprovalAuthorityFor(
  target: ChatTurnApprovalTarget,
  savedMode: ApprovalMode,
  savedRules: readonly ApprovalRule[],
): ChatTurnApprovalAuthority {
  const admitted = target.admittedApproval;
  const chatApprovalMode = boundingApprovalMode(
    target.projectId,
    target.worktreeId,
    target.chatId,
    narrowApprovalMode(savedMode, target.approvalMode),
  );
  return {
    approvalMode: narrowApprovalMode(chatApprovalMode, admitted?.approvalMode),
    chatApprovalMode,
    sessionApprovalRules: turnSessionApprovalRules(
      savedRules,
      target.sessionApprovalRules,
      admitted?.sessionApprovalRules,
    ),
  };
}

export interface SteeringApprovalRead {
  defaultMode: ApprovalMode | undefined;
  settingsRevision: number;
  chatRevision: number;
}

export async function readSteeringApproval(
  target: ChatTurnApprovalTarget,
  tab: Pick<PersistedChatTab, 'approvalMode'>,
): Promise<SteeringApprovalRead> {
  const settingsRevision = getApprovalSettingsRevision();
  const chatRevision = getChatApprovalStateRevision(target);
  let defaultMode: ApprovalMode | undefined;
  if (tab.approvalMode === undefined) {
    try {
      defaultMode = await resolvePersistedApprovalMode(
        target.projectId,
        target.worktreeId,
      );
    } catch (error) {
      logMainProcessWarn(
        `[chat-turn] Could not read the default approval mode of ${target.projectId}/${target.worktreeId}/${target.chatId}; the message is not steered`,
        error,
      );
    }
  }
  return { defaultMode, settingsRevision, chatRevision };
}

export function steeringTurnApproval(
  target: ChatTurnApprovalTarget,
  tab: PersistedChatTab,
  read: SteeringApprovalRead,
): ChatTurnApprovalAuthority | undefined {
  if (
    getApprovalSettingsRevision() !== read.settingsRevision ||
    getChatApprovalStateRevision(target) !== read.chatRevision
  )
    return undefined;
  const savedMode = tab.approvalMode ?? read.defaultMode;
  if (savedMode === undefined) return undefined;
  try {
    if (chatSendAdmissionCheck(target)?.(tab) !== undefined) return undefined;
  } catch (error) {
    if (error instanceof ChatSendAdmissionRefusedError) return undefined;
    throw error;
  }
  return chatTurnApprovalAuthorityFor(
    target,
    savedMode,
    tab.sessionApprovalRules ?? [],
  );
}
