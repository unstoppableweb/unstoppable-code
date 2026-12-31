import {
  CanopyClientError,
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  chatLifecycleActionServed,
  chatLifecycleNeedsThisComputer,
  chatLifecycleScopeReserved,
  parsedChatLifecycle,
  type ChatLifecycleInstruction as LifecycleInstruction,
  type ChatLifecycleWorkspaceType,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type {
  CoreChatVisualStageParams,
  CoreChatVisualStageResult,
  CanopyCallerDescriptor,
  CanopyInstructionResult,
  CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import type { ChatStateCommandPort } from '@canopy/desktop-shared/types';
import { getWorkspaceType } from '../lib/workspace-registry';
import type { ChatCommandKeyFingerprints } from './chat-command-key-fingerprints';
import {
  capturedArchiveHost,
  capturedChatCommandRunsInMain,
  capturedRemoteSettings,
  capturedCreateKeepsActiveTab,
  capturedRestoreKeepsActiveTab,
} from './core-chat-command-adapter';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { readHostedTurnSettings } from './daemon-chat-hosted-turn-settings';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import type { HarnessPluginSupport } from './harness-switch-plugins';
import { abandonedAfterDispatch } from './lifecycle-dispatch-abandoned';
import { isRemoteHarnessSwitchSend } from './remote-harness-switch-dispatch';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  type ChatLifecycleScopeServed,
  closesCreatedEmptyChat,
  createsWorkflowChat,
  handOverWorkflowKeys,
  isRepositoryWorkspace,
  servedOutsideRepositories,
  sweepPlansBeforeClose,
  waitForWorkflowKeys,
  workflowKeysMissing,
  namesAnotherUpdatesCheck,
  namesPairingCheck,
} from './lifecycle-route-scopes';

export type { ChatLifecycleScopeServed } from './lifecycle-route-scopes';

export const DAEMON_CHAT_LIFECYCLE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export {
  DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS,
  DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS,
  type ChatLifecycleWorkspaceType,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';

export type LifecycleResult = CanopyInstructionResult<'core.chat.update'>;

export function daemonRoutedLifecycle(
  operation: LifecycleInstruction,
  raw: unknown,
  workspaceType: ChatLifecycleWorkspaceType = getWorkspaceType,
  servesScope: ChatLifecycleScopeServed = servedOutsideRepositories,
): DaemonRoutedLifecycle | undefined {
  const routed = parsedChatLifecycle(operation, raw);
  if (!routed) return undefined;
  const { projectId, worktreeId } = routed.params;
  if (chatLifecycleScopeReserved(projectId, worktreeId)) return undefined;
  const archiveHost = capturedArchiveHost(routed.params);
  if (archiveHost === 'in_process') return undefined;
  if (archiveHost !== 'daemon') {
    if (
      !isRepositoryWorkspace(projectId, workspaceType) &&
      !servesScope({ projectId, worktreeId }, workspaceType)
    )
      return undefined;
  }
  if (capturedChatCommandRunsInMain()) return undefined;
  return chatLifecycleActionServed(routed) ? routed : undefined;
}

export interface DaemonChatLifecycleWrites {
  write(
    routed: DaemonRoutedLifecycle,
    attempt: AgentHostWriteAttempt,
    signal?: AbortSignal,
    metadata?: CanopyRequestMetadata,
  ): Promise<LifecycleResult>;
}

export interface ChatLifecycleRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatLifecycleWrites;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly workspaceType?: ChatLifecycleWorkspaceType;
  readonly servesScope?: ChatLifecycleScopeServed;
  readonly fingerprints?: ChatCommandKeyFingerprints;
  readonly onChatsChanged?: (
    projectId: string,
    workspaceType?: ChatLifecycleWorkspaceType,
  ) => void;
  readonly pluginSupport?: () => Promise<HarnessPluginSupport | null>;
  readonly chatState?: () => Pick<ChatStateCommandPort, 'getState'> | null;
  readonly storedSettings?: typeof readHostedTurnSettings;
}

const CHAT_LIFECYCLE_CLIENT = 'electron-main:chat-lifecycle';
const AGENT_CHAT_CREATION_CLIENT = 'electron-main:agent-chat-creation';

export const lifecycleClientOf = ({
  operation,
  params,
}: DaemonRoutedLifecycle): string =>
  (operation === 'core.chat.create' && capturedCreateKeepsActiveTab(params)) ||
  (operation === 'core.chat.archive' && capturedRestoreKeepsActiveTab(params))
    ? AGENT_CHAT_CREATION_CLIENT
    : CHAT_LIFECYCLE_CLIENT;

const daemonSession = (
  clientInstanceId: string = CHAT_LIFECYCLE_CLIENT,
): Promise<ElectronDaemonClient> =>
  openDaemonChatSession(clientInstanceId, ['core.chat.write']);
export type ChatLifecycleDaemonSession = (
  clientInstanceId: string,
) => Promise<ElectronDaemonClient>;

export function daemonChatLifecycleWrites(
  session: ChatLifecycleDaemonSession,
  handOverKeys: () => Promise<void> = handOverWorkflowKeys,
): DaemonChatLifecycleWrites {
  return {
    write: async (routed, attempt, signal, metadata) => {
      const client = await session(lifecycleClientOf(routed));
      if (createsWorkflowChat(routed)) await waitForWorkflowKeys(handOverKeys);
      attempt.markReached();
      if (signal?.aborted || client.signal.aborted)
        throw new CanopyClientError({
          kind: 'cancelled',
          message: 'The chat command was cancelled before it was sent.',
          retry: { kind: 'never' },
        });
      attempt.markDispatched();
      const options = { signal, metadata };
      try {
        switch (routed.operation) {
          case 'core.chat.create':
            return await client.instruction(
              'core.chat.create',
              routed.params,
              options,
            );
          case 'core.chat.update':
            return await client.instruction(
              'core.chat.update',
              routed.params,
              options,
            );
          case 'core.chat.archive':
            return await client.instruction(
              'core.chat.archive',
              routed.params,
              options,
            );
          case 'core.chat.delete':
            return await client.instruction(
              'core.chat.delete',
              routed.params,
              options,
            );
          case 'core.chat.fork':
            return await client.instruction(
              'core.chat.fork',
              routed.params,
              options,
            );
        }
      } catch (error) {
        if (client.signal.aborted) throw new CanopyOutcomeUnknownError();
        if (createsWorkflowChat(routed))
          throw workflowKeysMissing(error) ?? error;
        throw error;
      }
    },
  };
}

const sessionWrites = daemonChatLifecycleWrites(daemonSession);

export const electronDaemonChatLifecycleWrites: DaemonChatLifecycleWrites = {
  write: async (routed, ...rest) => {
    await sweepPlansBeforeClose(routed);
    return sessionWrites.write(routed, ...rest);
  },
};

export async function stageChatVisualOnDaemon(
  params: CoreChatVisualStageParams,
  context: CanopyHandlerContext,
): Promise<CoreChatVisualStageResult> {
  try {
    return await runAgentHostWrite({
      operation: 'core.chat.visual.stage',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        if (context.signal.aborted || client.signal.aborted)
          throw new CanopyClientError({
            kind: 'cancelled',
            message: 'Visual staging was cancelled.',
            retry: { kind: 'never' },
          });
        attempt.markDispatched();
        context.markDispatched?.();
        try {
          return await client.instruction('core.chat.visual.stage', params, {
            signal: context.signal,
            metadata: params._meta,
          });
        } catch (error) {
          if (
            client.signal.aborted ||
            abandonedAfterDispatch(error, context.signal)
          )
            throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

export function resolveChatLifecycleRoute(
  options: ChatLifecycleRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_LIFECYCLE_PLATFORMS, options);
}

export function admittedLifecycle(
  operation: LifecycleInstruction,
  raw: unknown,
  workspaceType: ChatLifecycleWorkspaceType | undefined,
  caller?: CanopyCallerDescriptor,
  servesScope?: ChatLifecycleScopeServed,
): DaemonRoutedLifecycle | undefined {
  const routed = daemonRoutedLifecycle(
    operation,
    raw,
    workspaceType,
    servesScope,
  );
  if (!routed) return undefined;
  if (
    caller !== undefined &&
    remoteBridgeOfCaller(caller) !== null &&
    chatLifecycleNeedsThisComputer(routed) &&
    capturedRemoteSettings(routed.params) === undefined
  )
    return undefined;
  if (namesAnotherUpdatesCheck(routed)) return undefined;
  if (
    routed.operation === 'core.chat.create' ||
    (routed.operation === 'core.chat.update' &&
      routed.params.action.type !== 'chat.mark_archive_read' &&
      routed.params.action.type !== 'chat.mark_all_archives_read') ||
    namesPairingCheck(routed)
  )
    return routed;
  if (
    routed.operation === 'core.chat.fork' &&
    isRemoteHarnessSwitchSend(routed.params, caller)
  )
    return routed;
  if (closesCreatedEmptyChat(routed, caller)) return routed;
  return isDaemonRoutableCaller(caller) ? routed : undefined;
}

export function chatLifecycleRoutesToDaemon(
  options: ChatLifecycleRouteOptions = {},
): (
  operation: LifecycleInstruction,
  raw: unknown,
  caller?: CanopyCallerDescriptor,
) => boolean {
  const route = resolveChatLifecycleRoute(options);
  return (operation, raw, caller) =>
    route() === 'daemon' &&
    admittedLifecycle(
      operation,
      raw,
      options.workspaceType,
      caller,
      options.servesScope,
    ) !== undefined;
}
