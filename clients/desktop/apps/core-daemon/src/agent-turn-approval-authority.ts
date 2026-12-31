import type { ApprovalRuleRevisions } from '@canopy/core-runtime/node/agent/approvals';
import type {
  CoreChatTurnApprovalAuthority,
  TurnLaunchReferencePort,
} from '@canopy/core-runtime/node/agent/turns';
import {
  AdmittedTurnApprovals,
  type AdmittedTurnApprovalKey,
} from '@canopy/core-runtime/node/agent/turns/admitted-turn-approvals';
import {
  appChatSurfaceOf,
  type WorkerTurnSurface,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  isReservedProjectId,
} from '@canopy/protocol/chat-targets';
import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonParentDelegationPolicy } from './daemon-parent-delegation';

const INDIRECT_POLICY_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  APP_ADVISOR_PROJECT_ID,
]);

export function isDaemonWorktreeScope(
  scope: Pick<WorkerAgentTurnScope, 'workspaceId' | 'worktreeId'>,
): boolean {
  return (
    !INDIRECT_POLICY_PROJECT_IDS.has(scope.workspaceId) &&
    !isReservedProjectId(scope.workspaceId) &&
    scope.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

export type DaemonTurnApprovalRevisions = Pick<
  ApprovalRuleRevisions,
  | 'getApprovalDefaultsRevision'
  | 'getWorkspaceApprovalRulesRevision'
  | 'getWorkspaceApprovalRulesSaveGeneration'
  | 'getGlobalApprovalRulesRevision'
  | 'getGlobalApprovalRulesSaveGeneration'
>;

export function daemonTurnSurfaceOf(
  scope: Pick<WorkerAgentTurnScope, 'workspaceId' | 'worktreeId'>,
): WorkerTurnSurface | null {
  return (
    appChatSurfaceOf(scope) ??
    (isDaemonWorktreeScope(scope) ? 'worktree' : null)
  );
}

export interface DaemonTurnApprovalAdmission {
  readonly mode: WorkerAgentTurnLaunch['approval']['mode'];
  readonly policyRevision: number;
  readonly revisionKey: string;
}

export interface DaemonChatTurnApprovalAuthority extends CoreChatTurnApprovalAuthority<DaemonTurnApprovalAdmission> {
  readonly onStaleLaunch: 'refuse';
  revision(scope: WorkerAgentTurnScope): number | null;
  revisionKey(scope: WorkerAgentTurnScope): string | null;
  admit(params: WorkerAgentTurnRunParams): boolean;
  parentDelegation?: DaemonParentDelegationPolicy;
  isAdmitted(
    admissionId: string,
    key: AdmittedTurnApprovalKey,
    policyRevision: number,
  ): boolean;
}

export interface DaemonChatTurnApprovalAuthorityOptions {
  readonly revisions: DaemonTurnApprovalRevisions;
  readonly chatStateRevision?: (scope: WorkerAgentTurnScope) => number | null;
  readonly parentDelegation?: DaemonParentDelegationPolicy;
}

export function createDaemonChatTurnApprovalAuthority(
  options: DaemonChatTurnApprovalAuthorityOptions,
): DaemonChatTurnApprovalAuthority {
  const { revisions } = options;
  const admitted = new AdmittedTurnApprovals<DaemonTurnApprovalAdmission>();
  const counters = (scope: WorkerAgentTurnScope): readonly number[] | null => {
    if (daemonTurnSurfaceOf(scope) === null) return null;
    const chatState = options.chatStateRevision?.(scope) ?? null;
    if (chatState === null || !Number.isSafeInteger(chatState)) return null;
    const workspaceId = scope.workspaceId;
    return [
      revisions.getApprovalDefaultsRevision(),
      chatState,
      revisions.getWorkspaceApprovalRulesRevision(workspaceId),
      revisions.getWorkspaceApprovalRulesSaveGeneration(workspaceId),
      revisions.getGlobalApprovalRulesRevision(),
      revisions.getGlobalApprovalRulesSaveGeneration(),
    ];
  };
  const revision = (scope: WorkerAgentTurnScope): number | null => {
    const each = counters(scope);
    if (!each) return null;
    const sum = each.reduce((total, count) => total + count, 0);
    return Number.isSafeInteger(sum) ? sum : null;
  };
  const revisionKey = (scope: WorkerAgentTurnScope): string | null => {
    const each = counters(scope);
    return each?.every((count) => Number.isSafeInteger(count))
      ? each.join(':')
      : null;
  };
  return {
    currentRevision: (scope) => revision(scope) ?? Number.NaN,
    admitted,
    onStaleLaunch: 'refuse',
    revision,
    revisionKey,
    ...(options.parentDelegation && {
      parentDelegation: options.parentDelegation,
    }),
    admit: (params) => {
      const approval = params.launch?.approval;
      const current = revision(params.scope);
      const key = revisionKey(params.scope);
      if (
        !approval ||
        current === null ||
        key === null ||
        current !== approval.policyRevision
      )
        return false;
      return admitted.add(
        approval.admissionId,
        { turnRunId: params.turnRunId, scope: params.scope },
        current,
        { mode: approval.mode, policyRevision: current, revisionKey: key },
      );
    },
    isAdmitted: (admissionId, key, policyRevision) => {
      const admission = admitted.read(admissionId, key);
      const current = revisionKey(key.scope);
      return (
        admission !== null &&
        current !== null &&
        admission.policyRevision === policyRevision &&
        admission.revisionKey === current &&
        revision(key.scope) === policyRevision
      );
    },
  };
}

export function createDaemonTurnLaunchReferences(
  authority: DaemonChatTurnApprovalAuthority,
  boundCwdRootId: string,
): TurnLaunchReferencePort {
  return {
    readClaudeCapabilities: () => null,
    hasRoot: (cwdRootId) => cwdRootId === boundCwdRootId,
    hasAdmission: (admissionId, key, policyRevision) =>
      authority.isAdmitted(admissionId, key, policyRevision),
    servesRoute: () => false,
  };
}
