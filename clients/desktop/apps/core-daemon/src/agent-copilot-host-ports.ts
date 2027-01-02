import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CopilotHostPort } from '@canopy/core-runtime/node/agent/providers/copilot';
import type {
  ProviderApprovalSessionHandle,
  ProviderApprovalSessionInput,
  ProviderMcpHttpProxyService,
} from '@canopy/core-runtime/node/agent/providers/shared';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { CoreMemoryPolicyPort } from '@canopy/core-runtime/node/memory';
import type { AgentProviderHostTypeAugmentationsLoaded } from '@canopy/desktop-shared/node/agent/providers/host-type-augmentations';
import { authorizeCursorMcpTool } from '@canopy/desktop-shared/node/approvals/app-mcp-tool-approval';
import { authorizeCopilotNativeTool } from '@canopy/desktop-shared/node/copilot/tool-approval';
import {
  assertAgentWorkerContext,
  currentAgentWorkerContext,
} from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { TranscriptForkContextFrom } from '@canopy/desktop-shared/node/lib/transcript-context';
import { canopyToolDefinition } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type { DaemonCopilotConnection } from './agent-copilot-turn-source';
import { narrow } from './agent-claude-host-ports';
import {
  daemonOpenCodeDataDir,
  type DaemonOpenCodeStandaloneHome,
} from './agent-opencode-host-ports';
import {
  createSessionPlugins,
  createSessionToolPrompts,
  type SessionHost,
  type SessionHostTurn,
} from './agent-session-host-parts';
import type { SessionToolRoute } from './agent-session-turn-parts';
import type { PersistedChatTab } from './chat-host-ports';
import { readCodexChatMessages } from './codex-chat-messages';

export type _DaemonCopilotAugmentations =
  AgentProviderHostTypeAugmentationsLoaded;

export type DaemonCopilotRepository = Pick<
  ChatStateV2Repository,
  'consumeTranscript' | 'getState' | 'transactWith'
>;

export interface DaemonCopilotHost {
  readonly dataDir: string;
  readonly memoryPolicy: Pick<CoreMemoryPolicyPort, 'policy'>;
  readonly getRepository: () => DaemonCopilotRepository | undefined;
  readonly homeEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly noticeSavedMs?: number;
  readonly log?: (message: string, details?: unknown) => void;
}

export interface DaemonCopilotHostTurn extends SessionHostTurn {
  readonly host: DaemonCopilotHost;
  readonly scope: WorkerAgentTurnScope;
  readonly cwd: string;
  readonly cowork: boolean;
  readonly standaloneHome?: DaemonOpenCodeStandaloneHome;
  readonly route: SessionToolRoute;
  readonly connection: DaemonCopilotConnection;
  readonly environment: Readonly<Record<string, string>>;
  resultTaken(toolUseId: string): boolean;
  readonly promptAccepted: () => void;
  askPerson: CopilotHostPort['interfaceAdapter']['requestUserAnswers'];
  openApprovals(
    input: ProviderApprovalSessionInput,
  ): ProviderApprovalSessionHandle;
}

const NOTICE_SAVED_MS = 3_000;
const NOTICE_POLL_MS = 50;

const digest = (value: unknown): string =>
  createHash('sha256').update(stableStringify(value)).digest('hex');

