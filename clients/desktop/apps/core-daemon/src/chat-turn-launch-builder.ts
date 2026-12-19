import { randomUUID } from 'node:crypto';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  WORKER_AGENT_HARNESSES,
  WORKER_AGENT_TURN_LAUNCH_FORMAT,
  WorkerAgentTurnRunParamsSchema,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentHarness,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { HostedClaudeRefusal } from './agent-claude-turn-admission';
import {
  isDaemonWorktreeScope,
  type DaemonChatTurnApprovalAuthority,
} from './agent-turn-approval-authority';
import type { DaemonChatTurnAttemptKey } from './chat-turn-launch';

/*
 * The daemon chat turn launch builder (CAN-9909 8-C AQ-5a): a claimed
 * attempt's frozen intent and its committed user message, as the worker's
 * turn run params. The prompt is read from the chat's own state, never from
 * a caller. Only the shape `hostedClaudeRefusal` admits is built: a new
 * worktree session (the daemon owns none to resume), plugin-free, tool-free,
 * no delegation, native billing with the account proxy off, text only, and
 * the approval at a revision the daemon authority holds current. Anything
 * else is refused by the same name that refusal uses, before any post.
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
  | 'launch_invalid';

export type DaemonTurnLaunchBuild =
  | { readonly ok: true; readonly params: WorkerAgentTurnRunParams }
  | { readonly ok: false; readonly refusal: DaemonTurnLaunchBuildRefusal };

export interface DaemonTurnLaunchClaim {
  readonly key: DaemonChatTurnAttemptKey;
  readonly turnRunId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  /**
   * Z-AQ6: the launch's resolved live share quote, wrapped as untrusted
   * data; it goes ahead of the prompt as main's hidden context does.
   */
  readonly liveShareQuote?: string | null;
}

type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
type PromptBlocks = NonNullable<
  WorkerAgentTurnRunParams['launch']
>['prompt']['blocks'];

const refuse = (refusal: DaemonTurnLaunchBuildRefusal): DaemonTurnLaunchBuild =>
  ({ ok: false, refusal }) as const;

function harnessOf(tab: ChatTab): WorkerAgentHarness | null {
  const provider = tab.providerType;
  const harness = WORKER_AGENT_HARNESSES.find((known) => known === provider);
  if (!harness) return null;
  return tab.executionHarness === undefined || tab.executionHarness === harness
    ? harness
    : null;
}

function resumesSession(tab: ChatTab): boolean {
  return (
    tab.sdkSessionId !== undefined ||
    tab.codexReconstructionSeedId !== undefined ||
    tab.claudeForkSessionOnNextSend === true ||
    tab.providerSwitchSeedPending === true ||
    Object.keys(tab.providerSessions ?? {}).length > 0
  );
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

export async function buildDaemonTurnRunParams(
  claimed: DaemonTurnLaunchClaim,
  repository: Pick<ChatStateV2Repository, 'getState'>,
  approvals: Pick<DaemonChatTurnApprovalAuthority, 'revision'>,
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
  // sender revalidation at launch, which no daemon launch carries yet.
  if (message.agentSent !== undefined) return refuse('prompt_unsupported');
  if (!isDaemonWorktreeScope(scope)) return refuse('surface');
  const harness = harnessOf(tab);
  if (!harness) return refuse('harness');
  if (resumesSession(tab)) return refuse('session');
  const owner = tab.executionContext;
  if (owner !== undefined && owner !== 'personal') return refuse('owner');
  if (tab.planMode === true || tab.proposalMode !== undefined)
    return refuse('plan_mode');
  const blocks = promptBlocks(message);
  if (typeof blocks === 'string') return refuse(blocks);
  if (approvals.revision(scope) !== intent.approval.policyRevision)
    return refuse('approval_stale');

  const parsed = WorkerAgentTurnRunParamsSchema.safeParse({
    turnRunId: claimed.turnRunId,
    scope,
    turnId: key.messageId,
    eventNamespace: key.eventNamespace,
    providerId: harness,
    model: intent.model.selectedModelId,
    materializationId: null,
    launch: {
      format: WORKER_AGENT_TURN_LAUNCH_FORMAT,
      cwdRootId: intent.cwdRootId,
      repoId: null,
      surface: 'worktree',
      executionHarness: harness,
      model: intent.model,
      mode: { planMode: false, codexProposalMode: null },
      approval: { ...intent.approval, admissionId: mintAdmissionId() },
      session: {
        providerSessionId: null,
        reconstructionSeedId: null,
        fork: null,
      },
      instructions: {
        systemPromptAppend: null,
        globalInstructionsBlock: null,
        globalInstructionsSnapshot: null,
      },
      capabilities: {
        applyGlobalPluginDefaults: false,
        deferredToolsAllowed: false,
        codeGraphToolsAdvertised: false,
        rtkEnabled: false,
      },
      delegation: null,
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
        blocks: claimed.liveShareQuote
          ? [{ type: 'text', text: claimed.liveShareQuote }, ...blocks]
          : blocks,
      },
    },
  });
  return parsed.success
    ? { ok: true, params: parsed.data }
    : refuse('launch_invalid');
}
