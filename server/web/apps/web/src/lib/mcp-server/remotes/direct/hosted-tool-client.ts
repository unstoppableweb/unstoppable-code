import 'server-only';
import type { CanopyClient } from '@canopy/app-core';
import { createIpcCanopyClient } from '@canopy/ipc-canopy-client';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  HOSTED_CHAT_COMMAND_CHANNEL,
  HOSTED_CONTROLLER_CHANNELS,
  hostedInvocationAllowed,
} from '@canopy/protocol/remote-control/channels';
import { effectiveDirectCapabilities } from '@/lib/canopy-client/direct-capabilities';
import {
  createHostedHostOperations,
  type HostedHostOperations,
} from './hosted-host-operations';

/** The hosted allowlist, enforced here before anything reaches the wire. */
export const HOSTED_AUTHORIZED_CHANNELS: ReadonlySet<string> = new Set(
  HOSTED_CONTROLLER_CHANNELS,
);

export const HOSTED_CHANNEL_REFUSED_CODE = 'hosted_channel_refused';

/**
 * A hosted tool path asked for a channel or arguments outside the hosted
 * profile. Raised before the transport, so nothing ran on the computer; the
 * computer would refuse the same call.
 */
export class HostedChannelRefusedError extends Error {
  readonly code = HOSTED_CHANNEL_REFUSED_CODE;
  constructor(readonly channel: string) {
    super(`Hosted agents can't use "${channel}".`);
    this.name = 'HostedChannelRefusedError';
  }
}

function allowed(channel: string, args: readonly unknown[]): boolean {
  return (
    HOSTED_AUTHORIZED_CHANNELS.has(channel) &&
    hostedInvocationAllowed(channel, args)
  );
}

/**
 * Wraps a session transport so a hosted tool can only use the hosted
 * allowlist and its argument policy. The computer enforces the same profile;
 * this keeps a refusal local and typed instead of a round trip.
 */
export function guardHostedTransport(
  transport: RemoteIpcTransport,
): RemoteIpcTransport {
  return {
    invoke(channel, ...args) {
      if (!allowed(channel, args)) {
        return Promise.reject(new HostedChannelRefusedError(channel));
      }
      return transport.invoke(channel, ...args);
    },
    send(channel, ...args) {
      if (!allowed(channel, args)) throw new HostedChannelRefusedError(channel);
      transport.send(channel, ...args);
    },
    on(channel, listener) {
      if (!HOSTED_AUTHORIZED_CHANNELS.has(channel)) {
        throw new HostedChannelRefusedError(channel);
      }
      return transport.on(channel, listener);
    },
  };
}

