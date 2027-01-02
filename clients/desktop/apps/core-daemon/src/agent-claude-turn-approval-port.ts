import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import {
  SENTINEL_CHAT_PROJECT_IDS,
  toPortableApprovalRule,
} from '@canopy/core-runtime/node/agent/approvals';
import {
  turnSessionApprovalRules,
  type ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type {
  CanopyCallerDescriptor,
  CoreApprovalPendingOpenResult,
  CoreApprovalPendingPresentation,
  CoreApprovalRuleAddParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import {
  CORE_APPROVAL_GRANTS,
  CORE_APPROVAL_PENDING_GRANTS,
  CoreApprovalPendingOpenResultSchema,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { readableSessionRules } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ApprovalSafetyNotice } from '@canopy/core-runtime/node/agent/approvals/safety-notice';
import type { DaemonApprovalRuleTiersReader } from './approvals';
import {
  daemonSecretHiding,
  type DaemonSecretHiding,
} from './agent-secret-turn-guard';
import type { DaemonTurnSettingsValues } from './agent-turn-settings-secrets';
import { holdsOnlyScopedInputs } from './agent-claude-scoped-runs';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import {
  saveChatSessionRule,
  type ChatSessionRuleTarget,
} from './chat-session-rules';
import type { DaemonChatTurnAudit } from './chat-turn-run-audit';

export interface DaemonChatTurnApprovalOpen {
  readonly requestId: string;
  readonly presentation: CoreApprovalPendingPresentation;
  readonly sessionKey: string;
  readonly timeoutMs: number | null;
  readonly delivery: 'wait';
  readonly desktopOnly?: boolean;
}

export interface DaemonChatTurnChatRules {
  read(chat: ChatSessionRuleTarget): Promise<readonly ApprovalRule[]>;
  save(chat: ChatSessionRuleTarget, rule: ApprovalRule): Promise<void>;
}

type DaemonTurnPersonReader = (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<boolean>;

type DaemonTurnScheduleReader = (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<boolean>;

export type SaveDaemonSafetyNotice = (
  chat: ChatSessionRuleTarget,
  notice: ApprovalSafetyNotice,
) => Promise<void>;

export interface DaemonChatTurnApprovalPort {
  readonly readRules: DaemonApprovalRuleTiersReader;
  open(
    params: DaemonChatTurnApprovalOpen,
    signal: AbortSignal,
  ): Promise<CoreApprovalPendingOpenResult>;
  saveRule(
    scope: 'project' | 'global',
    workspaceId: string,
    rule: ApprovalRule,
  ): Promise<void>;
  readonly chatRules?: DaemonChatTurnChatRules;
  readonly saveSafetyNotice?: SaveDaemonSafetyNotice;
  readonly startedByPerson?: DaemonTurnPersonReader;
  readonly runsSchedule?: DaemonTurnScheduleReader;
  readonly unansweredRuns?: DaemonUnansweredRuns;
  readonly settingsValues?: DaemonTurnSettingsValues;
  readonly promptMs?: number;
}

const UNANSWERED_RUNS_KEPT = 256;

export interface DaemonUnansweredRuns {
  has(turnRunId: string): boolean;
  add(turnRunId: string): void;
}

export function createDaemonUnansweredRuns(): DaemonUnansweredRuns {
  const runs = new Set<string>();
  return {
    has: (turnRunId) => runs.has(turnRunId),
    add(turnRunId) {
      runs.add(turnRunId);
      for (const oldest of runs) {
        if (runs.size <= UNANSWERED_RUNS_KEPT) break;
        runs.delete(oldest);
      }
    },
  };
}

export async function hidingSettingsValues(
  { settingsValues }: Pick<DaemonChatTurnApprovalPort, 'settingsValues'>,
  chat: ChatSessionRuleTarget,
  signal: AbortSignal,
  hide?: DaemonSecretHiding,
): Promise<DaemonSecretHiding | undefined> {
  if (!settingsValues) return hide;
  const hideSaved = hide ?? daemonSecretHiding(undefined, chat);
  try {
    const also = await settingsValues(chat, signal);
    return (value, options) => hideSaved(value, { ...options, also });
  } catch {
    return () => undefined;
  }
}

export interface DaemonChatTurnApprovalDispatcher {
  instruction(
    operation: 'core.approval.pending.open',
    params: DaemonChatTurnApprovalOpen,
    options: {
      readonly caller: CanopyCallerDescriptor;
      readonly signal: AbortSignal;
    },
  ): Promise<unknown>;
  addRule(
    params: CoreApprovalRuleAddParams,
    options: {
      readonly caller: CanopyCallerDescriptor;
      readonly metadata: { readonly idempotencyKey: string };
    },
  ): Promise<unknown>;
}

export async function rulesDenyInFullAccess(
  port: Pick<DaemonChatTurnApprovalPort, 'readRules' | 'chatRules'> | undefined,
  { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
): Promise<boolean> {
  if (isBotProjectId(projectId)) return false;
  if (!port) return true;
  try {
    const [tiers, chat = []] = await Promise.all([
      port.readRules(projectId),
      port.chatRules?.read({ projectId, worktreeId, chatId }),
    ]);
    return (
      tiers.unreadable.length > 0 ||
      [...tiers.project, ...tiers.global, ...chat].some(
        ({ behavior }) => behavior !== 'allow',
      )
    );
  } catch {
    return true;
  }
}

const CHAT_TURN_APPROVALS_CLIENT = 'daemon-chat-turn-approvals';

export function isDaemonChatTurnApprovalCaller(
  caller: CanopyCallerDescriptor,
): boolean {
  return (
    caller.interfaceKind === 'daemon' &&
    caller.clientInstanceId === CHAT_TURN_APPROVALS_CLIENT
  );
}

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

function ruleCaller(authorityId: string): CanopyCallerDescriptor {
  return {
    principalId: 'core',
    clientInstanceId: 'daemon-chat-turn-approval-rules',
    authorityId,
    interfaceKind: 'daemon',
    grants: [CORE_APPROVAL_GRANTS.write],
  };
}

function readRules(
  stored: readonly ApprovalRule[] | undefined,
): readonly ApprovalRule[] {
  const rules = readableSessionRules([...(stored ?? [])]);
  if (!rules) throw new Error("The chat's rules could not be read.");
  return rules;
}

type ChatRulesRepository = Pick<
  ChatStateV2Repository,
  'getState' | 'getTurnLaunchAttempts' | 'transactWith'
>;

export function createDaemonChatTurnChatRules(
  getRepository: () => ChatRulesRepository | undefined,
): DaemonChatTurnChatRules {
  const composed = (): ChatRulesRepository => {
    const repository = getRepository();
    if (!repository) throw new Error('The chat host is not composed.');
    return repository;
  };
  return {
    async read({ projectId, worktreeId, chatId }) {
      const scope = { projectId, worktreeId };
      const { tabsFile } = await runWorkflowScopeHostWork([scope], () =>
        composed().getState(scope, { chatIds: [] }),
      );
      const tab = tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab) throw new Error('The chat was not found.');
      const rules = readRules(tab.sessionApprovalRules);
      return new ChatTurnLaunchAttemptsView(
        await runWorkflowScopeHostWork([scope], () =>
          composed().getTurnLaunchAttempts(scope),
        ),
        0,
      )
        .toLedger()
        .records.filter(
          ({ chatId: chat, state }) =>
            chat === chatId && (state === 'claimed' || state === 'accepted'),
        )
        .reduce<readonly ApprovalRule[]>(
          (held, { agentSessionRules }) =>
            agentSessionRules
              ? turnSessionApprovalRules(
                  held,
                  undefined,
                  readRules(agentSessionRules),
                )
              : held,
          rules,
        );
    },
    async save(chat, rule) {
      const saved = await runWorkflowScopeHostWork([chat], () =>
        saveChatSessionRule(composed(), chat, rule),
      );
      if (saved !== 'saved') throw new Error('The rule was not saved.');
    },
  };
}

export function createDaemonChatTurnApprovalPort(options: {
  readonly readRules: DaemonApprovalRuleTiersReader;
  readonly dispatcher: () => DaemonChatTurnApprovalDispatcher;
  readonly caller: CanopyCallerDescriptor;
  readonly chatRules?: DaemonChatTurnChatRules;
  readonly saveSafetyNotice?: SaveDaemonSafetyNotice;
  readonly startedByPerson?: DaemonTurnPersonReader;
  readonly runsSchedule?: DaemonTurnScheduleReader;
  readonly settingsValues?: DaemonTurnSettingsValues;
  readonly audit?: Pick<DaemonChatTurnAudit, 'wait'>;
  readonly promptMs?: number;
}): DaemonChatTurnApprovalPort {
  const { caller, audit } = options;
  const runOf = ({ sessionKey }: DaemonChatTurnApprovalOpen): string =>
    sessionKey.replace(/^chatTurn:/, '');
  const waiting = (params: DaemonChatTurnApprovalOpen, open: boolean): void => {
    try {
      audit?.wait(runOf(params), params.requestId, open);
    } catch {}
  };
  return {
    readRules: options.readRules,
    unansweredRuns: createDaemonUnansweredRuns(),
    async open(params, signal) {
      waiting(params, true);
      try {
        return CoreApprovalPendingOpenResultSchema.parse(
          await options.dispatcher().instruction(
            'core.approval.pending.open',
            {
              ...params,
              desktopOnly: !(await holdsOnlyScopedInputs(runOf(params))),
            },
            { caller, signal },
          ),
        );
      } finally {
        waiting(params, false);
      }
    },
    async saveRule(scope, workspaceId, rule) {
      const metadata = { idempotencyKey: rule.id };
      const add = { rule: toPortableApprovalRule(rule), _meta: metadata };
      if (scope === 'project' && SENTINEL_CHAT_PROJECT_IDS.has(workspaceId))
        throw new Error('This chat has no project of its own to save to.');
      await options
        .dispatcher()
        .addRule(
          scope === 'project'
            ? { scope, workspaceId, ...add }
            : { scope, ...add },
          { caller: ruleCaller(caller.authorityId), metadata },
        );
    },
    ...(options.chatRules && { chatRules: options.chatRules }),
    ...(options.saveSafetyNotice && {
      saveSafetyNotice: options.saveSafetyNotice,
    }),
    ...(options.startedByPerson && {
      startedByPerson: options.startedByPerson,
    }),
    ...(options.runsSchedule && { runsSchedule: options.runsSchedule }),
    ...(options.settingsValues && { settingsValues: options.settingsValues }),
    ...(options.promptMs !== undefined && { promptMs: options.promptMs }),
  };
}
