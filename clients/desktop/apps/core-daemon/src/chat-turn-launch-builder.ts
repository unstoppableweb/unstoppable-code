import { randomUUID } from 'node:crypto';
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
import { parseToolMessageSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { HostedClaudeRefusal } from './agent-claude-turn-admission';
import {
  isDaemonWorktreeScope,
  type DaemonChatTurnApprovalAuthority,
} from './agent-turn-approval-authority';
import { harnessOf, type ChatTab } from './chat-turn-dispatch-match';
import type {
  DaemonChatTurnAttemptKey,
  RetrySettings,
} from './chat-turn-launch';

/*
 * The daemon chat turn launch builder (CAN-9909 8-C AQ-5a): a claimed
 * attempt's frozen intent and its committed user message, as the worker's
 * turn run params. The prompt is read from the chat's own state, never from
 * a caller. A worktree chat's turn is built plugin-free, with no delegation,
 * native billing with the account proxy off, text only, and the approval at
 * a revision the daemon authority holds current. CAN-9908 L2: it resumes the
 * provider session the chat's own state stores, and honors the composer's
 * plan/proposal mode, deferred-tools permission and voice input from the
 * launch intent; the serving worker's own gate decides what it can run.
 * Anything the builder cannot carry is refused by the same name
 * `hostedClaudeRefusal` uses, before any post.
 */

/** The launch-shape refusals shared 1:1 with `hostedClaudeRefusal`. */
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
  | 'launch_invalid'
  /**
   * CAN-6995 G2-b: the launch reached the builder naming no model. The
   * attempt's model policy resolves main's default and freezes it on the
   * intent first, so this only fails closed: never a turn on a guess.
   */
  | 'model_unresolved';

export type DaemonTurnLaunchBuild =
  | { readonly ok: true; readonly params: WorkerAgentTurnRunParams }
  | { readonly ok: false; readonly refusal: DaemonTurnLaunchBuildRefusal };

export interface DaemonTurnLaunchClaim {
  readonly retrySettings?: RetrySettings;
  readonly manualResume?: boolean;
  readonly key: DaemonChatTurnAttemptKey;
  readonly turnRunId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  /**
   * The revision this daemon recorded when it admitted the send; null when
   * it holds none. The launch is checked against it, never against the
   * sender's own counters. Absent, the intent's revision is checked.
   */
  readonly admittedRevision?: number | null;
  /**
   * Z-AQ6: the launch's resolved live share quote, wrapped as untrusted
   * data; it goes ahead of the prompt as main's hidden context does.
   */
  readonly liveShareQuote?: string | null;
  /**
   * CAN-9908: main's own send's hidden context (a watcher delivery's event
   * payload) from the attempt record; it goes ahead of the live share quote,
   * in main's order of hidden blocks.
   */
  readonly hiddenContext?: string | null;
}

type PromptBlocks = NonNullable<
  WorkerAgentTurnRunParams['launch']
>['prompt']['blocks'];

const refuse = (refusal: DaemonTurnLaunchBuildRefusal): DaemonTurnLaunchBuild =>
  ({ ok: false, refusal }) as const;

type LaunchSession = NonNullable<WorkerAgentTurnRunParams['launch']>['session'];

const FRESH_SESSION: LaunchSession = {
  providerSessionId: null,
  reconstructionSeedId: null,
  fork: null,
};

/** Whether the chat's state holds anything a resume would read. */
function storesSession(tab: ChatTab): boolean {
  return (
    tab.sdkSessionId !== undefined ||
    tab.codexReconstructionSeedId !== undefined ||
    tab.claudeForkSessionOnNextSend === true ||
    Object.keys(tab.providerSessions ?? {}).length > 0
  );
}

/**
 * The provider session the launch runs in. CAN-9343: a send that names no
 * session starts fresh, as its window chose; one that does resumes only the
 * session the chat's own state stores (and a fork still pending on it), never
 * one the send carries. A Codex reconstruction seed is its own choice
 * (`reseed`): the stored seed applies only when the window named one, and
 * naming a seed alone never resumes the stored session. `null` for what only
 * main can compose yet: a provider switch seed, a point-in-time fork whose
 * cutoff main reads from the transcript, and an intent stored before `resume`
 * crossed whose chat holds a session (it cannot say which the press meant).
 */
function sessionOf(
  tab: ChatTab,
  harness: WorkerAgentHarness,
  choice: Pick<CoreChatTurnLaunchIntent, 'resume' | 'reseed'>,
): { session: LaunchSession; snapshot: string | null } | null {
  if (tab.providerSwitchSeedPending === true) return null;
  if (choice.resume === undefined && storesSession(tab)) return null;
  const reconstructionSeedId =
    harness === 'codex' && choice.reseed === true
      ? (tab.codexReconstructionSeedId ?? null)
      : null;
  if (choice.resume !== true)
    return {
      session: { ...FRESH_SESSION, reconstructionSeedId },
      snapshot: null,
    };
  const providerSessionId = tab.sdkSessionId ?? null;
  const pendingFork = tab.claudeForkSessionOnNextSend === true;
  if (pendingFork && tab.forkedFrom?.resumePointRequired === true) return null;
  const session: LaunchSession = {
    providerSessionId,
    reconstructionSeedId,
    // An unsent fork stores its source's session: it forks it, never
    // continues the source in place, and with no session it starts fresh.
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

/** The composer's provider and harness, when named, must be the chat's own. */
function harnessMatches(
  tab: ChatTab,
  named: CoreChatTurnLaunchIntent['harness'],
): boolean {
  if (named === undefined) return true;
  if (named.providerType !== null && named.providerType !== tab.providerType)
    return false;
  return (
    named.executionHarness === null ||
    named.executionHarness === (tab.executionHarness ?? tab.providerType)
  );
}

/** A voice send's prompt starts with the instruction its in-process twin adds. */
function withInputMode(
  blocks: PromptBlocks,
  inputMode: CoreChatTurnLaunchIntent['inputMode'],
): PromptBlocks {
  if (inputMode !== 'voice') return blocks;
  const [first, ...rest] = blocks;
  return first?.type === 'text'
    ? [
        {
          type: 'text',
          text: [CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION, '', first.text].join(
            '\n',
          ),
        },
        ...rest,
      ]
    : [{ type: 'text', text: CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION }, ...blocks];
}

/** Plain text blocks only; a refusal name for anything else. */
function promptBlocks(
  message: ChatTab['messages'][number],
): PromptBlocks | 'attachment' | 'prompt_unsupported' {
  const blocks: PromptBlocks = [];
  for (const block of message.blocks) {
    if (block.type !== 'text') return 'attachment';
    if (
      block.textRef !== undefined ||
      block.steering !== undefined ||
      block.asyncQuestion !== undefined ||
      block.asyncQuestionAnswer !== undefined
    )
      return 'prompt_unsupported';
    blocks.push({ type: 'text', text: block.text });
  }
  return blocks;
}

type LaunchApprovalMode = CoreChatTurnLaunchIntent['approval']['mode'];

/**
 * The send's mode narrowed by the chat's committed one (CAN-4469): a launch
 * never runs looser than the chat records, whatever mode a stale window or
 * device sent. A chat with no stored mode keeps the intent's, which main has
 * already narrowed against its workspace default.
 */
export function launchApprovalMode(
  sent: LaunchApprovalMode,
  committed: string | undefined,
): LaunchApprovalMode {
  const rank = (mode: string): number =>
    WORKER_AGENT_APPROVAL_MODES.findIndex((value) => value === mode);
  if (committed === undefined) return sent;
  const bound = WORKER_AGENT_APPROVAL_MODES.find((mode) => mode === committed);
  // An unrecognized stored mode bounds the launch at the strictest mode.
  if (bound === undefined) return WORKER_AGENT_APPROVAL_MODES[0];
  return rank(sent) > rank(bound) ? bound : sent;
}

export async function buildDaemonTurnRunParams(
  claimed: DaemonTurnLaunchClaim,
  repository: Pick<ChatStateV2Repository, 'getState'>,
  approvals: Pick<
    DaemonChatTurnApprovalAuthority,
    'revision' | 'parentDelegation'
  >,
  mintAdmissionId: () => string = randomUUID,
): Promise<DaemonTurnLaunchBuild> {
  const { key, intent } = claimed;
  const scope = {
    workspaceId: key.scope.projectId,
    worktreeId: key.scope.worktreeId,
    chatId: key.chatId,
  };
  const state = await repository.getState(key.scope, {
    chatIds: [key.chatId],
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
  // CAN-9909 SO-1: an agent-sent prompt needs its sender context and main's
  // sender revalidation at launch, which no daemon launch carries yet. A
  // managed delegate's request (CAN-9908) carries neither: main's broker
  // names the delegate from its own record, and only main's proven peer can
  // commit it, so it launches like any other message.
  if (
    message.agentSent !== undefined &&
    parseToolMessageSender(message.agentSent)?.kind !== 'managed_delegate'
  )
    return refuse('prompt_unsupported');
  if (!isDaemonWorktreeScope(scope)) return refuse('surface');
  const harness = harnessOf(tab);
  if (!harness || !harnessMatches(tab, intent.harness))
    return refuse('harness');
  const resumed = sessionOf(tab, harness, intent);
  if (resumed === null) return refuse('session');
  const owner = tab.executionContext;
  if (owner !== undefined && owner !== 'personal') return refuse('owner');
  // A daemon launch carries the approval mode and revision, never session
  // rules: a chat whose saved tab holds some is refused, as main refuses a
  // send carrying them, until the rules reach the daemon (CAN-9908).
  if ((tab.sessionApprovalRules?.length ?? 0) > 0)
    return refuse('host_state_unwired');
  // An intent stored before the composer's mode crossed (no `mode` at all)
  // keeps the earlier rule: a chat in plan or proposal mode is refused, never
  // run without it. A current intent always names a mode; a setting it leaves
  // null (a send that never set it, such as a PR status bar send) takes the
  // chat's stored one, as the in-process send reads the chat's.
  // A manual Resume can only tighten the original choices. Read both
  // restrictions from the same chat version as the rest of this launch.
  const mode = intent.mode ?? null;
  if (
    mode === null &&
    (tab.planMode === true || tab.proposalMode !== undefined)
  )
    return refuse('plan_mode');
  const parsedBlocks = promptBlocks(message);
  if (typeof parsedBlocks === 'string') return refuse(parsedBlocks);
  const blocks = withInputMode(parsedBlocks, intent.inputMode);
  const admitted =
    claimed.admittedRevision === undefined
      ? intent.approval.policyRevision
      : claimed.admittedRevision;
  if (admitted === null || approvals.revision(scope) !== admitted)
    return refuse('approval_stale');
  // CAN-6995 G2-b: the attempt's model policy froze the model (named, or
  // main's resolved default) on the intent; without one, nothing runs.
  // The trimmed name, as the policy checked it.
  const model = intent.model.selectedModelId?.trim() || null;
  if (model === null) return refuse('model_unresolved');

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
      surface: 'worktree',
      executionHarness: harness,
      model: intent.model,
      mode: {
        planMode:
          (claimed.manualResume === true && tab.planMode === true) ||
          claimed.retrySettings?.planMode === true ||
          (mode === null ? false : (mode.planMode ?? tab.planMode === true)),
        // Plan proposals are a Codex setting; other harnesses carry none.
        codexProposalMode:
          harness === 'codex' && mode !== null
            ? (mode.codexProposalMode ?? tab.proposalMode ?? null)
            : null,
      },
      approval: {
        ...intent.approval,
        mode: launchApprovalMode(intent.approval.mode, tab.approvalMode),
        policyRevision: admitted,
        admissionId: mintAdmissionId(),
      },
      session: resumed.session,
      instructions: {
        systemPromptAppend: null,
        globalInstructionsBlock: null,
        globalInstructionsSnapshot: resumed.snapshot,
      },
      capabilities: {
        applyGlobalPluginDefaults: false,
        // Off unless the send explicitly allows it: an intent from before the
        // permission crossed, or a send that never set it (a PR status bar
        // or built-in GitHub chat), launches without deferred tools, as every
        // daemon launch did before the permission crossed.
        deferredToolsAllowed:
          (!claimed.manualResume || tab.deferredToolsAllowed !== false) &&
          claimed.retrySettings?.deferredToolsAllowed !== false &&
          intent.capabilities?.deferredToolsAllowed === true,
        codeGraphToolsAdvertised: false,
        rtkEnabled: false,
      },
      delegation: await parentDelegation(
        approvals,
        harness,
        scope,
        intent.approval.mode,
        tab,
      ),
      codex: null,
      executionContext: owner ?? null,
      billing: {
        routes: [],
        subscriptionOverride: null,
        accountProxy: 'off',
        requiredAccountProxyConnectionId: null,
      },
      prompt: {
        messageId: key.messageId,
        blocks: [
          ...(claimed.hiddenContext
            ? [{ type: 'text' as const, text: claimed.hiddenContext }]
            : []),
          ...(claimed.liveShareQuote
            ? [{ type: 'text' as const, text: claimed.liveShareQuote }]
            : []),
          ...blocks,
        ],
      },
    },
  });
  return parsed.success
    ? { ok: true, params: parsed.data }
    : refuse('launch_invalid');
}

/**
 * CAN-9909 B5a: a Codex parent's delegation, read by the daemon from its own
 * preferences and rules for the sent mode; null for any other harness, and
 * whenever the chat's committed mode is not Full access, recorded (a launch
 * never runs looser than the chat records, and the caller's mode alone
 * never admits it).
 */
async function parentDelegation(
  approvals: Pick<DaemonChatTurnApprovalAuthority, 'parentDelegation'>,
  harness: WorkerAgentHarness,
  scope: WorkerAgentTurnRunParams['scope'],
  sentMode: CoreChatTurnLaunchIntent['approval']['mode'],
  tab: ChatTab,
): Promise<NonNullable<WorkerAgentTurnRunParams['launch']>['delegation']> {
  if (harness !== 'codex' || !approvals.parentDelegation) return null;
  // A chat with no recorded mode gets none: never the caller's intent alone.
  if (tab.approvalMode !== 'full-access') return null;
  return approvals
    .parentDelegation({
      scope,
      approvalMode: sentMode,
      sessionRules: tab.sessionApprovalRules,
    })
    .catch(() => null);
}