/** The `chat:command` reply fields the hosted tools read. */
export interface HostedChatCommandReply {
  readonly commandId: string;
  readonly revision: number;
  readonly outcome: string;
  readonly reason?: string;
  readonly entityId?: string;
  readonly messageId?: string;
  /** A send's start or queue; absent from older computers and other commands. */
  readonly delivery?: 'accepted' | 'queued';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function chatCommandReply(value: unknown): HostedChatCommandReply {
  if (
    !isRecord(value) ||
    typeof value.commandId !== 'string' ||
    typeof value.revision !== 'number' ||
    typeof value.outcome !== 'string'
  ) {
    throw new Error('The computer returned an unreadable chat command reply.');
  }
  return {
    commandId: value.commandId,
    revision: value.revision,
    outcome: value.outcome,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(typeof value.entityId === 'string' ? { entityId: value.entityId } : {}),
    ...(typeof value.messageId === 'string'
      ? { messageId: value.messageId }
      : {}),
    ...(value.delivery === 'accepted' || value.delivery === 'queued'
      ? { delivery: value.delivery }
      : {}),
  };
}

/** One chat command's routing: the computer's project, worktree and command ID. */
export interface HostedChatTarget {
  readonly commandId: string;
  readonly projectId: string;
  readonly worktreeId: string;
}

/** One answer to one part of an agent's question. */
export interface HostedQuestionAnswer {
  readonly questionId?: string;
  readonly question: string;
  readonly selectedOptions: readonly string[];
  readonly freeformText?: string;
}

/**
 * The settings patch a hosted controller may send (CAN-7445): auto model
 * selection, thinking level, speed, plan mode and plugin selections. The host
 * refuses every other patch key, and a hosted patch has no compare-and-set.
 */
export interface HostedTabSettingsPatch {
  readonly modelSelectionMode?: 'auto';
  readonly modelConfig?: {
    readonly thinkingLevel?: string;
    readonly fastMode?: boolean;
  };
  readonly planMode?: boolean;
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
}

/**
 * The hosted chat operations outside the CanopyClient manifest: starting a
 * chat (with its plugin selections), sending it a message, answering its
 * ordinary question, and since CAN-7445 setting its model, changing the
 * reviewed settings ({@link HostedTabSettingsPatch}) and steering a queued
 * message. All travel on `chat:command`, deduplicated by the computer under
 * `commandId`; none carries approval, origin or attachment fields. The
 * computer stamps the agent attribution itself.
 */
export interface HostedChatOperations {
  createTab(
    target: HostedChatTarget,
    input: {
      readonly chatId: string;
      readonly model?: string;
      readonly planMode?: boolean;
      readonly pluginSelections?: RemoteControlChatTabPluginSelections;
    },
  ): Promise<HostedChatCommandReply>;
  sendMessage(
    target: HostedChatTarget,
    input: {
      readonly chatId: string;
      readonly userMessageId: string;
      readonly text: string;
      readonly model?: string;
      readonly planMode?: boolean;
    },
  ): Promise<HostedChatCommandReply>;
  answerQuestion(
    target: HostedChatTarget,
    input: {
      readonly chatId: string;
      readonly questionId: string;
      readonly answers: readonly HostedQuestionAnswer[];
    },
  ): Promise<HostedChatCommandReply>;
  /** `chat.set_model`; the computer checks the provider against the model. */
  setModel(
    target: HostedChatTarget,
    input: {
      readonly chatId: string;
      readonly model: string;
      readonly providerType: string;
      readonly executionHarness?: string;
    },
  ): Promise<HostedChatCommandReply>;
  /** `chat.patch_tab_settings` with the reviewed keys only. */
  patchTabSettings(
    target: HostedChatTarget,
    input: { readonly chatId: string; readonly patch: HostedTabSettingsPatch },
  ): Promise<HostedChatCommandReply>;
  /** `chat.steer_queued_message`: deliver one queued message into the running turn. */
  steerQueued(
    target: HostedChatTarget,
    input: {
      readonly chatId: string;
      readonly queuedMessageId: string;
      readonly queuedMessageRevision?: number;
    },
  ): Promise<HostedChatCommandReply>;
  /**
   * `chat.archive_tab` with the tab only (CAN-7446): no `keepSession` or
   * `unread`. The computer refuses a busy chat and any chat in a Work Entry
   * project as `rejected`.
   */
  archiveTab(
    target: HostedChatTarget,
    input: { readonly chatId: string },
  ): Promise<HostedChatCommandReply>;
}

function pluginSelectionsArg(
  selections: RemoteControlChatTabPluginSelections,
): Record<string, unknown> {
  return {
    collectionIds: [...selections.collectionIds],
    skillRefs: selections.skillRefs.map((ref) => ({
      sourceId: ref.sourceId,
      skillName: ref.skillName,
    })),
    pluginRefs: selections.pluginRefs.map((ref) => ({
      marketplaceId: ref.marketplaceId,
      pluginName: ref.pluginName,
    })),
    ...(selections.mcpServerRefs === undefined
      ? {}
      : {
          mcpServerRefs: selections.mcpServerRefs.map((ref) => ({
            serverId: ref.serverId,
            configId: ref.configId,
          })),
        }),
  };
}

function patchArg(patch: HostedTabSettingsPatch): Record<string, unknown> {
  return {
    ...(patch.modelSelectionMode === undefined
      ? {}
      : { modelSelectionMode: patch.modelSelectionMode }),
    ...(patch.modelConfig === undefined
      ? {}
      : {
          modelConfig: {
            ...(patch.modelConfig.thinkingLevel === undefined
              ? {}
              : { thinkingLevel: patch.modelConfig.thinkingLevel }),
            ...(patch.modelConfig.fastMode === undefined
              ? {}
              : { fastMode: patch.modelConfig.fastMode }),
          },
        }),
    ...(patch.planMode === undefined ? {} : { planMode: patch.planMode }),
    ...(patch.pluginSelections === undefined
      ? {}
      : { pluginSelections: pluginSelectionsArg(patch.pluginSelections) }),
  };
}

function createHostedChatOperations(
  transport: RemoteIpcTransport,
): HostedChatOperations {
  const dispatch = async (
    target: HostedChatTarget,
    command: Record<string, unknown>,
  ): Promise<HostedChatCommandReply> =>
    chatCommandReply(
      await transport.invoke(HOSTED_CHAT_COMMAND_CHANNEL, {
        schemaVersion: 1,
        commandId: target.commandId,
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        command,
      }),
    );
  return {
    createTab: (target, input) =>
      dispatch(target, {
        type: 'chat.create_tab',
        tabId: input.chatId,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.planMode === undefined ? {} : { planMode: input.planMode }),
        ...(input.pluginSelections === undefined
          ? {}
          : { pluginSelections: pluginSelectionsArg(input.pluginSelections) }),
      }),
    sendMessage: (target, input) =>
      dispatch(target, {
        type: 'chat.send_message',
        chatId: input.chatId,
        userMessageId: input.userMessageId,
        text: input.text,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.planMode === undefined ? {} : { planMode: input.planMode }),
      }),
    answerQuestion: (target, input) =>
      dispatch(target, {
        type: 'chat.answer_question',
        chatId: input.chatId,
        questionId: input.questionId,
        answers: input.answers.map((answer) => ({
          ...(answer.questionId === undefined
            ? {}
            : { questionId: answer.questionId }),
          question: answer.question,
          selectedOptions: [...answer.selectedOptions],
          ...(answer.freeformText === undefined
            ? {}
            : { freeformText: answer.freeformText }),
        })),
      }),
    setModel: (target, input) =>
      dispatch(target, {
        type: 'chat.set_model',
        tabId: input.chatId,
        model: input.model,
        providerType: input.providerType,
        ...(input.executionHarness === undefined
          ? {}
          : { executionHarness: input.executionHarness }),
      }),
    patchTabSettings: (target, input) =>
      dispatch(target, {
        type: 'chat.patch_tab_settings',
        tabId: input.chatId,
        patch: patchArg(input.patch),
      }),
    steerQueued: (target, input) =>
      dispatch(target, {
        type: 'chat.steer_queued_message',
        chatId: input.chatId,
        queuedMessageId: input.queuedMessageId,
        ...(input.queuedMessageRevision === undefined
          ? {}
          : { queuedMessageRevision: input.queuedMessageRevision }),
      }),
    archiveTab: (target, input) =>
      dispatch(target, { type: 'chat.archive_tab', tabId: input.chatId }),
  };
}

