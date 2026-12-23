import {
  SENTINEL_CHAT_PROJECT_IDS,
  toPortableApprovalRule,
} from '@canopy/core-runtime/node/agent/approvals';
import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import type {
  CanopyCallerDescriptor,
  CoreApprovalPendingOpenResult,
  CoreApprovalPendingPresentation,
  CoreApprovalRuleAddParams,
} from '@canopy/protocol/canopy-core';
import {
  CORE_APPROVAL_GRANTS,
  CORE_APPROVAL_PENDING_GRANTS,
  CoreApprovalPendingOpenResultSchema,
} from '@canopy/protocol/canopy-core';
import type { DaemonApprovalRuleTiersReader } from './approvals';

/*
 * What a daemon chat turn's approvals reach in the daemon (CAN-10760 R7a,
 * prototype), composed by daemon.ts. The session that decides
 * (agent-claude-turn-approvals.ts) loads with the Claude turn harness only:
 * it evaluates with desktop-shared's approval engine, which the daemon's base
 * graph must not reach through here (daemon-desktop-shared-closure R2).
 */

/** What `core.approval.pending.open` takes, as the daemon sends it. */
export interface DaemonChatTurnApprovalOpen {
  readonly requestId: string;
  readonly presentation: CoreApprovalPendingPresentation;
  readonly sessionKey: string;
  readonly timeoutMs: number;
  readonly delivery: 'wait';
}

/** The daemon's approval authority as a chat turn reaches it. */
export interface DaemonChatTurnApprovalPort {
  /**
   * The stored rule tiers for a workspace, read in process with their status:
   * `core.approval.rules.list` cannot say that a tier was unreadable, and it
   * leaves out rules it cannot carry. Rejects when it cannot read at all.
   */
  readonly readRules: DaemonApprovalRuleTiersReader;
  /** `core.approval.pending.open` with `wait` delivery. */
  open(
    params: DaemonChatTurnApprovalOpen,
    signal: AbortSignal,
  ): Promise<CoreApprovalPendingOpenResult>;
  /**
   * Stores a rule a person's answer asked for, as `core.approval.rule.add`.
   * Rejects unless it is saved.
   */
  saveRule(
    scope: 'project' | 'global',
    workspaceId: string,
    rule: ApprovalRule,
  ): Promise<void>;
  /**
   * How long a tool use waits for its answers, from its first request.
   * Defaults to DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS.
   */
  readonly promptMs?: number;
}

/** The daemon dispatcher, as far as a chat turn's approvals use it. */
export interface DaemonChatTurnApprovalDispatcher {
  instruction(
    operation: 'core.approval.pending.open',
    params: DaemonChatTurnApprovalOpen,
    options: {
      readonly caller: CanopyCallerDescriptor;
      readonly signal: AbortSignal;
    },
  ): Promise<unknown>;
  /** `core.approval.rule.add`. */
  addRule(
    params: CoreApprovalRuleAddParams,
    options: { readonly caller: CanopyCallerDescriptor },
  ): Promise<unknown>;
}

const CHAT_TURN_APPROVALS_CLIENT = 'daemon-chat-turn-approvals';

/** Whether a pending request comes from the daemon's own chat turns. */
export function isDaemonChatTurnApprovalCaller(
  caller: CanopyCallerDescriptor,
): boolean {
  return (
    caller.interfaceKind === 'daemon' &&
    caller.clientInstanceId === CHAT_TURN_APPROVALS_CLIENT
  );
}

/**
 * The daemon's own caller for chat-turn approvals: it hosts pending requests,
 * and may neither write a rule nor answer a request.
 */
export function daemonChatTurnApprovalCaller(
  authorityId: string,
): CanopyCallerDescriptor {
  return {
    principalId: 'core',
    clientInstanceId: CHAT_TURN_APPROVALS_CLIENT,
    authorityId,
    interfaceKind: 'daemon',
    grants: [CORE_APPROVAL_PENDING_GRANTS.host],
  };
}

/**
 * The caller that stores a rule a person's answer asked for, and nothing
 * else: the broker takes such an answer only from a responder that may write
 * rules itself (daemon-approval-pending-module.ts).
 */
function ruleCaller(authorityId: string): CanopyCallerDescriptor {
  return {
    principalId: 'core',
    clientInstanceId: 'daemon-chat-turn-approval-rules',
    authorityId,
    interfaceKind: 'daemon',
    grants: [CORE_APPROVAL_GRANTS.write],
  };
}

/**
 * The approval port of the daemon's chat turns: every request goes through
 * the daemon's dispatcher, as an interface client's operations do.
 */
export function createDaemonChatTurnApprovalPort(options: {
  readonly readRules: DaemonApprovalRuleTiersReader;
  readonly dispatcher: () => DaemonChatTurnApprovalDispatcher;
  readonly caller: CanopyCallerDescriptor;
  readonly promptMs?: number;
}): DaemonChatTurnApprovalPort {
  const { caller } = options;
  return {
    readRules: options.readRules,
    async open(params, signal) {
      return CoreApprovalPendingOpenResultSchema.parse(
        await options
          .dispatcher()
          .instruction('core.approval.pending.open', params, {
            caller,
            signal,
          }),
      );
    },
    async saveRule(scope, workspaceId, rule) {
      const add = {
        rule: toPortableApprovalRule(rule),
        _meta: { idempotencyKey: rule.id },
      };
      // Such a chat's project rules live in another workspace.
      if (scope === 'project' && SENTINEL_CHAT_PROJECT_IDS.has(workspaceId))
        throw new Error('This chat has no project of its own to save to.');
      await options
        .dispatcher()
        .addRule(
          scope === 'project'
            ? { scope, workspaceId, ...add }
            : { scope, ...add },
          { caller: ruleCaller(caller.authorityId) },
        );
    },
    ...(options.promptMs !== undefined && { promptMs: options.promptMs }),
  };
}
