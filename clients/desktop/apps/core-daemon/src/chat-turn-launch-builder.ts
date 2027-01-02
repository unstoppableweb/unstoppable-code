import { openClaudeTerminal, showsClaudeTerminal } from './chat-turn-terminal';
import { namesReadableOwner } from './chat-work-context';
import { buildHostAttachmentPrompt } from '@canopy/core-runtime/node/chat/host-attachment-prompt';
import { ARTIFACT_REPUBLISH_RUN_NOTE } from '@canopy/core-runtime/node/agent/artifact-republish-note';
import { buildNativeHistoryReplayPrompt } from '@canopy/core-runtime/node/agent/native-history-replay';
import {
  narrowSessionApprovalRules,
  type ApprovalRule,
} from '@canopy/protocol/approval-policy';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  GOOGLE_RUNS_NO_BOTS,
  keepsNoProviderSession,
  runsBotsInWorker,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { randomUUID } from 'node:crypto';
import { resolveClaudeForkResume } from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import {
  isContinuationHandoff,
  waitingContinuationHandoff,
} from '@canopy/core-runtime/node/chat/state/lib/continuation-handoff';
import { isRootUserTurnBoundary } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import {
  copiedThroughMessage,
  renderOwedHistory,
} from '@canopy/core-runtime/node/chat/owed-history';
import type { RootMigrationNotice } from '@canopy/core-runtime/node/chat/root-migration-notice';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  WORKER_AGENT_APPROVAL_MODES,
  CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION,
  WORKER_AGENT_TURN_LAUNCH_FORMAT,
  WorkerAgentTurnRunParamsSchema,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentHarness,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import {
  parseToolMessageSender,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { parseChatAgentSentInfo } from '@canopy/protocol/remote-control/shell';
import { stableStringify } from '@canopy/protocol/plans';
import { isChatTurnAgentSend } from './chat-host-ports';
import {
  isAdmittedClaudeSession,
  type HostedClaudeRefusal,
} from './agent-claude-turn-admission';
import {
  daemonTurnSurfaceOf,
  type DaemonChatTurnApprovalAuthority,
} from './agent-turn-approval-authority';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptGiven,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { getListedModelContextWindow } from './chat-repository-port';
import {
  hostAttachmentPrompt,
  messageHostAttachments,
} from './chat-host-attachments';
import type { DaemonBotTurnPrompt } from './bots-turn-context';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import {
  instructedPrompt,
  type PendingInstruction,
} from './chat-host-pending-instructions';
import {
  claudeMoveOf,
  type StoredClaudeSession,
} from './chat-turn-claude-session';
import type { DaemonApprovalRuleTiersReader } from './approvals';
import type { DaemonClaudeTurnSetup } from './chat-turn-claude-setup';
import { isOllamaTurn } from './chat-turn-provider';
import {
  isWorkflowAssistantProject,
  workflowAttachmentNames,
} from './chat-host-workflow-scopes';
import type { DaemonWorkflowTurnFiles } from './chat-host-workflow-turn-files';
import { sameChatModel } from './chat-turn-gateway-models';
import {
  TurnAgentRefusedError,
  agentLeftChat,
  agentOnOtherHarness,
  isAgentModelId,
  type DaemonTurnAgents,
  type TurnAgent,
} from './chat-turn-agents';
import { appendAgentInstructions } from '@canopy/protocol/agents';
import { givenBy } from './chat-turn-given';
import {
  isCoworkRoot,
  type DaemonTurnInstructions,
} from './chat-turn-instructions';
import type { DaemonTurnMemory } from './chat-turn-memory';
import {
  readOwedSeed,
  startsWithOwedHistory,
  type OwedSeedRepository,
} from './chat-turn-owed-seed';
import { branchNamingTextOf } from './chat-turn-branch-naming';
import { chatTurnSource, knownNotByPerson } from './chat-turn-source';
import { senderOfMessage } from './agent-message-secrets';
import {
  keepSentNow,
  noteSenderWithoutSecrets,
} from './chat-turn-prompt-facts';
import { coworkMessageGetsSecrets } from './cowork-turn-gaps';
import { isHeldToItsBots, limitsProjectTurns } from './bots-turn-origins';
import {
  chatTurnStarter,
  isAutomationsMessage,
  isResume,
  isScheduledMessage,
  requestStarter,
  turnInputs,
} from './chat-turn-starter';
import { quickLaunchModel, type DaemonQuickTurn } from './chat-turn-quick';
import {
  codexSubagentSettings,
  type ReadCodexSubagentPreferences,
} from './codex-subagent-settings';
import { daemonChildHarness } from './delegated-child-policy';
import {
  canContinueSession,
  carriesOwedHistory,
  chatMovedFrom,
  harnessOf,
  holdsRetrySession,
  matchesPreviousSession,
  sessionHasPrompt,
  leavesRulesUnapplied,
  type ChatTab,
} from './chat-turn-dispatch-match';
import type {
  DaemonChatTurnAttemptKey,
  RetrySettings,
} from './chat-turn-launch';
import { awaitsCodexPlan } from './codex-plan-proposals';

type SharedRefusal = Extract<
  HostedClaudeRefusal,
  'harness' | 'session' | 'surface' | 'owner' | 'plan_mode' | 'attachment'
>;

export type DaemonTurnLaunchBuildRefusal =
  | SharedRefusal
  | 'chat_missing'
  | 'message_missing'
  | 'prompt_unsupported'
  | 'approval_stale'
  | 'host_state_unwired'
  | 'terminal_open'
  | 'launch_invalid'
  | 'fork_history'
  | 'owed_history'
  | 'session_unsaved'
  | 'model_unresolved'
  | 'bot_context'
  | 'agent';

type WaitingInstruction = NonNullable<
  ChatTab['pendingSystemInstructions']
>[number];

export type DaemonTurnLaunchBuild =
  | {
      readonly ok: true;
      readonly params: WorkerAgentTurnRunParams;
      readonly defaultBound?: true;
      readonly autoResume?: true;
      readonly delivers?: readonly WaitingInstruction[];
      readonly given: ChatTurnLaunchAttemptGiven;
      readonly storedSession: StoredClaudeSession;
      readonly startedWith?: string;
      readonly carriesHistory?: true;
      readonly startedByOther?: true;
      readonly withoutSecrets?: true;
      readonly seeded?: true;
      readonly memory?: DaemonTurnMemory;
      readonly movedFolder?: RootMigrationNotice;
      readonly namesBranchFrom?: string;
    }
  | {
      readonly ok: false;
      readonly refusal: DaemonTurnLaunchBuildRefusal;
      readonly unsent?: string;
    };

export interface DaemonTurnLaunchClaim {
  readonly checksQueuedRules?: true;
  readonly denyRules?: readonly ApprovalRule[];
  readonly voiceOnly?: boolean;
  readonly retrySettings?: RetrySettings;
  readonly continuesSession?: string;
  readonly retry?: true;
  readonly automatic?: true;
  readonly automationRun?: true;
  readonly automationGrants?: ChatTurnLaunchAttemptRecord['automationGrants'];
  readonly manualResume?: boolean;
  readonly key: DaemonChatTurnAttemptKey;
  readonly turnRunId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly requiredAccountProxyConnectionId?: string;
  readonly admittedRevision?: number | null;
  readonly readmitted?: true;
  readonly approvalDefault?: (
    scope: WorkerAgentTurnRunParams['scope'],
  ) => Promise<LaunchApprovalMode>;
  readonly liveShareQuote?: string | null;
  readonly hiddenContext?: string | null;
  readonly hiddenContextKind?: string;
  readonly agentSend?: unknown;
  readonly outsideAgent?: ExternalAgentSender;
  readonly pendingInstructions?: readonly PendingInstruction[];
  readonly activePlanInstruction?: (request: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly purpose: 'active-plan';
    readonly planId: string;
    readonly viewedRevisionNumber?: number;
    readonly revisionNumber?: number;
    readonly flush?: false;
    readonly skipEdited?: true;
    readonly signal?: AbortSignal;
  }) => Promise<PendingInstruction | undefined>;
  readonly signal?: AbortSignal;
  readonly setup?: DaemonClaudeTurnSetup;
  readonly quick?: DaemonQuickTurn;
  readonly workflowFiles?: Pick<DaemonWorkflowTurnFiles, 'notice'>;
  readonly turnAgents?: Pick<DaemonTurnAgents, 'ofTurn'>;
  readonly readRules?: DaemonApprovalRuleTiersReader;
  readonly readPreferences?: ReadCodexSubagentPreferences;
  readonly scoped?: true;
  readonly delegateSent?: (messageId: string) => boolean;
}