function writeLog(message: string, details?: unknown): void {
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      component: 'copilot-turns',
      message,
      ...(details instanceof Error && { details: { error: details.name } }),
    })}\n`,
  );
}

const toolShapes = (
  keys: Iterable<string>,
): ReturnType<typeof canopyToolDefinition>[] =>
  [...keys]
    .sort()
    .flatMap((key) =>
      Object.prototype.hasOwnProperty.call(CANOPY_INJECTED_TOOL_REGISTRY, key)
        ? [
            canopyToolDefinition(
              CANOPY_INJECTED_TOOL_REGISTRY[
                key as keyof typeof CANOPY_INJECTED_TOOL_REGISTRY
              ].displayName,
            ),
          ]
        : [],
    );

export function createDaemonCopilotHostPort(
  readTurn: () => DaemonCopilotHostTurn | undefined,
): CopilotHostPort {
  const log = (message: string, details?: unknown): void =>
    (readTurn()?.host.log ?? writeLog)(message, details);
  const current = (member: string): DaemonCopilotHostTurn => {
    const turn = readTurn();
    if (!turn) throw new Error(`Copilot used ${member} outside a chat turn.`);
    return turn;
  };
  const sessionHost: SessionHost = {
    current,
    homeEnvironment: () => readTurn()?.host.homeEnvironment,
    log,
  };
  const chatOf = async (
    { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
    messageId?: string,
  ): Promise<PersistedChatTab | undefined> => {
    const repository = current('getRepository').host.getRepository();
    if (!repository) throw new Error('The chat host has not started.');
    const { tabsFile } = await repository.getState(
      { projectId, worktreeId },
      messageId === undefined
        ? { chatIds: [] }
        : { chatIds: [chatId], messageAnchor: { messageId } },
      { initializeIfMissing: false },
    );
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    return tab?.kind === 'file' ? undefined : tab;
  };
  const openOptions = (
    signal: AbortSignal,
  ): Parameters<DaemonCopilotConnection['open']>[0] => {
    const { scope, environment, cwd } = current('connection');
    return {
      runId: currentAgentWorkerContext()?.runId ?? scope.chatId,
      cwd,
      workspaceId: scope.workspaceId,
      environment,
      signal,
    };
  };

  const proxy = narrow<ProviderMcpHttpProxyService>('copilotMcpHttpProxy', {
    registerCanopyWorktreeSessionRoute: (route) => {
      const own = current('registerCanopyWorktreeSessionRoute').route;
      own.bind(route);
      return Promise.resolve(own.mainUrl);
    },
    unregisterCanopyWorktreeSessionRoute: () => readTurn()?.route.unbind(),
    unregisterRoutesForSession: () => undefined,
    getCanopyWorktreeMcpUrl: () =>
      current('getCanopyWorktreeMcpUrl').route.mainUrl,
    getCanopyWorktreeUiMcpUrl: () =>
      current('getCanopyWorktreeUiMcpUrl').route.uiUrl,
    getCanopyWorktreeRouteAccess: () => {
      const { route, served } = current('getCanopyWorktreeRouteAccess');
      const authorization = `Bearer ${route.token}`;
      return {
        mainAuthorization: authorization,
        uiAuthorization: authorization,
        servesActions: served.has('dispatch_action'),
      };
    },
    setSessionToolCallGate: (_session, gate) =>
      readTurn()?.mcp?.gateWith(AsyncLocalStorage.bind(gate)),
    getMcpCapabilityDigests: (servers) => {
      const refs = current('getMcpCapabilityDigests').mcp?.refs ?? [];
      return Object.fromEntries(
        Object.keys(servers)
          .sort()
          .map((name) => [name, digest([name, refs])]),
      );
    },
    getCanopyCapabilityDefinitions: () => {
      const { served } = current('getCanopyCapabilityDefinitions');
      const main = toolShapes(served) as unknown as ReturnType<
        ProviderMcpHttpProxyService['getCanopyCapabilityDefinitions']
      >['main'];
      return { main, ui: [] };
    },
  });

  return Object.freeze<CopilotHostPort>({
    logging: Object.freeze({
      info: () => undefined,
      warn: (message: string, context?: unknown) => log(message, context),
      error: (message: string, context?: unknown) => log(message, context),
    }),
    interfaceAdapter: narrow<CopilotHostPort['interfaceAdapter']>(
      'copilotInterfaceAdapter',
      {
        createApprovalSession: (_port, input) =>
          current('createApprovalSession').openApprovals(input),
        requestUserAnswers: (...asked) =>
          current('requestUserAnswers').askPerson(...asked),
      },
    ),
    workerContext: Object.freeze({ assertAgentWorkerContext }),
    connection: Object.freeze<CopilotHostPort['connection']>({
      openManagedCopilotRuntime: ({ signal }) =>
        current('openManagedCopilotRuntime').connection.open(
          openOptions(signal),
        ),
      assertCopilotConnectionGeneration: () =>
        current('assertCopilotConnectionGeneration').connection.assertCurrent(),
      assertCopilotModelAvailable: (
        model,
        signal = AbortSignal.timeout(45_000),
      ) =>
        current('assertCopilotModelAvailable').connection.model(
          model,
          openOptions(signal),
        ),
    }),
    approvals: Object.freeze<CopilotHostPort['approvals']>({
      authorizeCursorMcpTool,
      authorizeCopilotNativeTool,
      deferredToolsReloadCoordinator: narrow<
        CopilotHostPort['approvals']['deferredToolsReloadCoordinator']
      >('copilotDeferredTools', {
        markToolResultDelivered: (_chat, toolUseId) =>
          readTurn()?.resultTaken(toolUseId) === true,
      }),
    }),
    mcp: Object.freeze({ getMcpHttpProxyService: () => proxy }),
    delegation: narrow<CopilotHostPort['delegation']>('copilotDelegation', {
      managedDelegationEnabled: () => false,
    }),
    tools: Object.freeze(createSessionToolPrompts(sessionHost)),
    plugins: createSessionPlugins(sessionHost),
    workspace: Object.freeze<CopilotHostPort['workspace']>({
      isCoworkWorkspace: () => current('isCoworkWorkspace').cowork,
      getWorktreeDataDir: (projectId, worktreeId) =>
        daemonOpenCodeDataDir(
          current('getWorktreeDataDir').host.dataDir,
          projectId,
          worktreeId,
        ),
      resolveWorktreeTargetIds: () =>
        current('resolveWorktreeTargetIds').standaloneHome ?? null,
      readPreferencesFile: () =>
        Promise.resolve(current('readPreferencesFile').preferences),
      resolveLocalMemoryPolicy: ({ projectId, worktreeId }) =>
        current('resolveLocalMemoryPolicy').host.memoryPolicy.policy({
          projectId,
          worktreeId,
        }),
      createTranscriptForkContext: (_target, providerLabel, markerName) => {
        const { scope, host, promptAccepted } = current(
          'createTranscriptForkContext',
        );
        const fork = new TranscriptForkContextFrom(
          {
            tab: (): ReturnType<typeof chatOf> => chatOf(scope),
            fullTab: async (): ReturnType<typeof chatOf> => {
              const tab = await chatOf(scope);
              const repository = host.getRepository();
              if (!tab || !repository) return undefined;
              const { messages } = await readCodexChatMessages(
                repository,
                scope,
              );
              return { ...tab, messages };
            },
          },
          providerLabel,
          markerName ?? 'fork-context-delivered',
        );
        const promptHasAllMessages = async (): Promise<boolean> => {
          const tab = await chatOf(scope);
          return (
            tab?.providerSwitchSeedPending === true &&
            tab.providerType === 'copilot'
          );
        };
        const context: typeof fork.context = async (
          profile,
          sessionId,
          messageId,
        ) => {
          if (!(await promptHasAllMessages()))
            return fork.context(profile, sessionId, messageId);
          await fork.delivered(profile, sessionId);
          return { prompt: '', attachmentPaths: [] };
        };
        return {
          context,
          prompt: async (...asked) => (await context(...asked)).prompt,
          delivered: (...given) => fork.delivered(...given),
          promptAccepted,
        };
      },
      hasTranscriptMessage: async (_chat, _chatId, messageId) => {
        const { scope, host } = current('hasTranscriptMessage');
        const until =
          performance.now() + (host.noticeSavedMs ?? NOTICE_SAVED_MS);
        for (;;) {
          const tab = await chatOf(scope, messageId);
          if (tab?.messages.some(({ id }) => id === messageId)) return true;
          if (performance.now() >= until) return false;
          await sleep(NOTICE_POLL_MS);
        }
      },
    }),
  });
}
