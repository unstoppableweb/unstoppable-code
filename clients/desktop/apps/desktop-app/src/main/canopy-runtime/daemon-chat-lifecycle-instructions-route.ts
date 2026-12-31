import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyUnavailableError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { isChatCreateToRepeat } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import type {
  ChatLifecycleInstruction as LifecycleInstruction,
  DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { assertNewChatIdsWithinCap } from '../lib/new-id-cap';
import {
  assertCapturedCreateCurrent,
  assertChatCommandMayRunInMain,
  isCapturedChatUpdate,
  markCapturedChatCommandDaemonRouted,
  repairClientModelChange,
  runClientSettingsUpdate,
  verifyCapturedCreate,
} from './core-chat-command-adapter';
import {
  admittedLifecycle,
  electronDaemonChatLifecycleWrites,
  resolveChatLifecycleRoute,
  type ChatLifecycleRouteOptions,
  type LifecycleResult,
} from './daemon-chat-lifecycle-route';
import { abandonedAfterDispatch } from './lifecycle-dispatch-abandoned';
import { chatCommandFingerprint } from './chat-command-key-fingerprints';
import { createPluginPatchSend } from './plugin-patch-send';
import { assertHookSeedCaller } from './daemon-chat-seed-trust';
import type { ChatScopeGuard } from './routed-chat-read-types';
import { releaseTurnOfPairedCreate } from './paired-create-dispatch';
import {
  assertRemoteHarnessSwitchCurrent,
  withRemoteHarnessSwitchCheck,
} from './remote-harness-switch-dispatch';
import { createWorkflowChatLifecycle } from './daemon-workflow-chat-lifecycle';
import {
  assertDaemonChatWriter,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  markSessionAfterPluginSave,
  savesSessionPlugins,
} from './daemon-chat-session-marks';
import { notifyCoworkSidebar } from './cowork-chat-sidebar-push';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { mainHostedRetries } from './main-hosted-retries';
import {
  prepareHarnessSwitch,
  sendHarnessSwitch,
  type SentHarnessSwitches,
} from './daemon-chat-harness-switch-route';
import {
  CoreChatLifecycleResultSchema,
  type CoreChatResetToPointParams,
} from '@canopy/protocol/canopy-core';
import {
  type ChatResetRouteOptions,
  type LifecycleHandler,
  type ResetTarget,
  type RoutedChatUpdate,
  type SettingsCommit,
  settingsCommitParams,
  rememberSettings,
  assertCommandKey,
  endRefusedSavedPlan,
  noteLifecycleAnswer,
  noteReopened,
} from './lifecycle-instructions-route-support';

export function routeChatLifecycleInstructions(
  inProcess: Record<LifecycleInstruction, LifecycleHandler>,
  guard: ChatScopeGuard,
  options: ChatLifecycleRouteOptions = {},
): Record<LifecycleInstruction, LifecycleHandler> {
  const route = resolveChatLifecycleRoute(options);
  const daemon = options.daemon ?? electronDaemonChatLifecycleWrites;
  const settingsCommits = new Map<string, SettingsCommit>();
  const sentSwitches: SentHarnessSwitches = new Map();
  const sendOnStoredPlugins = createPluginPatchSend(options);
  const clientChatUpdate = async (
    target: RoutedChatUpdate,
    send: (routedTarget: DaemonRoutedLifecycle) => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> => {
    const { projectId, worktreeId, commandId } = target.params;
    const key = JSON.stringify([projectId, worktreeId, commandId]);
    const request = chatCommandFingerprint(target.operation, target.params);
    const earlier = settingsCommits.get(key);
    const retried = earlier?.request === request ? earlier : undefined;
    if (retried && retried.params.action.type === 'chat.set_model') {
      const { tabId: chatId, model, providerType } = retried.params.action;
      const result = await send({
        operation: target.operation,
        params: retried.params,
      });
      if (result.outcome === 'already_applied' && model !== null)
        await repairClientModelChange({
          target: { projectId, worktreeId, chatId },
          model,
          providerType,
        });
      return result;
    }
    const settled = await runClientSettingsUpdate(
      target.params,
      {
        command: async (commit) => {
          const params = retried?.params ?? settingsCommitParams(commit);
          const fresh = earlier === undefined;
          if (fresh)
            rememberSettings(settingsCommits, key, { request, params });
          try {
            const result = await send({
              operation: 'core.chat.update',
              params,
            });
            if (fresh && result.outcome === 'conflict')
              settingsCommits.delete(key);
            return CoreChatLifecycleResultSchema.parse(result);
          } catch (error) {
            if (fresh && !(error instanceof CanopyOutcomeUnknownError))
              settingsCommits.delete(key);
            throw error;
          }
        },
        getState: (scope) => {
          const state = options.chatState?.();
          if (!state)
            throw canopyUnavailableError('Chat state is unavailable.');
          return state.getState(scope);
        },
      },
      { daemonCommits: true },
    );
    return settled ?? send(target);
  };
  const guardedWrite = createWorkflowChatLifecycle();
  const routed =
    (operation: LifecycleInstruction): LifecycleHandler =>
    async (raw, context) => {
      const admitted =
        route() === 'daemon'
          ? admittedLifecycle(
              operation,
              raw,
              options.workspaceType,
              context.caller,
              options.servesScope,
            )
          : undefined;
      if (!admitted) {
        assertChatCommandMayRunInMain();
        return inProcess[operation](raw, context);
      }
      const target = prepareHarnessSwitch(admitted);
      assertHookSeedCaller(target, context.caller);
      const { params } = target;
      assertCommandKey(params, context);
      assertNewChatIdsWithinCap(params.action);
      if (params.action.type === 'chat.reject_plan_implementation_delivery')
        await endRefusedSavedPlan(params, params.action);
      const release = options.fingerprints?.claim(
        { projectId: params.projectId, worktreeId: params.worktreeId },
        params.commandId,
        operation,
        raw,
      );
      markCapturedChatCommandDaemonRouted();
      const refusals: unknown[] = [];
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      const write = (sent: DaemonRoutedLifecycle): Promise<LifecycleResult> =>
        guardedWrite(
          guard,
          (beforeDispatch) =>
            runAgentHostWrite({
              operation: sent.operation,
              daemon: async (attempt) => {
                let dispatched = false;
                try {
                  return await daemon.write(
                    withRemoteHarnessSwitchCheck(sent),
                    {
                      markReached: attempt.markReached,
                      markDispatched: () => {
                        try {
                          assertCapturedCreateCurrent(params);
                        } catch (error) {
                          refusals.push(error);
                          throw error;
                        }
                        assertRemoteHarnessSwitchCurrent(sent.operation);
                        beforeDispatch?.();
                        dispatched = true;
                        attempt.markDispatched();
                        context.markDispatched?.();
                        releaseTurnOfPairedCreate(params.action);
                      },
                    },
                    context.signal,
                    {
                      idempotencyKey: sent.params.commandId,
                      deadlineAt,
                      traceparent,
                      tracestate,
                    },
                  );
                } catch (error) {
                  if (
                    dispatched &&
                    abandonedAfterDispatch(error, context.signal)
                  )
                    throw new CanopyOutcomeUnknownError();
                  throw error;
                }
              },
            }),
          sent,
        );
      const chatsChanged = (): void =>
        (options.onChatsChanged ?? notifyCoworkSidebar)(
          params.projectId,
          options.workspaceType,
        );
      const send = (routed: DaemonRoutedLifecycle): Promise<LifecycleResult> =>
        sendOnStoredPlugins(routed, write);
      try {
        if (operation === 'core.chat.create')
          await verifyCapturedCreate(params);
        const save = (): Promise<LifecycleResult> =>
          target.operation === 'core.chat.update' &&
          !isCapturedChatUpdate(target.params)
            ? clientChatUpdate(target, send)
            : sendHarnessSwitch(target, send, {
                sentSwitches,
                chatState: () => options.chatState?.(),
                pluginSupport: options.pluginSupport,
                onKept: chatsChanged,
              });
        const result =
          params.action.type === 'chat.patch_tab_settings' &&
          savesSessionPlugins(params.action.patch)
            ? await markSessionAfterPluginSave(
                { ...params, chatId: params.action.tabId },
                save,
              )
            : await save();
        if (
          result.outcome === 'conflict' ||
          (operation === 'core.chat.create' && isChatCreateToRepeat(result))
        )
          release?.();
        noteLifecycleAnswer(context.caller, params, result);
        if (result.outcome === 'applied') chatsChanged();
        return result;
      } catch (error) {
        if (error instanceof CanopyOutcomeUnknownError) noteReopened(params);
        else release?.();
        throw refusals.length > 0 ? refusals[0] : typedChatDaemonError(error);
      }
    };
  return {
    'core.chat.archive': routed('core.chat.archive'),
    'core.chat.delete': routed('core.chat.delete'),
    'core.chat.fork': routed('core.chat.fork'),
    'core.chat.create': routed('core.chat.create'),
    'core.chat.update': routed('core.chat.update'),
  };
}

async function resetOnDaemon<T>(
  params: unknown,
  options: ChatResetRouteOptions,
  signal?: AbortSignal,
  context?: CanopyHandlerContext,
): Promise<T | null> {
  if (resolveChatLifecycleRoute(options)() !== 'daemon') return null;
  if (context) assertDaemonChatWriter(context.caller, 'core.chat.resetToPoint');
  const { scope, chatId } = params as CoreChatResetToPointParams;
  mainHostedRetries()?.end(
    { projectId: scope.workspaceId, worktreeId: scope.worktreeId, chatId },
    'reset-to-point',
  );
  const refused: { error?: Error } = {};
  try {
    return (await runAgentHostWrite({
      operation: 'core.chat.resetToPoint',
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): Promise<ElectronDaemonClient> =>
            openDaemonChatSession('electron-main:chat-reset', [
              'core.chat.write',
            ]))
        )();
        try {
          options.assertCanRemove?.();
        } catch (error) {
          if (error instanceof Error) refused.error = error;
          throw error;
        }
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(
            'core.chat.resetToPoint',
            params as CoreChatResetToPointParams,
            { signal },
          );
        } catch (error) {
          if (signal?.aborted || client.signal?.aborted)
            throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    })) as T;
  } catch (error) {
    if (refused.error) throw refused.error;
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

export function resetDaemonChatToPoint<Tab>(
  { projectId, worktreeId, chatId, userMessageId }: ResetTarget,
  options: ChatResetRouteOptions = {},
): Promise<{ tab: Tab } | null> {
  return resetOnDaemon(
    { scope: { workspaceId: projectId, worktreeId }, chatId, userMessageId },
    options,
  );
}

export function routeChatResetToPoint(
  options: ChatResetRouteOptions = {},
): (params: unknown, context: CanopyHandlerContext) => Promise<never> {
  return async (params, context) => {
    const result = await resetOnDaemon<never>(
      params,
      options,
      context.signal,
      context,
    );
    if (result === null)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Only the daemon chat host serves this operation.',
        details: { reason: 'unserved', operation: 'core.chat.resetToPoint' },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    return result;
  };
}