type PromptBlocks = NonNullable<
  WorkerAgentTurnRunParams['launch']
>['prompt']['blocks'];

const refuse = (refusal: DaemonTurnLaunchBuildRefusal): DaemonTurnLaunchBuild =>
  ({ ok: false, refusal }) as const;

export function daemonTurnLaunchHarness(
  tab: Pick<ChatTab, 'providerType' | 'executionHarness'>,
): WorkerAgentHarness | null {
  return harnessOf(tab as ChatTab, undefined, new Set());
}

type LaunchSession = NonNullable<WorkerAgentTurnRunParams['launch']>['session'];

const FRESH_SESSION: LaunchSession = {
  providerSessionId: null,
  reconstructionSeedId: null,
  fork: null,
};

const LOST_FORK: { session: LaunchSession; snapshot: null } = {
  session: {
    ...FRESH_SESSION,
    fork: {
      forkSession: null,
      resumeAt: null,
      startsFresh: true,
      toolResults: null,
    },
  },
  snapshot: null,
};

function codexHistoryOf(
  tab: ChatTab,
): Pick<LaunchSession, 'reconstructionSeedId' | 'fork'> {
  const { forkedFrom } = tab;
  const reconstructionSeedId = tab.codexReconstructionSeedId ?? null;
  const ranTurn = tab.lastAcceptedUserMessageId !== undefined;
  if (reconstructionSeedId !== null && !ranTurn)
    return { reconstructionSeedId, fork: null };
  if (reconstructionSeedId === null && !forkedFrom && !ranTurn)
    return { reconstructionSeedId: null, fork: null };
  return {
    reconstructionSeedId: null,
    fork: {
      forkSession: true,
      resumeAt:
        reconstructionSeedId === null
          ? (forkedFrom?.atMessageId ?? null)
          : null,
      startsFresh: null,
      toolResults: null,
    },
  };
}

function replacesModel(tab: ChatTab, sent: string | null): boolean {
  return (
    sent !== null && tab.model !== undefined && !sameChatModel(tab.model, sent)
  );
}

function sessionOf(
  tab: ChatTab,
  harness: WorkerAgentHarness,
  choice: Pick<
    CoreChatTurnLaunchIntent,
    'startFresh' | 'model' | 'defaultRoute'
  >,
): { session: LaunchSession; snapshot: string | null } | null {
  if (
    tab.providerSwitchSeedPending === true &&
    !carriesOwedHistory(tab, harness)
  )
    return null;
  if (choice.defaultRoute?.moved === true)
    return { session: FRESH_SESSION, snapshot: null };
  if (tab.staleSessionDetected !== undefined) return null;
  const providerSessionId = tab.sdkSessionId ?? null;
  const startsFresh = choice.startFresh === true;
  if (
    harness === 'codex' &&
    (providerSessionId === null ||
      (startsFresh && replacesModel(tab, choice.model.selectedModelId)))
  )
    return {
      session: { ...FRESH_SESSION, ...codexHistoryOf(tab) },
      snapshot: null,
    };
  if (startsFresh) return { session: FRESH_SESSION, snapshot: null };
  const pendingFork =
    harness === 'claude' && tab.claudeForkSessionOnNextSend === true;
  if (pendingFork && tab.forkedFrom?.resumePointRequired === true) return null;
  const session: LaunchSession = {
    providerSessionId,
    reconstructionSeedId: null,
    fork: !pendingFork
      ? null
      : providerSessionId === null
        ? {
            forkSession: null,
            resumeAt: null,
            startsFresh: true,
            toolResults: null,
          }
        : {
            forkSession: true,
            resumeAt: null,
            startsFresh: null,
            toolResults: null,
          },
  };
  return {
    session,
    snapshot:
      providerSessionId === null
        ? null
        : (tab.globalInstructionsSnapshot ?? null),
  };
}

