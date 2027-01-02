import { join } from 'node:path';
import type {
  OpenCodeExecutionRuntimeHandle,
  OpenCodeExecutionRuntimeInput,
  OpenCodeHostPort,
} from '@canopy/core-runtime/node/agent/providers/opencode';
import type {
  ProviderApprovalSessionHandle,
  ProviderApprovalSessionInput,
  ProviderMcpHttpProxyService,
} from '@canopy/core-runtime/node/agent/providers/shared';
import type { CoreMemoryPolicyPort } from '@canopy/core-runtime/node/memory';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { AgentProviderHostTypeAugmentationsLoaded } from '@canopy/desktop-shared/node/agent/providers/host-type-augmentations';
import { authorizeCursorMcpTool } from '@canopy/desktop-shared/node/approvals/app-mcp-tool-approval';
import {
  assertAgentWorkerContext,
  currentAgentWorkerContext,
} from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { createCliOpenCodeSchemaValidator } from '@canopy/desktop-shared/node/opencode/cli-schema-validation';
import type { OpenCodeSchemaValidator } from '@canopy/desktop-shared/node/opencode/schema-validation';
import { spawnProviderProcessDirect } from '@canopy/desktop-shared/node/provider-process/spawn';
import {
  buildDeferredToolsGuidance,
  buildLedgerPlanModeInstruction,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/prompt';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type {
  WorkerAgentTurnCapabilities,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { narrow } from './agent-claude-host-ports';
import {
  createSessionPlugins,
  createSessionToolPrompts,
  type SessionHost,
} from './agent-session-host-parts';
import type { GatedTurnMcp, TurnContinuations } from './agent-host-in-process';
import type { SessionToolRoute } from './agent-session-turn-parts';
import { readCodexChatMessages } from './codex-chat-messages';
import type { DaemonChatToolReloads } from './agent-turn-tool-reload';

export type _DaemonOpenCodeAugmentations =
  AgentProviderHostTypeAugmentationsLoaded;

export type DaemonOpenCodeRuntimeHandle = OpenCodeExecutionRuntimeHandle & {
  readonly abandoned?: AbortSignal;
};

export type DaemonOpenCodeConnection = Omit<
  OpenCodeHostPort['connection'],
  'openExecutionRuntime'
> & {
  openExecutionRuntime(
    input: OpenCodeExecutionRuntimeInput & {
      readonly scope?: WorkerAgentTurnScope;
    },
  ): Promise<DaemonOpenCodeRuntimeHandle>;
};

export type DaemonOpenCodePlanRequest = Parameters<
  OpenCodeHostPort['workspace']['publishOpenCodePlanProposal']
>[0];

export type DaemonOpenCodeRepository = Pick<
  ChatStateV2Repository,
  'consumeTranscript' | 'getState' | 'transactWith'
>;

export type DaemonOpenCodeToolRoute = SessionToolRoute;

export interface DaemonOpenCodeStandaloneHome {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonOpenCodeHost {
  readonly dataDir: string;
  readonly connection: DaemonOpenCodeConnection;
  readonly memoryPolicy: Pick<CoreMemoryPolicyPort, 'policy'>;
  readonly getRepository: () => DaemonOpenCodeRepository | undefined;
  readonly homeEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly validateSchema?: OpenCodeSchemaValidator;
  readonly continuations?: Pick<TurnContinuations, 'delivered'>;
  readonly toolReloads?: Pick<DaemonChatToolReloads, 'delivered'>;
  readonly log?: (message: string, details?: unknown) => void;
}

export interface DaemonOpenCodeHostTurn {
  readonly host: DaemonOpenCodeHost;
  readonly scope: WorkerAgentTurnScope;
  readonly cowork: boolean;
  readonly standaloneHome?: DaemonOpenCodeStandaloneHome;
  readonly preferences: PreferencesData;
  readonly served: ReadonlySet<CanopyToolKey>;
  readonly route: DaemonOpenCodeToolRoute;
  readonly inherited?: WorkerAgentTurnCapabilities['plugins'];
  readonly capabilities: Pick<
    WorkerAgentTurnCapabilities,
    'skills' | 'plugins'
  >;
  readonly mcp?: GatedTurnMcp;
  openApprovals(
    input: ProviderApprovalSessionInput,
  ): ProviderApprovalSessionHandle;
  proposePlan(request: DaemonOpenCodePlanRequest): Promise<void>;
  runtimeOpened(handle: DaemonOpenCodeRuntimeHandle): void;
}

export class DaemonOpenCodeTurnOverError extends Error {
  constructor(member: string) {
    super(`OpenCode used ${member} outside a chat turn.`);
    this.name = 'DaemonOpenCodeTurnOverError';
  }
}

function describe(details: unknown): unknown {
  if (details instanceof Error) return { error: details.name };
  return typeof details === 'string' ? undefined : details;
}

function writeLog(message: string, details?: unknown): void {
  const shown = describe(details);
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      component: 'opencode-turns',
      message,
      ...(shown !== undefined && { details: shown }),
    })}\n`,
  );
}

export function daemonOpenCodeDataDir(
  dataDir: string,
  projectId: string,
  worktreeId: string,
): string {
  const kind = classifyChatScopeProject(projectId);
  const container =
    kind === 'bot' || kind === 'code_review' || kind === 'plan_explore'
      ? 'app-workspaces'
      : 'workspaces';
  return join(
    dataDir,
    container,
    projectId,
    'worktree-data',
    worktreeStorageKey(projectId, worktreeId),
  );
}

export function createDaemonOpenCodeHostPort(
  readTurn: () => DaemonOpenCodeHostTurn | undefined,
): OpenCodeHostPort {
  const log = (message: string, details?: unknown): void =>
    (readTurn()?.host.log ?? writeLog)(message, details);
  const current = (member: string): DaemonOpenCodeHostTurn => {
    const turn = readTurn();
    if (!turn) throw new DaemonOpenCodeTurnOverError(member);
    return turn;
  };
  const repository = (): DaemonOpenCodeRepository => {
    const composed = current('getRepository').host.getRepository();
    if (!composed) throw new Error('The chat host has not started.');
    return composed;
  };
  let validator: OpenCodeSchemaValidator | undefined;
  const sessionHost: SessionHost = {
    current,
    homeEnvironment: () => readTurn()?.host.homeEnvironment,
    log,
  };

  const proxy = narrow<ProviderMcpHttpProxyService>('openCodeMcpHttpProxy', {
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
    setSessionToolCallGate: (_session, gate) => readTurn()?.mcp?.gateWith(gate),
  });

  return Object.freeze<OpenCodeHostPort>({
    logging: Object.freeze({
      info: () => undefined,
      warn: (message: string, context?: unknown) => log(message, context),
      error: (message: string, context?: unknown) => log(message, context),
    }),
    interfaceAdapter: narrow<OpenCodeHostPort['interfaceAdapter']>(
      'openCodeInterfaceAdapter',
      {
        createApprovalSession: (_port, input) =>
          current('createApprovalSession').openApprovals(input),
        presentPlanExit: () => undefined,
      },
    ),
    workerContext: Object.freeze({
      assertAgentWorkerContext,
      currentAgentWorkerContext,
      spawnProviderProcess: (
        request: Parameters<typeof spawnProviderProcessDirect>[0],
      ) => spawnProviderProcessDirect(request),
    }),
    connection: Object.freeze<OpenCodeHostPort['connection']>({
      openExecutionRuntime: async (input) => {
        const turn = current('openExecutionRuntime');
        const handle = await turn.host.connection.openExecutionRuntime({
          ...input,
          scope: turn.scope,
        });
        turn.runtimeOpened(handle);
        return handle;
      },
      assertOpenCodeConnectionGeneration: (generation) =>
        current(
          'assertOpenCodeConnectionGeneration',
        ).host.connection.assertOpenCodeConnectionGeneration(generation),
      resolveSessionAiCreditsAttribution: (session) =>
        current(
          'resolveSessionAiCreditsAttribution',
        ).host.connection.resolveSessionAiCreditsAttribution(session),
    }),
    approvals: Object.freeze({
      authorizeCursorMcpTool,
      deferredToolsReloadCoordinator: narrow<
        OpenCodeHostPort['approvals']['deferredToolsReloadCoordinator']
      >('openCodeDeferredTools', {
        markOpenCodeResultDelivered: (_chat, requestId) => {
          const turn = readTurn();
          return (
            turn?.host.continuations?.delivered?.(requestId) === true ||
            turn?.host.toolReloads?.delivered(turn.scope, requestId) === true
          );
        },
      }),
    }),
    mcp: narrow<OpenCodeHostPort['mcp']>('openCodeMcp', {
      sessionRouteToken: () => current('sessionRouteToken').route.token,
      getMcpHttpProxyService: () => proxy,
      getStdioMcpBroker: () => {
        const { mcp } = current('getStdioMcpBroker');
        return mcp
          ? Promise.resolve(mcp.broker)
          : Promise.reject(new Error('This turn has no MCP servers.'));
      },
      validateOpenCodeMcpSchema: (schema, input, signal) =>
        (
          readTurn()?.host.validateSchema ??
          (validator ??= createCliOpenCodeSchemaValidator())
        )(schema, input, signal),
    }),
    delegation: narrow<OpenCodeHostPort['delegation']>('openCodeDelegation', {
      managedDelegationEnabled: () => false,
    }),
    tools: narrow<OpenCodeHostPort['tools']>('openCodeTools', {
      mayExposeLedgerTools: () =>
        readTurn()?.route.ledger?.mayExpose() === true,
      openLedgerChatTools: ({ readSettings }) =>
        readTurn()?.route.ledger?.open({ readSettings }) ??
        Promise.resolve(null),
      ...createSessionToolPrompts(sessionHost),
      buildDeferredToolsGuidance,
      buildLedgerPlanModeInstruction,
      chatVisualsPromptEligible: () =>
        readTurn()?.served.has('show_visual') === true,
      openTurnLedger: () => ({
        record: () => undefined,
        forget: () => undefined,
        close: () => undefined,
      }),
    }),
    plugins: createSessionPlugins(sessionHost),
    workspace: Object.freeze<OpenCodeHostPort['workspace']>({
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
      readChatTabsFile: async (projectId, worktreeId) => ({
        tabs: (
          await repository().getState(
            { projectId, worktreeId },
            { chatIds: [] },
          )
        ).tabsFile.tabs,
      }),
      readChatTranscript: async (workspaceId, worktreeId, chatId) =>
        (
          await readCodexChatMessages(repository(), {
            workspaceId,
            worktreeId,
            chatId,
          })
        ).messages,
      publishOpenCodePlanProposal: (request) =>
        current('publishOpenCodePlanProposal').proposePlan(request),
      recordSessionDiagnostic: ({ kind, opencodeUpdates }) =>
        log(kind, opencodeUpdates),
    }),
  });
}
