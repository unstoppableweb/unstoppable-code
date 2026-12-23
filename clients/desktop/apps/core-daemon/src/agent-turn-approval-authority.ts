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

/*
 * The daemon's chat turn approval-admission authority (CAN-9909 8-C AQ-5a).
 * It decides only whether a launch's approval revision is current and keeps
 * the admission by id; it never evaluates a tool ask, opens an approval
 * client or reads a broker. A launch whose revision moved, or whose revision
 * the daemon cannot know, is refused: never dispatched without its launch.
 */

const INDIRECT_POLICY_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  APP_ADVISOR_PROJECT_ID,
]);

/**
 * An ordinary project worktree: the only surface a daemon launch serves.
 * Sentinel, Bot, app-scope and cowork-home chats take their policy and
 * surface from somewhere the daemon does not resolve, so they are not.
 */
export function isDaemonWorktreeScope(scope: WorkerAgentTurnScope): boolean {
  return (
    !INDIRECT_POLICY_PROJECT_IDS.has(scope.workspaceId) &&
    !isReservedProjectId(scope.workspaceId) &&
    scope.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

/** The rule-tier half of the revision; the daemon's approval rules own it. */
export type DaemonTurnApprovalRevisions = Pick<
  ApprovalRuleRevisions,
  | 'getApprovalDefaultsRevision'
  | 'getWorkspaceApprovalRulesRevision'
  | 'getWorkspaceApprovalRulesSaveGeneration'
  | 'getGlobalApprovalRulesRevision'
  | 'getGlobalApprovalRulesSaveGeneration'
>;

/** What the daemon admits a launch with: no rules, only what it checked. */
export interface DaemonTurnApprovalAdmission {
  readonly mode: WorkerAgentTurnLaunch['approval']['mode'];
  readonly policyRevision: number;
  /** Every counter the revision sums, in order: see `revisionKey`. */
  readonly revisionKey: string;
}

export interface DaemonChatTurnApprovalAuthority extends CoreChatTurnApprovalAuthority<DaemonTurnApprovalAdmission> {
  readonly onStaleLaunch: 'refuse';
  /**
   * The chat's revision as the wire carries it (the sum main mints an
   * intent with), or null when any part of it is unknown.
   */
  revision(scope: WorkerAgentTurnScope): number | null;
  /**
   * The same counters as a composite key, or null when any is unknown. Two
   * policies can sum alike (a save generation that resets, rules recreated
   * after a delete), so an admission holds this key, not the sum.
   */
  revisionKey(scope: WorkerAgentTurnScope): string | null;
  /** Records the launch's admission; false when stale, unknown or taken. */
  admit(params: WorkerAgentTurnRunParams): boolean;
  /**
   * CAN-9909 B5a: a Codex parent's managed delegation, as the daemon's own
   * preferences and approval rules allow it; null delegates nothing.
   */
  parentDelegation?: DaemonParentDelegationPolicy;
  /**
   * Whether this turn holds the admission at this revision, and not one
   * counter moved since it was admitted.
   */
  isAdmitted(
    admissionId: string,
    key: AdmittedTurnApprovalKey,
    policyRevision: number,
  ): boolean;
}

export interface DaemonChatTurnApprovalAuthorityOptions {
  readonly revisions: DaemonTurnApprovalRevisions;
  /**
   * From the same tracker as the daemon repository's approval mutations.
   * Without a known chat revision every launch is refused as stale.
   */
  readonly chatStateRevision?: (scope: WorkerAgentTurnScope) => number | null;
  /**
   * CAN-9909 B5a: the daemon's delegation policy for Codex parents. Absent,
   * no launch delegates.
   */
  readonly parentDelegation?: DaemonParentDelegationPolicy;
}

export function createDaemonChatTurnApprovalAuthority(
  options: DaemonChatTurnApprovalAuthorityOptions,
): DaemonChatTurnApprovalAuthority {
  const { revisions } = options;
  const admitted = new AdmittedTurnApprovals<DaemonTurnApprovalAdmission>();
  /** The six counters in a fixed order; null when any is unknown. */
  const counters = (scope: WorkerAgentTurnScope): readonly number[] | null => {
    if (!isDaemonWorktreeScope(scope)) return null;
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
    // NaN equals no admitted revision, so the core reads unknown as stale.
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

/**
 * The daemon's launch reference port for one claimed attempt: the one root
 * the launch gates bound, admissions at the current revision only, no
 * billing route, and no Claude capability snapshot (so a Claude launch is
 * refused `capability_unavailable`).
 */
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