const REPLAY_MAX_BYTES = 900_000;

export const STOPPED_TURN_CONTINUATION_PROMPT =
  'Continue from where you left off. Do not repeat work that is already complete.';

async function continuedSession(
  key: DaemonChatTurnAttemptKey,
  tab: ChatTab,
  harness: WorkerAgentHarness,
  repository: DaemonTurnLaunchRepository,
  now: ChatTurnLaunchAttemptGiven,
): Promise<
  | {
      session: LaunchSession;
      snapshot: string | null;
      lacks: boolean;
      hasQuotes: boolean;
    }
  | undefined
> {
  if (!canContinueSession(tab, harness)) return undefined;
  const proven = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(key.scope),
    0,
  ).sessionBefore(key);
  if (!proven || !matchesPreviousSession(tab, harness, proven))
    return undefined;
  return {
    session: { ...FRESH_SESSION, providerSessionId: proven.session.id },
    snapshot: tab.globalInstructionsSnapshot ?? null,
    lacks: !sessionHasPrompt(proven, now),
    hasQuotes: (now.quotes ?? []).every((id) =>
      proven.given?.quotes?.includes(id),
    ),
  };
}

export const CLAUDE_FORK_HISTORY_UNAVAILABLE =
  "Couldn't bring this fork's earlier messages along, so your message wasn't sent. Start a new chat.";

export const CLAUDE_SESSION_UNSAVED =
  "Couldn't continue this chat because its Claude session wasn't saved, so your message wasn't sent. Start a new chat.";

export const BOT_CONTEXT_UNREAD =
  "Couldn't get this Bot's instructions from the app, so your message wasn't sent. Make sure the app is open, then send it again.";

const WINDOW_NOTICE_ID = /^msg-\d+-\d+$/;

function endedTurns(
  attempts: unknown,
  chatId: string,
): ChatTurnLaunchAttemptRecord[] {
  return new ChatTurnLaunchAttemptsView(attempts, 0)
    .toLedger()
    .records.filter(
      (record) =>
        record.chatId === chatId &&
        record.state === 'ended' &&
        record.wake === undefined,
    )
    .sort((a, b) => b.admissionGeneration - a.admissionGeneration);
}

function lostItsSession(
  { sdkSessionId }: ChatTab,
  [last]: readonly ChatTurnLaunchAttemptRecord[],
): boolean {
  const unsaved = last?.sessionUnsaved;
  return unsaved !== undefined && unsaved.over === (sdkSessionId ?? null);
}

export function startsOver(
  tab: Pick<
    ChatTab,
    | 'providerType'
    | 'executionHarness'
    | 'model'
    | 'messages'
    | 'unacceptedTurnEnds'
  >,
  messageId: string,
  intent: Pick<CoreChatTurnLaunchIntent, 'startFresh' | 'model'>,
): boolean {
  if (intent.startFresh !== true) return false;
  if (
    tab.providerType !== 'claude' ||
    (tab.executionHarness ?? 'claude') !== 'claude'
  )
    return true;
  const sent = intent.model.selectedModelId;
  if (
    sent !== null &&
    tab.model !== undefined &&
    !sameChatModel(tab.model, sent)
  )
    return false;
  const at = tab.messages.findIndex(({ id }) => id === messageId);
  const earlier = at < 0 ? tab.messages : tab.messages.slice(0, at);
  const lastTurn = earlier
    .map(
      (row) =>
        isRootUserTurnBoundary(row) &&
        tab.unacceptedTurnEnds?.[row.id] === undefined,
    )
    .lastIndexOf(true);
  return !earlier
    .slice(lastTurn + 1)
    .some(
      ({ id, role, blocks }) =>
        role === 'system' &&
        WINDOW_NOTICE_ID.test(id) &&
        blocks.some(({ type }) => type === 'text'),
    );
}

function losesHistoryUnsaid(
  { forkedFrom, sdkSessionId, messages, pendingSystemInstructions }: ChatTab,
  ended: readonly ChatTurnLaunchAttemptRecord[],
): boolean {
  if (
    !forkedFrom ||
    waitingContinuationHandoff({ pendingSystemInstructions }) !== null ||
    forkedFrom.atMessageId === undefined ||
    sdkSessionId !== undefined ||
    forkedFrom.resumePointRequired === true ||
    forkedFrom.modelContext !== undefined ||
    forkedFrom.continuedFromProvider !== undefined ||
    ended.length > 0
  )
    return false;
  const at = messages.findIndex(({ id }) => id === forkedFrom.atMessageId);
  const replied = ({ role }: ChatTab['messages'][number]): boolean =>
    role === 'assistant';
  return at < 0
    ? messages.some(replied)
    : messages.slice(0, at + 1).some(replied) &&
        !messages.slice(at + 1).some(replied);
}

function claudeForkSession(
  tab: ChatTab,
  harness: WorkerAgentHarness,
  startFresh: boolean,
  ended: readonly ChatTurnLaunchAttemptRecord[],
):
  | NonNullable<ReturnType<typeof sessionOf>>
  | 'fork_history'
  | 'session_unsaved'
  | undefined {
  if (
    harness !== 'claude' ||
    tab.providerSwitchSeedPending === true ||
    tab.staleSessionDetected !== undefined
  )
    return undefined;
  const { sdkSessionId, forkedFrom } = tab;
  const pendingFork = tab.claudeForkSessionOnNextSend === true;
  const chosen =
    startFresh && !(pendingFork && forkedFrom?.resumePointRequired === true);
  if (!chosen && lostItsSession(tab, ended)) return 'session_unsaved';
  if (!pendingFork)
    return !startFresh && losesHistoryUnsaid(tab, ended)
      ? 'fork_history'
      : undefined;
  if (sdkSessionId === undefined)
    return startFresh ? undefined : 'fork_history';
  if (forkedFrom?.resumePointRequired !== true) return undefined;
  const resume = resolveClaudeForkResume(tab.messages, forkedFrom.atMessageId);
  if (resume === undefined) return 'fork_history';
  const session: LaunchSession = {
    providerSessionId: sdkSessionId,
    reconstructionSeedId: null,
    fork: { forkSession: true, startsFresh: null, ...resume },
  };
  return isAdmittedClaudeSession(session)
    ? { session, snapshot: tab.globalInstructionsSnapshot ?? null }
    : 'fork_history';
}

