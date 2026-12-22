import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { AgentTurnSource } from '@canopy/protocol/observability';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  CoreChatCreateParamsSchema,
  CoreChatSourceBannerMessageSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';
import { resolveChatLifecycleRoute } from './daemon-chat-lifecycle-route';
import { resolveChatMessagingRoute } from './daemon-chat-messaging-route';
import {
  routeChatSendToDaemon,
  type DaemonChatSendLaunchDependencies,
} from './daemon-chat-send-launch';
import { assertDaemonChatWriter } from './daemon-chat-session';

/*
 * CAN-9912 L6: a PR status bar chat (github:start-merge-conflict-resolution,
 * github:start-pr-comment-triage, github:start-ci-check-fix, and the merge
 * queue chat) under the daemon agent host route. It is the same chat
 * `lib/builtin-gh-chat.ts` builds in process, sent as core-daemon commands:
 *
 * 1. `core.chat.create` commits the tab with its title, model, thinking level,
 *    approval mode, `builtin-gh` plugin selection, selected repository and
 *    its one source banner message (the daemon create's served seed,
 *    `isCoreChatDaemonSeedTranscript`), and activates it.
 * 2. Main tells the window the tab started (native UI intent).
 * 3. `core.chat.message.send` then `core.chat.turn.launch` send the skill
 *    invocation as the composer's daemon send does (`routeChatSendToDaemon`).
 *
 * Under `in_process` (the compiled rows today) nothing here runs and the
 * launcher keeps main's queue admission. Under `daemon` nothing falls back
 * in process: a refusal or an unreachable daemon throws typed. The caller
 * must be one of this computer's own windows; a missing caller is refused
 * before any write. An agent-started chat (`turnSource: 'agent'`) is refused
 * typed, because the launch intent carries no turn source and its
 * completion would then be allowed to push as the person's.
 */

type CreateParams = CanopyInstructionParams<'core.chat.create'>;
type CreateResult = CanopyInstructionResult<'core.chat.create'>;

/** Everything the in-process launcher resolved, as plain data. */
export interface BuiltinGhDaemonChatPlan {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  /** The tab the in-process launcher would commit; its first message is the banner. */
  readonly tab: PersistedChatTab;
  readonly promptText: string;
  readonly turnSource: AgentTurnSource;
}

export interface BuiltinGhDaemonChatDependencies extends Omit<
  DaemonChatSendLaunchDependencies,
  'caller'
> {
  /** The IPC sender's own caller; undefined (no IPC event) is refused. */
  readonly caller: CanopyCallerDescriptor | undefined;
  readonly create: (
    params: CreateParams,
    options: {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    },
  ) => Promise<CreateResult>;
  /** Whether a renderer window can show the tab; checked before any write. */
  readonly hasWindow: () => boolean;
  /** Main's `chat:hook-tab-started` notice for the committed tab. */
  readonly notifyTabStarted: (tab: PersistedChatTab) => void;
}

/** Whether PR status bar chats take the daemon route on this computer now. */
export function builtinGhChatRoutesToDaemon(
  options: Pick<DaemonChatSendLaunchDependencies, 'route' | 'platform'> = {},
): boolean {
  return (
    resolveChatMessagingRoute(options)() === 'daemon' &&
    resolveChatLifecycleRoute(options)() === 'daemon'
  );
}

function unwired(reason: string, message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason, operation: 'core.chat.create' },
    retry: { kind: 'never' },
  });
}

/**
 * The create's tab fields, from the tab main built. A tab the wire cannot
 * carry (no banner, or a provider the create does not take) is refused
 * typed before any write.
 */
function createParams(plan: BuiltinGhDaemonChatPlan): CreateParams {
  const { tab } = plan;
  const banner = CoreChatSourceBannerMessageSchema.safeParse(tab.messages[0]);
  if (!banner.success)
    throw unwired(
      'seed_unserved',
      'This chat has no source banner the core can create it with.',
    );
  const commandId = `builtin-gh-create:${plan.chatId}`;
  const params = CoreChatCreateParamsSchema.safeParse({
    projectId: plan.projectId,
    worktreeId: plan.worktreeId,
    commandId,
    _meta: { idempotencyKey: commandId },
    action: {
      type: 'chat.create_tab',
      tabId: plan.chatId,
      seedTab: { id: plan.chatId, title: tab.title, messages: [banner.data] },
      title: tab.title,
      ...(tab.providerType ? { providerType: tab.providerType } : {}),
      ...(tab.model ? { model: tab.model } : {}),
      ...(tab.thinkingLevel
        ? { modelConfig: { thinkingLevel: tab.thinkingLevel } }
        : {}),
      ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
      ...(tab.pluginSelections
        ? { pluginSelections: tab.pluginSelections }
        : {}),
      ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
    },
  });
  if (!params.success)
    throw unwired(
      'create_fields_unserved',
      'This chat carries settings the core cannot create it with yet.',
    );
  return params.data;
}

/**
 * Creates and starts a PR status bar chat on core-daemon. Call it only when
 * `builtinGhChatRoutesToDaemon` answered true; it never runs in process.
 */
export async function launchBuiltinGhChatOnDaemon(
  plan: BuiltinGhDaemonChatPlan,
  deps: BuiltinGhDaemonChatDependencies,
): Promise<{ chatId: string }> {
  if (plan.turnSource !== 'person')
    throw unwired(
      'turn_source_unwired',
      'An agent-started GitHub chat cannot start on the core yet.',
    );
  const caller = deps.caller;
  assertDaemonChatWriter(caller, 'core.chat.create');
  // Refused above; never a fall-through to the in-process launcher.
  if (caller === undefined) throw canopyCapabilityUnavailableError();
  const params = createParams(plan);
  if (!deps.hasWindow())
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message:
        'This chat requires an active renderer window before it can start.',
      details: { reason: 'window_unavailable' },
      retry: { kind: 'never' },
    });
  const created = await deps.create(params, {
    caller,
    metadata: { idempotencyKey: params.commandId },
  });
  if (created.outcome !== 'applied' && created.outcome !== 'already_applied')
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'The chat could not be created.',
      details: {
        reason: 'create_refused',
        outcome: created.outcome,
        ...(created.reason ? { createReason: created.reason } : {}),
      },
      retry: { kind: 'never' },
    });
  deps.notifyTabStarted(plan.tab);
  const { tab } = plan;
  const sent = await routeChatSendToDaemon(
    {
      projectId: plan.projectId,
      worktreeId: plan.worktreeId,
      chatId: plan.chatId,
      userMessageId: plan.userMessageId,
      text: plan.promptText,
      ...(tab.model ? { model: tab.model } : {}),
      ...(tab.thinkingLevel ? { thinkingLevel: tab.thinkingLevel } : {}),
      ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
      ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
    },
    { ...deps, caller: () => caller, trustedInitiationSource: 'hook' },
  );
  // The route moved between the create and the send: nothing ran in process.
  if (sent === undefined)
    throw unwired(
      'route_changed',
      'The chat was created but its first turn could not start.',
    );
  return { chatId: plan.chatId };
}
