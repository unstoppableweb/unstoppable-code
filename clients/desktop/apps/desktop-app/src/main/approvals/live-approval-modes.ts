import type { ApprovalMode, ApprovalRule } from '@canopy/desktop-shared/types';
import {
  limitAllowRules,
  narrowSessionApprovalRules,
} from '@canopy/desktop-shared/lib/send-approval-narrowing';
import {
  createApprovalRuleRevisions,
  narrowsFileWriteRules,
  type ApprovalRuleRevisions,
  type PreferencesApprovalAuthority,
} from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';

import {
  statedTurnApprovalModes,
  type StatedTurnChat,
} from './stated-daemon-turns';

export { narrowsFileWriteRules, type PreferencesApprovalAuthority };

export const approvalRuleRevisions: ApprovalRuleRevisions =
  createApprovalRuleRevisions();

export const {
  getWorkspaceApprovalRulesRevision,
  trackWorkspaceApprovalRulesSave,
  getWorkspaceApprovalRulesSaveGeneration,
  isWorkspaceApprovalRulesSettled,
  markWorkspaceFileWriteNarrowing,
  markWorkspaceApprovalRulesChanged,
  getGlobalApprovalRulesRevision,
  markGlobalApprovalRulesChanged,
  markPreferencesAuthorityUnconfirmed,
  markPreferencesAuthorityConfirmed,
  trackPreferencesAuthoritySave,
  isGlobalApprovalRulesSettled,
  isFileWriteNarrowingInFlight,
  getGlobalApprovalRulesSaveGeneration,
  readPreferencesApprovalAuthority,
  markApprovalDefaultsChanged,
  getApprovalDefaultsRevision,
  getApprovalSettingsRevision,
  markChatApprovalStateChanged,
  getChatApprovalStateRevision,
  getApprovalAuthorityRevision,
  advanceApprovalAuthorityRevision,
  onApprovalAuthorityRevision,
} = approvalRuleRevisions;

const liveApprovalModeBySession = new Map<string, ApprovalMode>();
const approvalModeOperationsBySession = new Map<string, Promise<void>>();
const pendingApprovalModeBySession = new Map<
  string,
  { generation: number; mode: ApprovalMode }
>();
let pendingApprovalModeGeneration = 0;
const approvalModeRank: Readonly<Record<ApprovalMode, number>> = {
  ask: 0,
  auto: 1,
  'full-access': 2,
};

function approvalModeKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}:${worktreeId}:${chatId}`;
}

export function getLiveApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ApprovalMode | undefined {
  return liveApprovalModeBySession.get(
    approvalModeKey(projectId, worktreeId, chatId),
  );
}

export function setLiveApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
  mode: ApprovalMode,
): void {
  liveApprovalModeBySession.set(
    approvalModeKey(projectId, worktreeId, chatId),
    mode,
  );
  advanceApprovalAuthorityRevision();
}

export function clearLiveApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  liveApprovalModeBySession.delete(
    approvalModeKey(projectId, worktreeId, chatId),
  );
  pendingApprovalModeBySession.delete(
    approvalModeKey(projectId, worktreeId, chatId),
  );
  advanceApprovalAuthorityRevision();
}

export function getPendingApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ApprovalMode | undefined {
  return pendingApprovalModeBySession.get(
    approvalModeKey(projectId, worktreeId, chatId),
  )?.mode;
}

export function beginApprovalModeTransition(
  projectId: string,
  worktreeId: string,
  chatId: string,
  mode: ApprovalMode,
): number {
  const generation = ++pendingApprovalModeGeneration;
  pendingApprovalModeBySession.set(
    approvalModeKey(projectId, worktreeId, chatId),
    { generation, mode },
  );
  advanceApprovalAuthorityRevision();
  return generation;
}

export function isApprovalModeTransitionCurrent(
  projectId: string,
  worktreeId: string,
  chatId: string,
  generation: number,
): boolean {
  return (
    pendingApprovalModeBySession.get(
      approvalModeKey(projectId, worktreeId, chatId),
    )?.generation === generation
  );
}

export function endApprovalModeTransition(
  projectId: string,
  worktreeId: string,
  chatId: string,
  generation: number,
): void {
  const key = approvalModeKey(projectId, worktreeId, chatId);
  if (pendingApprovalModeBySession.get(key)?.generation === generation) {
    pendingApprovalModeBySession.delete(key);
    advanceApprovalAuthorityRevision();
  }
}

export async function withApprovalModeOperation<T>(
  projectId: string,
  worktreeId: string,
  chatId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = approvalModeKey(projectId, worktreeId, chatId);
  const previousOperation =
    approvalModeOperationsBySession.get(key) ?? Promise.resolve();
  let releaseCurrentOperation: (() => void) | undefined;
  const currentOperation = new Promise<void>((resolve) => {
    releaseCurrentOperation = resolve;
  });
  approvalModeOperationsBySession.set(key, currentOperation);

  await previousOperation;
  try {
    return await operation();
  } finally {
    releaseCurrentOperation?.();
    if (approvalModeOperationsBySession.get(key) === currentOperation) {
      approvalModeOperationsBySession.delete(key);
    }
  }
}

export function clampToLiveApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
  requestedMode: ApprovalMode | undefined,
): ApprovalMode | undefined {
  const liveMode = getLiveApprovalMode(projectId, worktreeId, chatId);
  if (liveMode === undefined) {
    return requestedMode;
  }
  if (requestedMode === undefined) {
    return liveMode;
  }
  return approvalModeRank[liveMode] <= approvalModeRank[requestedMode]
    ? liveMode
    : requestedMode;
}

export function boundingApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
  mode: ApprovalMode,
): ApprovalMode {
  const bound =
    clampToLiveApprovalMode(projectId, worktreeId, chatId, mode) ?? mode;
  const pending = getPendingApprovalMode(projectId, worktreeId, chatId);
  return pending !== undefined && isApprovalModeDowngrade(bound, pending)
    ? pending
    : bound;
}

export interface AppliedApproval {
  mode: ApprovalMode | undefined;
  rules: readonly ApprovalRule[] | undefined;
}

type AppliedApprovalReader = (
  projectId: string,
  worktreeId: string,
  chatId: string,
) => AppliedApproval | undefined;

let readAppliedApproval: AppliedApprovalReader = () => undefined;

export function setAppliedApprovalReader(reader: AppliedApprovalReader): void {
  readAppliedApproval = reader;
}

type TerminalApprovalModeReader = (
  projectId: string,
  worktreeId: string,
  chatId: string,
) => ApprovalMode | undefined;

let readTerminalApprovalMode: TerminalApprovalModeReader = () => undefined;

export function setTerminalApprovalModeReader(
  reader: TerminalApprovalModeReader,
): void {
  readTerminalApprovalMode = reader;
}

export function getTerminalApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ApprovalMode | undefined {
  return readTerminalApprovalMode(projectId, worktreeId, chatId);
}

function statedBoundingMode(
  chat: StatedTurnChat,
  mode: ApprovalMode,
): ApprovalMode {
  return statedTurnApprovalModes(chat).reduce(
    (bound, stated) =>
      isApprovalModeDowngrade(bound, stated) ? stated : bound,
    mode,
  );
}

export function callerBoundingApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
  mode: ApprovalMode,
): ApprovalMode {
  const bound = statedBoundingMode(
    { projectId, worktreeId, chatId },
    boundingApprovalMode(projectId, worktreeId, chatId, mode),
  );
  const running = [
    readAppliedApproval(projectId, worktreeId, chatId)?.mode,
    getTerminalApprovalMode(projectId, worktreeId, chatId),
  ];
  return running.reduce<ApprovalMode>(
    (lowest, held) =>
      held !== undefined && isApprovalModeDowngrade(lowest, held)
        ? held
        : lowest,
    bound,
  );
}

export function callerBoundingSessionApprovalRules(
  projectId: string,
  worktreeId: string,
  chatId: string,
  rules: readonly ApprovalRule[],
): readonly ApprovalRule[] {
  const applied = readAppliedApproval(projectId, worktreeId, chatId)?.rules;
  return applied
    ? narrowSessionApprovalRules(limitAllowRules(rules, applied), applied)
    : rules;
}

export function reachableApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
  mode: ApprovalMode,
): ApprovalMode {
  const pending = getPendingApprovalMode(projectId, worktreeId, chatId);
  return pending !== undefined && isApprovalModeDowngrade(pending, mode)
    ? pending
    : mode;
}

export function isApprovalModeDowngrade(
  previousMode: ApprovalMode,
  nextMode: ApprovalMode,
): boolean {
  return approvalModeRank[nextMode] < approvalModeRank[previousMode];
}