export function harnessMatches(
  tab: ChatTab,
  named: CoreChatTurnLaunchIntent['harness'],
  movedFrom: ReadonlySet<string>,
): boolean {
  if (named === undefined) return true;
  if (
    named.providerType !== null &&
    named.providerType !== tab.providerType &&
    !movedFrom.has(named.providerType)
  )
    return false;
  return (
    named.executionHarness === null ||
    named.executionHarness === (tab.executionHarness ?? tab.providerType) ||
    movedFrom.has(named.executionHarness)
  );
}

export function agentForIntent(
  tab: ChatTab,
  intent: Pick<CoreChatTurnLaunchIntent, 'defaultRoute' | 'harness'>,
  movedFrom: ReadonlySet<string>,
): WorkerAgentHarness | undefined {
  const harness = harnessOf(tab, intent.defaultRoute, movedFrom);
  const routed = intent.defaultRoute?.provider;
  const onOllama =
    (tab.providerType ?? intent.harness?.providerType) === 'ollama';
  const agentTab = {
    ...tab,
    providerType: tab.providerType ?? (onOllama ? 'ollama' : routed),
    executionHarness: tab.executionHarness ?? (onOllama ? routed : undefined),
  };
  return harness && harnessMatches(agentTab, intent.harness, movedFrom)
    ? harness
    : undefined;
}

export const spokenPrompt = (text: string): string =>
  [CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION, '', text].join('\n');

function withInputMode(
  blocks: PromptBlocks,
  inputMode: CoreChatTurnLaunchIntent['inputMode'],
): PromptBlocks {
  if (inputMode !== 'voice') return blocks;
  const [first, ...rest] = blocks;
  return first?.type === 'text'
    ? [{ type: 'text', text: spokenPrompt(first.text) }, ...rest]
    : [{ type: 'text', text: CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION }, ...blocks];
}

function promptBlocks(
  message: ChatTab['messages'][number],
): PromptBlocks | 'attachment' | 'prompt_unsupported' {
  const blocks: PromptBlocks = [];
  for (const block of message.blocks) {
    if (block.type === 'file_references') continue;
    if (block.type !== 'text') return 'attachment';
    if (
      block.textRef !== undefined ||
      block.steering !== undefined ||
      block.asyncQuestion !== undefined ||
      (block.asyncQuestionAnswer !== undefined &&
        block.asyncQuestionAnswer.startsTurn !== true)
    )
      return 'prompt_unsupported';
    blocks.push({ type: 'text', text: block.text });
  }
  return blocks;
}

type LaunchApprovalMode = CoreChatTurnLaunchIntent['approval']['mode'];

export function launchApprovalMode(
  sent: LaunchApprovalMode,
  committed: string | undefined,
): LaunchApprovalMode {
  const rank = (mode: string): number =>
    WORKER_AGENT_APPROVAL_MODES.findIndex((value) => value === mode);
  const bound = WORKER_AGENT_APPROVAL_MODES.find((mode) => mode === committed);
  if (bound === undefined) return WORKER_AGENT_APPROVAL_MODES[0];
  return rank(sent) > rank(bound) ? bound : sent;
}

type TranscriptReader = Pick<ChatStateV2Repository, 'consumeTranscript'>;

type DaemonTurnLaunchRepository = Pick<
  ChatStateV2Repository,
  'getState' | 'getTurnLaunchAttempts'
> &
  OwedSeedRepository;

const readsTranscripts = (repository: object): repository is TranscriptReader =>
  'consumeTranscript' in repository;

async function committedApprovalMode(
  claimed: Pick<DaemonTurnLaunchClaim, 'intent' | 'approvalDefault'>,
  tab: ChatTab,
  scope: WorkerAgentTurnRunParams['scope'],
): Promise<string | undefined> {
  if (tab.approvalMode !== undefined) return tab.approvalMode;
  if (claimed.intent.approval.mode === WORKER_AGENT_APPROVAL_MODES[0])
    return WORKER_AGENT_APPROVAL_MODES[0];
  try {
    return await claimed.approvalDefault?.(scope);
  } catch {
    return undefined;
  }
}

const runsWithoutPlanMode = ({
  workspaceId,
}: Pick<WorkerAgentTurnRunParams['scope'], 'workspaceId'>): boolean =>
  isBotProjectId(workspaceId);

export function turnLoadsMoreTools(
  { capabilities }: Pick<CoreChatTurnLaunchIntent, 'capabilities'>,
  chat: unknown,
  projectId?: string,
): boolean {
  if (capabilities?.deferredToolsAllowed !== true) return false;
  if (projectId !== undefined && isBotProjectId(projectId)) return true;
  const saved: unknown =
    typeof chat === 'object' && chat !== null
      ? Reflect.get(chat, 'deferredToolsAllowed')
      : undefined;
  return saved === undefined || saved === true;
}

export async function daemonTurnRunMode(
  claimed: Pick<
    DaemonTurnLaunchClaim,
    | 'intent'
    | 'manualResume'
    | 'retrySettings'
    | 'voiceOnly'
    | 'approvalDefault'
  >,
  tab: ChatTab,
  prompt: {
    readonly inputMode?: string;
    readonly voiceHandoff?: boolean;
  },
  scope: WorkerAgentTurnRunParams['scope'],
): Promise<{
  readonly committed: string | undefined;
  readonly approvalMode: LaunchApprovalMode;
  readonly planMode: boolean;
  readonly voice: boolean;
}> {
  const { intent } = claimed;
  const mode = intent.mode ?? null;
  const voice =
    prompt.voiceHandoff === true ||
    (claimed.voiceOnly === true && prompt.inputMode === 'voice');
  const committed = voice
    ? WORKER_AGENT_APPROVAL_MODES[0]
    : await committedApprovalMode(claimed, tab, scope);
  return {
    voice,
    committed,
    approvalMode: launchApprovalMode(intent.approval.mode, committed),
    planMode:
      !runsWithoutPlanMode(scope) &&
      !isWorkflowAssistantProject(scope.workspaceId) &&
      ((claimed.manualResume === true && tab.planMode === true) ||
        claimed.retrySettings?.planMode === true ||
        (claimed.retrySettings?.agent === 'codex' && tab.planMode === true) ||
        (mode === null ? false : (mode.planMode ?? tab.planMode === true))),
  };
}