/** What one tool call uses on a paired computer. */
export interface HostedToolSession {
  /** The portable adapter, held to the hosted allowlist. */
  readonly client: CanopyClient;
  readonly chat: HostedChatOperations;
  /** Direct channel calls outside the manifest, held to the allowlist. */
  readonly host: HostedHostOperations;
  /**
   * Called once when the session closes; at once if it already has.
   * Returns an unsubscribe.
   */
  onClosed(listener: () => void): () => void;
}

/**
 * The CanopyClient the hosted tools use: the web baseline narrowed to the
 * hosted allowlist, without worktree branching (a desktop-only port).
 *
 * The CAN-7445 Tasks channels would also make base-branch changes, activity
 * rows and item grouping reachable through the client. The tools call those
 * channels through `session.host` with their own argument policy, never
 * through the client, so the client keeps them off.
 *
 * The CAN-7446 archive channels would likewise make the client's worktree
 * removal and standalone chat archive reachable. The client's own
 * `worktree.archive` sends `repoPath` and the remaining-order keys, which the
 * argument policy refuses; the tools archive through `session.host` instead,
 * so both stay off.
 */
export function hostedCapabilities(): CanopyClient['capabilities'] {
  return {
    ...effectiveDirectCapabilities({
      authorizedChannels: HOSTED_AUTHORIZED_CHANNELS,
    }),
    worktreeBranching: false,
    worktreeBaseBranch: false,
    worktreeActivityRows: false,
    itemGrouping: false,
    worktreeRemoval: false,
    standaloneChatArchive: false,
  };
}

export function createHostedToolSession(
  transport: RemoteIpcTransport,
  onClosed: (listener: () => void) => () => void,
): HostedToolSession {
  const guarded = guardHostedTransport(transport);
  return {
    client: createIpcCanopyClient(guarded, {
      capabilities: hostedCapabilities(),
      authorizedChannels: HOSTED_AUTHORIZED_CHANNELS,
      // Agents never open links on the computer or in a browser.
      openExternalUrl: () => undefined,
    }),
    chat: createHostedChatOperations(guarded),
    host: createHostedHostOperations(guarded),
    onClosed,
  };
}