function isFromProvenAgent(
  message: ChatTab['messages'][number],
  {
    agentSend,
    outsideAgent,
    key,
  }: Pick<DaemonTurnLaunchClaim, 'agentSend' | 'outsideAgent' | 'key'>,
): boolean {
  if (outsideAgent)
    return stableStringify(message.agentSent) === stableStringify(outsideAgent);
  const sent = parseChatAgentSentInfo(message.agentSent);
  return (
    sent !== undefined &&
    isChatTurnAgentSend(agentSend, key.messageId) &&
    stableStringify(sent.sender) ===
      stableStringify(agentSend.provenance.sender)
  );
}

export async function buildDaemonTurnRunParams(
  claimed: DaemonTurnLaunchClaim,
  repository: DaemonTurnLaunchRepository,
  approvals: Pick<
    DaemonChatTurnApprovalAuthority,
    'revision' | 'revisionKey' | 'parentDelegation'
  > & {
    readonly checkedAt?: (revision: number | null) => void;
  },
  mintAdmissionId: () => string = randomUUID,
  fileRoots?: DaemonChatFileRoots,
): Promise<DaemonTurnLaunchBuild> {
  const { key, intent } = claimed;
  const startedAtMs = Date.now();
  const scope = {
    workspaceId: key.scope.projectId,
    worktreeId: key.scope.worktreeId,
    chatId: key.chatId,
  };
  const standing = (): {
    readonly revision: number | null;
    readonly key: string | null;
  } => ({
    revision: approvals.revision(scope),
    key: approvals.revisionKey(scope),
  });
  let readmission = claimed.readmitted ? standing() : undefined;
  const state = await repository.getState(key.scope, {
    chatIds: [key.chatId],
    messageAnchor: { messageId: key.messageId },
  });
  const tab = state.tabsFile.tabs.find((each) => each.id === key.chatId);
  if (!tab || tab.kind === 'file') return refuse('chat_missing');
  const message = tab.messages.find((each) => each.id === key.messageId);
  if (
    !message ||
    message.role !== 'user' ||
    message.hidden === true ||
    message.cancelled === true
  )
    return refuse('message_missing');
  if (
    message.agentSent !== undefined &&
    !isBotProjectId(scope.workspaceId) &&
    parseToolMessageSender(message.agentSent)?.kind !== 'managed_delegate' &&
    !isFromProvenAgent(message, claimed)
  )
    return refuse('prompt_unsupported');
  const surface = daemonTurnSurfaceOf(scope);
  if (surface === null) return refuse('surface');
  const movedFrom = await chatMovedFrom(repository, key, tab, intent);
  const harness = agentForIntent(tab, intent, movedFrom);
  if (!harness) return refuse('harness');
  const { continuesSession } = claimed;
  if (
    continuesSession !== undefined &&
    ((harness !== 'claude' && harness !== 'codex') ||
      !holdsRetrySession(tab, harness, continuesSession))
  )
    return refuse('session');
  if (
    (harness === 'claude' || harness === 'codex') &&
    showsClaudeTerminal(tab) &&
    openClaudeTerminal(tab)
  )
    return refuse('terminal_open');
  if (surface === 'app_advisor' && harness === 'antigravity')
    return { ok: false, refusal: 'bot_context', unsent: GOOGLE_RUNS_NO_BOTS };
  const moved = intent.defaultRoute?.moved === true;
  const unsaved = keepsNoProviderSession(scope);
  const given = givenBy(message);
  const continued =
    moved || unsaved
      ? undefined
      : await continuedSession(key, tab, harness, repository, given);
  const ended =
    harness === 'claude' && !continued && !moved && !unsaved
      ? endedTurns(await repository.getTurnLaunchAttempts(key.scope), tab.id)
      : [];
  const startFresh = startsOver(tab, key.messageId, intent);
  const carriesHistory = carriesOwedHistory(tab, harness);
  const seeded =
    !carriesHistory && !unsaved && startsWithOwedHistory(tab, moved, harness);
  const planned =
    unsaved || seeded
      ? { session: FRESH_SESSION, snapshot: null }
      : continuesSession !== undefined
        ? {
            session: { ...FRESH_SESSION, providerSessionId: continuesSession },
            snapshot: tab.globalInstructionsSnapshot ?? null,
          }
        : moved
          ? sessionOf(tab, harness, {
              ...intent,
              startFresh: startFresh || undefined,
            })
          : (continued ??
            claudeForkSession(tab, harness, startFresh, ended) ??
            sessionOf(tab, harness, {
              ...intent,
              startFresh: startFresh || undefined,
            }));
  const startsLostFork = planned === 'fork_history';
  const resumed = startsLostFork ? LOST_FORK : planned;
  if (resumed === 'session_unsaved') return refuse(resumed);
  if (resumed === null) return refuse('session');
  const owner = tab.executionContext;
  if (!namesReadableOwner(owner)) return refuse('owner');
  const runMode = await daemonTurnRunMode(claimed, tab, message, scope);
  const { planMode, voice } = runMode;
  let { committed, approvalMode } = runMode;
  const withDenyRules = (chat: ChatTab): ChatTab =>
    claimed.denyRules
      ? {
          ...chat,
          sessionApprovalRules: narrowSessionApprovalRules(
            chat.sessionApprovalRules ?? [],
            claimed.denyRules,
          ),
        }
      : chat;
  const unapplied = (chat: ChatTab): Promise<boolean> =>
    leavesRulesUnapplied(
      withDenyRules(chat),
      harness,
      { approvalMode, planMode },
      {
        projectId: scope.workspaceId,
        model: intent.model.selectedModelId?.trim(),
        scoped: claimed.scoped === true,
        checksQueuedRules: claimed.checksQueuedRules,
      },
      claimed.readRules,
    );
  if (await unapplied(tab)) return refuse('host_state_unwired');
  const mode = intent.mode ?? null;
  if (
    mode === null &&
    ((tab.planMode === true && !runsWithoutPlanMode(scope)) ||
      tab.proposalMode !== undefined)
  )
    return refuse('plan_mode');
  const goesOn =
    continued?.lacks === false || (unsaved && claimed.manualResume === true);
  const parsedBlocks = goesOn
    ? [{ type: 'text' as const, text: STOPPED_TURN_CONTINUATION_PROMPT }]
    : promptBlocks(message);
  if (typeof parsedBlocks === 'string') return refuse(parsedBlocks);
  const files = goesOn ? undefined : messageHostAttachments(message);
  if (files && unsaved) {
    const first = parsedBlocks[0];
    const names = workflowAttachmentNames(files.attachmentPaths);
    if (first?.type !== 'text' || (names.length > 0 && !claimed.workflowFiles))
      return refuse('attachment');
    const notice =
      names.length > 0
        ? await claimed.workflowFiles
            ?.notice(scope.worktreeId, names)
            .catch(() => undefined)
        : '';
    if (notice === undefined) return refuse('attachment');
    const text = buildHostAttachmentPrompt({
      text: first.text,
      fileReferences: files.fileReferences,
    });
    parsedBlocks[0] = {
      type: 'text',
      text: notice ? [text, '', notice].join('\n') : text,
    };
  } else if (files) {
    const first = parsedBlocks[0];
    if (!fileRoots || first?.type !== 'text') return refuse('attachment');
    const text = await hostAttachmentPrompt(
      fileRoots,
      key.scope,
      { ...files, text: first.text },
      { cwdRootId: intent.cwdRootId, requireFiles: claimed.retry === true },
    ).catch(() => undefined);
    if (text === undefined) return refuse('attachment');
    parsedBlocks[0] = { type: 'text', text };
  }
  const said = goesOn
    ? parsedBlocks
    : withInputMode(parsedBlocks, intent.inputMode);
  const [opening, ...others] = said;
  const threadBringsSummary =
    harness === 'codex' && resumed.session.fork !== null;
  const instructions = (claimed.pendingInstructions ?? []).filter(
    (each) => !(threadBringsSummary && isContinuationHandoff(each)),
  );
  if (intent.activePlan) {
    if (
      surface !== 'worktree' ||
      isCoworkRoot(scope.workspaceId, intent.cwdRootId) ||
      opening?.type !== 'text' ||
      !claimed.activePlanInstruction
    )
      return refuse('prompt_unsupported');
    const { planId } = intent.activePlan;
    const implementation = tab.trackedPlanImplementation;
    const approved =
      implementation?.planId === planId &&
      implementation.userMessageId === key.messageId &&
      !implementation.outcome;
    const active = await claimed
      .activePlanInstruction({
        ...key.scope,
        ...intent.activePlan,
        purpose: 'active-plan',
        signal: claimed.signal,
        ...(approved && {
          revisionNumber: implementation.revisionNumber,
          flush: false as const,
          skipEdited: true as const,
        }),
      })
      .catch(() => undefined);
    if (!active) return refuse('prompt_unsupported');
    if (
      !instructions.some(
        ({ id }) => id === `plan-file-location:${planId}` || id === active.id,
      )
    )
      instructions.push(active);
  }
  const instructed =
    instructions.length > 0 && opening?.type === 'text'
      ? [
          {
            type: 'text' as const,
            text: instructedPrompt(instructions, opening.text),
          },
          ...others,
        ]
      : said;
  const named = intent.model.selectedModelId?.trim() || null;
  let agent: TurnAgent | undefined;
  if (named !== null && isAgentModelId(named)) {
    let unsent: string | undefined;
    try {
      agent = await claimed.turnAgents?.ofTurn(key, named, {
        executionContext: tab.executionContext,
        ollamaHarness: tab.executionHarness,
      });
      if (agent && agentLeftChat(agent, harness, tab.providerType))
        unsent = agentOnOtherHarness(agent);
    } catch (error) {
      if (!(error instanceof TurnAgentRefusedError)) throw error;
      unsent = error.payload.message;
    }
    if (unsent !== undefined) return { ok: false, refusal: 'agent', unsent };
    if (!agent) return refuse('harness');
  }
  const model = agent?.model ?? named;
  const copiedThrough = copiedThroughMessage(harness, tab.forkedFrom);
  let history: string | null | undefined = null;
  if (carriesHistory) {
    if (!readsTranscripts(repository)) return refuse('session');
    const contextWindowTokens =
      model === null ? undefined : getListedModelContextWindow(model);
    history = await renderOwedHistory(repository, key.scope, key.chatId, {
      ...(!goesOn && { without: key.messageId }),
      ...(copiedThrough !== undefined && { after: copiedThrough }),
      ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    }).catch(() => undefined);
  }
  const seed =
    seeded || startsLostFork
      ? await readOwedSeed(repository, key, model, copiedThrough)
      : null;
  if (seed === undefined || history === undefined)
    return refuse(startsLostFork ? 'fork_history' : 'owed_history');
  const movedFolder = await claimed.setup?.movedFolder?.({
    scope,
    harness,
    userText: message.blocks
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n\n'),
    createdAt: tab.createdAt,
  });
  const hidden = [
    movedFolder?.text,
    history,
    seed,
    continued ? null : claimed.hiddenContext,
    goesOn || continued?.hasQuotes ? null : claimed.liveShareQuote,
    claimed.automationGrants?.artifactRepublishAutomationId === undefined
      ? null
      : ARTIFACT_REPUBLISH_RUN_NOTE,
  ];
  const { persistent, ...launchModel } = intent.model;
  if (persistent && (harness !== 'codex' || persistent.model !== model))
    return refuse('harness');
  let replay = '';
  if (unsaved) {
    const saved = await repository.getState(key.scope, {
      chatIds: [key.chatId],
      fullTranscript: true,
    });
    replay = buildNativeHistoryReplayPrompt(
      saved.tabsFile.tabs.find(({ id }) => id === key.chatId)?.messages ?? [],
      key.messageId,
      { maxBytes: REPLAY_MAX_BYTES, throughTurn: goesOn },
    );
  }

  const composes =
    harness === 'claude' ||
    harness === 'codex' ||
    harness === 'cursor' ||
    harness === 'copilot' ||
    harness === 'opencode' ||
    harness === 'antigravity'
      ? harness
      : undefined;
  const setup = composes && claimed.setup;
  let bounding: ChatTab = tab;
  let approvalMoved = false;
  let composed: DaemonTurnInstructions | undefined;
  let memory: DaemonTurnMemory | undefined;
  let bot: DaemonBotTurnPrompt | undefined;
  let botRefusal: string | undefined;
  const drop = (
    refusal: DaemonTurnLaunchBuildRefusal,
  ): DaemonTurnLaunchBuild => {
    memory?.settle('turn_aborted');
    return refuse(refusal);
  };
  if (composes && setup && model !== null) {
    const before = readmission ?? standing();
    const admittedAt =
      claimed.admittedRevision !== undefined
        ? claimed.admittedRevision
        : readmission
          ? before.revision
          : intent.approval.policyRevision;
    if (before.revision !== null && before.revision === admittedAt) {
      const { initiationSource, turnSource } = chatTurnSource(message, {
        retry: claimed.retry === true || claimed.automatic === true,
        automationRun: claimed.automationRun === true,
      });
      const { selectedRepoId } = tab;
      const userText = message.blocks
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n\n');
      const resumedSession = resumed.session.providerSessionId;
      if (surface === 'app_advisor') {
        if (composes === 'antigravity' || !runsBotsInWorker(composes))
          return refuse('harness');
        const answer = await setup.bot?.({
          scope,
          messageId: key.messageId,
          harness: composes,
          model,
          providerSessionId: resumedSession,
          startedByPerson: turnSource === 'person',
          userText,
        });
        if (answer && 'refusal' in answer) botRefusal = answer.refusal;
        else bot = answer;
        composed = bot;
      } else
        [composed, memory] = await Promise.all([
          setup.instructions({
            harness: composes,
            scope,
            cwdRootId: intent.cwdRootId,
            model,
            planMode,
            resumed:
              resumedSession !== null &&
              (harness !== 'antigravity' || resumed.snapshot !== null),
            savedGlobalInstructions: resumed.snapshot,
            startedByPerson: turnSource === 'person',
            ...(selectedRepoId !== undefined && { selectedRepoId }),
          }),
          continued || surface !== 'worktree'
            ? undefined
            : setup.memory({
                scope,
                ...(owner !== undefined && { executionContext: owner }),
                messageId: key.messageId,
                userText,
                initiationSource,
                ...(claimed.hiddenContextKind !== undefined && {
                  hiddenContextKind: claimed.hiddenContextKind,
                }),
                startedAtMs,
                ...(selectedRepoId !== undefined && { selectedRepoId }),
              }),
        ]);
      const after = standing();
      approvalMoved =
        after.revision !== before.revision || after.key !== before.key;
      if (readmission || approvalMoved) readmission = after;
      const now = await repository.getState(key.scope, { chatIds: [] });
      const fresh = now.tabsFile.tabs.find((each) => each.id === key.chatId);
      if (!fresh || fresh.kind === 'file') return drop('chat_missing');
      bounding = fresh;
      ({ committed, approvalMode } = await daemonTurnRunMode(
        claimed,
        fresh,
        message,
        scope,
      ));
      if (await unapplied(fresh)) return drop('host_state_unwired');
    }
  }

  if (
    readmission &&
    !WORKER_AGENT_APPROVAL_MODES.some((known) => known === committed)
  )
    return drop('approval_stale');
  const admitted = readmission
    ? readmission.revision
    : claimed.admittedRevision === undefined
      ? intent.approval.policyRevision
      : claimed.admittedRevision;
  const checked = admitted === null ? null : approvals.revision(scope);
  approvals.checkedAt?.(checked);
  if (
    admitted === null ||
    checked !== admitted ||
    (!approvalMoved &&
      claimed.admittedRevision !== undefined &&
      claimed.admittedRevision !== admitted) ||
    (readmission &&
      (readmission.key === null ||
        approvals.revisionKey(scope) !== readmission.key))
  )
    return drop('approval_stale');
  if (model === null) return refuse('model_unresolved');
  if (surface === 'app_advisor' && !bot)
    return {
      ok: false,
      refusal: 'bot_context',
      unsent: botRefusal ?? BOT_CONTEXT_UNREAD,
    };

  const summary =
    harness === 'claude' &&
    !continued &&
    !instructions.some(isContinuationHandoff)
      ? waitingContinuationHandoff(tab)
      : null;
  const delivers =
    summary === null
      ? []
      : (tab.pendingSystemInstructions ?? []).filter(isContinuationHandoff);

  const cowork = isCoworkRoot(scope.workspaceId, intent.cwdRootId);
  const delegation =
    voice || isOllamaTurn({ model }) || cowork
      ? null
      : await parentDelegation(
          approvals,
          harness,
          scope,
          approvalMode,
          withDenyRules(bounding),
        );
  const subagents = await codexSubagentSettings(
    {
      executionHarness: harness,
      surface,
      delegation,
      workspaceId: scope.workspaceId,
      cowork,
    },
    claimed.readPreferences,
  );
  const parsed = WorkerAgentTurnRunParamsSchema.safeParse({
    turnRunId: claimed.turnRunId,
    scope,
    turnId: key.messageId,
    eventNamespace: key.eventNamespace,
    providerId: harness,
    model,
    materializationId: null,
    launch: {
      format: WORKER_AGENT_TURN_LAUNCH_FORMAT,
      cwdRootId: intent.cwdRootId,
      repoId: null,
      surface,
      executionHarness: harness,
      model: {
        ...launchModel,
        ...(!continued && quickLaunchModel(harness, claimed.quick)),
      },
      mode: {
        planMode,
        codexProposalMode:
          harness === 'codex' && mode !== null
            ? planMode && awaitsCodexPlan(bounding)
              ? 'required'
              : (mode.codexProposalMode ?? tab.proposalMode ?? null)
            : null,
      },
      approval: {
        ...intent.approval,
        mode: approvalMode,
        policyRevision: admitted,
        admissionId: mintAdmissionId(),
      },
      session: resumed.session,
      instructions: {
        systemPromptAppend:
          (agent
            ? appendAgentInstructions(
                composed?.systemPromptAppend,
                agent.instructions,
              )
            : composed?.systemPromptAppend) ?? null,
        globalInstructionsBlock: composed?.globalInstructionsBlock ?? null,
        globalInstructionsSnapshot: resumed.snapshot,
      },
      capabilities: {
        applyGlobalPluginDefaults: false,
        deferredToolsAllowed:
          (message.autoResume === undefined ||
            bounding.deferredToolsAllowed !== false) &&
          ((!claimed.manualResume &&
            !isWorkflowAssistantProject(scope.workspaceId)) ||
            tab.deferredToolsAllowed !== false) &&
          claimed.retrySettings?.deferredToolsAllowed !== false &&
          turnLoadsMoreTools(intent, bounding, scope.workspaceId),
        rtkEnabled:
          harness === 'claude' ||
          harness === 'cursor' ||
          harness === 'copilot' ||
          harness === 'opencode'
            ? null
            : false,
      },
      delegation,
      codex: subagents,
      executionContext: owner ?? null,
      billing: {
        routes: [],
        subscriptionOverride: null,
        accountProxy: 'off',
        requiredAccountProxyConnectionId:
          claimed.requiredAccountProxyConnectionId ?? null,
      },
      prompt: {
        messageId: key.messageId,
        blocks: [
          ...(bot?.opening ?? []).map((text) => ({
            type: 'text' as const,
            text,
          })),
          ...(summary === null
            ? []
            : [{ type: 'text' as const, text: summary }]),
          ...(replay ? [{ type: 'text' as const, text: replay }] : []),
          ...[...hidden, memory?.block, bot?.memory].flatMap((text) =>
            text ? [{ type: 'text' as const, text }] : [],
          ),
          ...instructed,
        ],
      },
    },
  });
  if (!parsed.success) return drop('launch_invalid');
  const { providerSessionId, reconstructionSeedId, fork } = resumed.session;
  let withoutSecrets = cowork && !coworkMessageGetsSecrets(tab, key.messageId);
  if (!cowork && limitsProjectTurns(key.scope.projectId)) {
    const attempts = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(key.scope),
      0,
    );
    const sender = await senderOfMessage(
      tab,
      key.messageId,
      key.scope,
      readsTranscripts(repository) ? repository : undefined,
      { retry: claimed.retry === true, attempts },
    );
    if (sender !== 'person') noteSenderWithoutSecrets(given, sender);
    else keepSentNow(given, { ...key.scope, ...key });
    const turnStarter = chatTurnStarter(
      tab,
      key.messageId,
      claimed.delegateSent,
    );
    withoutSecrets =
      isHeldToItsBots(tab, key.messageId, turnStarter) ||
      [...turnInputs(tab, key.messageId)].some((id) => {
        if (
          !(id === key.messageId && claimed.automationRun) &&
          !isAutomationsMessage(tab, id, attempts.forMessage(tab.id, id)) &&
          !isScheduledMessage(tab, id)
        )
          return false;
        const starter =
          turnStarter === 'ordinary' && !isResume(tab, id)
            ? requestStarter({
                initiationSource: 'automation',
                botModeOrigins: tab.messages.find((input) => input.id === id)
                  ?.botModeOrigins,
              })
            : turnStarter;
        return starter === 'unknown';
      });
  }
  const startsChat =
    providerSessionId === null &&
    reconstructionSeedId === null &&
    fork === null &&
    !seeded &&
    !carriesHistory &&
    !goesOn;
  const namesBranchFrom =
    startsChat && surface === 'worktree' && !cowork
      ? branchNamingTextOf(message, tab.messages)
      : undefined;
  return {
    ok: true,
    params: parsed.data,
    given,
    storedSession: {
      sessionId: tab.sdkSessionId ?? null,
      fork: tab.claudeForkSessionOnNextSend === true,
      ...(claudeMoveOf(intent.defaultRoute, tab) && {
        move: claudeMoveOf(intent.defaultRoute, tab),
      }),
    },
    ...(message.autoResume && { autoResume: true as const }),
    ...(bounding.approvalMode === undefined && { defaultBound: true as const }),
    ...(delivers.length > 0 && { delivers }),
    ...(composed?.globalInstructionsBlock != null && {
      startedWith: composed.globalInstructionsBlock,
    }),
    ...(carriesHistory && { carriesHistory }),
    ...(knownNotByPerson(message) && { startedByOther: true as const }),
    ...(withoutSecrets && { withoutSecrets: true as const }),
    ...(seeded && { seeded: true as const }),
    ...(memory && { memory }),
    ...(movedFolder && { movedFolder }),
    ...(namesBranchFrom !== undefined && { namesBranchFrom }),
  };
}

export async function parentDelegation(
  approvals: Pick<DaemonChatTurnApprovalAuthority, 'parentDelegation'>,
  harness: WorkerAgentHarness,
  scope: WorkerAgentTurnRunParams['scope'],
  approvalMode: LaunchApprovalMode,
  tab: ChatTab,
): Promise<NonNullable<WorkerAgentTurnRunParams['launch']>['delegation']> {
  const parent = daemonChildHarness(harness);
  if (
    !parent ||
    !approvals.parentDelegation ||
    isBotProjectId(scope.workspaceId)
  )
    return null;
  return approvals
    .parentDelegation({
      scope,
      harness: parent,
      approvalMode,
      sessionRules: tab.sessionApprovalRules,
    })
    .catch(() => null);
}
