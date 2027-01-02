import { setImmediate as nextLoopTurn } from 'node:timers/promises';
import { hasClaudeRuntimeHostPort } from '@canopy/core-runtime/node/agent/providers/claude';
import type { CodexSettingsQuestion } from './codex-settings-question';
import type { ClaudeModSurfaceCommandArgs } from '@canopy/protocol/extension-ui';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import {
  createInProcessExecutionHostChannelPair,
  type InProcessExecutionHostLauncher,
} from '@canopy/core-platform/execution-host/in-process-channel';
import {
  createDaemonCodexBackgroundWork,
  createDaemonCodexAccountModels,
  DaemonAgentTurnRefusedError,
  startInProcessDaemonAgentHost,
  type CodexTurnLease,
  type InProcessDaemonAgentHostOptions,
} from '@canopy/execution-engine/node/agent-host/daemon-host/in-process';
import type { CodexTurnApprovalSession } from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';
import type {
  CanopyAgentCustodyMode,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonClaudeTurnHarnessOptions } from './agent-claude-turn-harness';
import type {
  DaemonClaudePlanIsolation,
  DaemonClaudePluginSessions,
} from './agent-claude-plugin-sessions';
import type { DaemonStoredApprovalModeReader } from './agent-turn-approval-mode';
import type { DaemonCodexBotMode } from './agent-codex-turn-approvals';
import type { DaemonBotTurnReader } from './bots-turn-origins';
import type { DaemonDelegatedChildrenOptions } from './agent-delegated-children';
import {
  codexTurnSecrets,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import type { DaemonProjectToolCheck } from './project-turn-tools';
import type { DaemonTurnMcp } from './agent-turn-mcp-leases';
import type { DaemonChatToolReloads } from './agent-turn-tool-reload';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import {
  createDaemonProviderHarnesses,
  withDaemonProviderModels,
  type DaemonProviderTurnInputs,
} from './agent-provider-turn-harness';
import { bindDaemonChatCodexBackgroundWork } from './chat-codex-background-work';
import { codexTurnStoppedByPerson } from './chat-turn-person-stops';
import {
  createDaemonPreferenceModelFacts,
  daemonPinnedThinkingLevels,
} from './preference-model-facts';
import {
  claudeTurnKeepsSession,
  daemonClaudeKeptSessions,
  type WorkerAgentApprovalMode,
} from './agent-claude-kept-sessions';
import {
  DAEMON_PROMPT_SUGGESTION_WAIT_MS,
  daemonPromptSuggestionsWanted,
  offerDaemonPromptSuggestion,
} from './agent-claude-suggestions';

export {
  agentPluginFolderIncompatibility,
  claudeHomeMcpNames,
  claudePluginListRefusal,
  claudePluginSkillNames,
  claudeTurnMcpServers,
  codexTurnMcpServers,
  createGatedTurnMcp,
  DaemonAgentTurnRefusedError,
  loadAccountCodexModelCatalog,
  publishCodexTurnFolders,
  readCodexSignIn,
  turnMcpServers,
  withoutCodexPluginServers,
  type CodexTurnCapabilityRoots,
  type DaemonCodexOpenedThread,
  type GatedTurnMcp,
  type PluginListUser,
  type TurnMcpServers,
  type InProcessDaemonAgentHostOptions,
  type TurnContinuation,
  type TurnContinuations,
} from '@canopy/execution-engine/node/agent-host/daemon-host/in-process';

export type DaemonAgentHostTestComposition = Pick<
  InProcessDaemonAgentHostOptions,
  'helpers' | 'harness' | 'serve' | 'codex' | 'spawn' | 'teardownGraceMs'
>;

export async function runDaemonClaudeModSurfaceCommand(
  args: ClaudeModSurfaceCommandArgs,
): Promise<void> {
  if (!hasClaudeRuntimeHostPort()) return;
  const { runClaudeModSurfaceCommand } =
    await import('./agent-claude-turn-harness');
  await Promise.race([runClaudeModSurfaceCommand(args), nextLoopTurn()]);
}

type ClaudeHarness = NonNullable<
  InProcessDaemonAgentHostOptions['claudeHarness']
>;
export type DaemonHostedTurnHarness = ClaudeHarness;

const codexBackgroundWork = createDaemonCodexBackgroundWork();
bindDaemonChatCodexBackgroundWork(codexBackgroundWork);

const codexAccountModels = createDaemonCodexAccountModels();

export const readDaemonCodexAccountModels = (
  signal?: AbortSignal,
): Promise<ReadonlySet<string> | null> => codexAccountModels.read(signal);

const hostModelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});

export type DaemonClaudeTurnInputs = Omit<
  DaemonClaudeTurnHarnessOptions,
  'dataDir' | 'resolveCwd'
>;

function lazyClaudeHarness(
  options: DaemonClaudeTurnHarnessOptions,
): ClaudeHarness {
  let harness: Promise<ClaudeHarness> | undefined;
  const load = (): Promise<ClaudeHarness> =>
    (harness ??= import('./agent-claude-turn-harness').then((module) =>
      module.createDaemonClaudeTurnHarness(options),
    ));
  return {
    prepare: async (params, signal) =>
      (await load()).prepare?.(params, signal) ?? null,
    run: async (input) => (await load()).run(input),
  };
}

export interface DaemonClaudePluginInputs {
  readonly roots: readonly string[];
  readonly skillRoots?: readonly string[];
  readonly storedSession?: (
    scope: WorkerAgentTurnScope,
  ) => Promise<string | null>;
  readonly savedApproval?: (
    scope: WorkerAgentTurnScope,
  ) => Promise<WorkerAgentApprovalMode | undefined>;
  resolve(
    scope: WorkerAgentTurnScope,
    signal: AbortSignal,
    turnRunId?: string,
  ): Promise<readonly unknown[] | null>;
  readonly mcpServers?: (turnRunId: string) => DaemonTurnMcp | undefined;
  readonly leftOutMarks?: (
    turnRunId: string,
  ) => ReadonlySet<string> | undefined;
}

export function lazyClaudeHarnessWithPlugins(
  options: DaemonClaudeTurnHarnessOptions,
  plugins: DaemonClaudePluginInputs,
  lifetime: AbortSignal,
): ClaudeHarness & { close(): Promise<void> } {
  const harness = lazyClaudeHarness(options);
  let sessions: Promise<DaemonClaudePluginSessions> | undefined;
  const load = (): Promise<DaemonClaudePluginSessions> =>
    (sessions ??= import('./agent-claude-plugin-sessions').then((module) =>
      module.createDaemonClaudePluginSessions({
        ...options,
        pluginRoots: plugins.roots,
        ...(plugins.skillRoots && { skillRoots: plugins.skillRoots }),
        storedSession: plugins.storedSession,
        savedApproval: plugins.savedApproval,
        ...(plugins.mcpServers && { mcpServers: plugins.mcpServers }),
        ...(plugins.leftOutMarks && { leftOutMarks: plugins.leftOutMarks }),
        signal: lifetime,
      }),
    ));
  const routed = new Map<
    string,
    {
      readonly unlisten: () => void;
      readonly isolation?: DaemonClaudePlanIsolation;
    }
  >();
  const routeTurn = (
    turnRunId: string,
    signal: AbortSignal,
    isolation?: DaemonClaudePlanIsolation,
  ): void => {
    const forget = (): void => void routed.delete(turnRunId);
    signal.addEventListener('abort', forget, { once: true });
    routed.set(turnRunId, {
      unlisten: () => signal.removeEventListener('abort', forget),
      ...(isolation && { isolation }),
    });
  };
  lifetime.addEventListener(
    'abort',
    () =>
      void daemonClaudeKeptSessions()
        .close()
        .catch(() => undefined),
    { once: true },
  );
  return {
    prepare: async (params, signal) => {
      const list = await plugins
        .resolve(params.scope, signal, params.turnRunId)
        .catch(async (error: unknown) => {
          if (sessions) await (await sessions).release(params);
          throw error;
        });
      const mcp = plugins.mcpServers?.(params.turnRunId);
      const carries = (list?.length ?? 0) > 0 || mcp !== undefined;
      const planned =
        carries && params.launch?.mode.planMode === true
          ? await (
              await import('./agent-claude-plugin-sessions')
            ).daemonClaudePlanIsolation(list ?? [], plugins, mcp)
          : undefined;
      if (typeof planned === 'string') return planned;
      const routedList =
        !planned && carries
          ? (list ?? [])
          : plugins.roots.length > 0 && claudeTurnKeepsSession(params)
            ? (list ?? [])
            : undefined;
      if (routedList) {
        const refusal = await (
          await load()
        ).prepare(params, routedList, signal);
        if (refusal === null) routeTurn(params.turnRunId, signal);
        return refusal;
      }
      if (sessions) {
        const loaded = await sessions;
        if (loaded.holds(params)) {
          const keptChat = {
            projectId: params.scope.workspaceId,
            worktreeId: params.scope.worktreeId,
            chatId: params.scope.chatId,
          };
          const kept = daemonClaudeKeptSessions();
          const textOnly =
            params.launch?.prompt.blocks.every(
              (block) => block.type === 'text',
            ) === true;
          if (kept.isKept(keptChat) && !textOnly)
            return (await import('./agent-claude-turn-harness'))
              .DAEMON_CLAUDE_CHAT_BUSY;
          if (kept.isKept(keptChat) && kept.hasLiveWork(keptChat))
            return (await import('./agent-claude-turn-harness'))
              .DAEMON_CLAUDE_CHAT_BUSY;
          if (kept.isKept(keptChat) && !kept.wakeRunning(keptChat))
            await kept.end(
              keptChat,
              params.launch?.mode.planMode === true ? 'plan' : 'new-session',
            );
          const busy = await loaded.release(params);
          if (busy !== null) return busy;
        }
      }
      const refusal = (await harness.prepare?.(params, signal)) ?? null;
      if (refusal === null && planned)
        routeTurn(params.turnRunId, signal, planned);
      return refusal;
    },
    run: async (input) => {
      const route = routed.get(input.params.turnRunId);
      if (!route) return harness.run(input);
      routed.delete(input.params.turnRunId);
      route.unlisten();
      return route.isolation
        ? harness.run({ ...input, isolation: route.isolation })
        : (await load()).run(input);
    },
    close: async () => {
      await Promise.all([
        sessions ? (await sessions).close() : undefined,
        daemonClaudeKeptSessions().close(),
      ]);
    },
  };
}

export type DaemonCodexTurnLease = CodexTurnLease;

export type DaemonProviderTurnHarness = NonNullable<
  InProcessDaemonAgentHostOptions['providerHarnesses']
>[string];

export interface DaemonCodexTurnInputs extends DaemonCodexBotMode {
  readonly approvals: DaemonChatTurnApprovalPort;
  readonly turnStarter: DaemonTurnStarterReader;
  readonly checkProjectTool?: DaemonProjectToolCheck;
  readonly onToolCheckError?: (error: unknown) => void;
  readonly botTurn?: DaemonBotTurnReader;
  readonly storedMode?: DaemonStoredApprovalModeReader;
  readonly proposePlan: NonNullable<
    InProcessDaemonAgentHostOptions['codexPlans']
  >;
  readonly childFrames?: InProcessDaemonAgentHostOptions['codexChildFrames'];
  readonly childWatch?: InProcessDaemonAgentHostOptions['codexChildWatch'];
  readonly onChildrenEnded?: InProcessDaemonAgentHostOptions['onCodexChildrenEnded'];
  readonly secrets?: DaemonTurnSecrets;
  readonly tools?: InProcessDaemonAgentHostOptions['codexTools'];
  readonly lease?: InProcessDaemonAgentHostOptions['codexLease'];
  readonly holdLease?: InProcessDaemonAgentHostOptions['codexHoldLease'];
  readonly localTurn?: InProcessDaemonAgentHostOptions['codexLocalTurn'];
  readonly capabilityRoots?: InProcessDaemonAgentHostOptions['codexCapabilityRoots'];
  readonly mcpServers?: InProcessDaemonAgentHostOptions['codexMcpServers'];
  readonly leftOut?: InProcessDaemonAgentHostOptions['codexLeftOut'];
  readonly hostTools?: InProcessDaemonAgentHostOptions['codexHostTools'];
  readonly projectEnvironment?: InProcessDaemonAgentHostOptions['codexProjectEnvironment'];
  readonly leftWork?: InProcessDaemonAgentHostOptions['codexLeftWork'];
}

export type DaemonDelegatedChildInputs = Omit<
  DaemonDelegatedChildrenOptions,
  | 'dataRoot'
  | 'secureDataRoot'
  | 'environment'
  | 'codex'
  | 'claude'
  | 'temporaryRoot'
> & {
  readonly ownedChildAddon?: string;
};

type ChildHarness = NonNullable<InProcessDaemonAgentHostOptions['subagents']>;

function lazyDelegatedChildren(
  { ownedChildAddon, ...inputs }: DaemonDelegatedChildInputs,
  host: Pick<
    DaemonDelegatedChildrenOptions,
    'dataRoot' | 'secureDataRoot' | 'environment'
  >,
): ChildHarness {
  return (codex) => {
    let harness: Promise<ReturnType<ChildHarness>> | undefined;
    return {
      run: async (input) => {
        harness ??= import('./agent-delegated-children').then((module) =>
          module.createDaemonDelegatedChildren({
            ...inputs,
            ...host,
            codex,
            claude: module.daemonClaudeChildHost(ownedChildAddon),
          }),
        );
        return (await harness).run(input);
      },
    };
  };
}

export function launchInProcessDaemonAgentHost(options: {
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string>>;
  readonly resolveCwd?: InProcessDaemonAgentHostOptions['resolveCwd'];
  readonly agentCustody?: CanopyAgentCustodyMode;
  readonly claude?: DaemonClaudeTurnInputs;
  readonly codexHistory?: InProcessDaemonAgentHostOptions['codexHistory'];
  readonly codex?: DaemonCodexTurnInputs;
  readonly children?: DaemonDelegatedChildInputs;
  readonly noteConfinedWrites?: InProcessDaemonAgentHostOptions['noteConfinedWrites'];
  readonly codexSettings?: Pick<
    CodexSettingsQuestion,
    'check' | 'waitUntilAgreed' | 'notSent'
  >;
  readonly providers?: DaemonProviderTurnInputs;
  readonly claudePlugins?: DaemonClaudePluginInputs;
  readonly continuations?: InProcessDaemonAgentHostOptions['continuations'];
  readonly toolReloads?: Pick<
    DaemonChatToolReloads,
    'acknowledge' | 'delivered' | 'wrap'
  >;
  readonly processes?: InProcessDaemonAgentHostOptions['processes'];
  readonly composition?: DaemonAgentHostTestComposition;
}): InProcessExecutionHostLauncher {
  const { host, launcher } = createInProcessExecutionHostChannelPair();
  const claudeOptions: DaemonClaudeTurnHarnessOptions | undefined =
    options.resolveCwd && options.claude
      ? {
          ...options.claude,
          dataDir: options.dataRoot,
          resolveCwd: options.resolveCwd,
        }
      : undefined;
  let channel: ConnectedExecutionHostChannel = host;
  let claudeHarness: ClaudeHarness | undefined =
    claudeOptions && lazyClaudeHarness(claudeOptions);
  if (claudeOptions && options.claudePlugins) {
    const lifetime = new AbortController();
    const withPlugins = lazyClaudeHarnessWithPlugins(
      claudeOptions,
      options.claudePlugins,
      lifetime.signal,
    );
    claudeHarness = withPlugins;
    host.onDisconnect(() => lifetime.abort());
    channel = {
      postMessage: (message): void => host.postMessage(message),
      on: (event, listener): unknown => host.on(event, listener),
      once: (event, listener): unknown => host.once(event, listener),
      exit: (code): void => {
        lifetime.abort();
        void withPlugins
          .close()
          .catch(() => undefined)
          .then(() => host.exit(code));
      },
      congested: (): boolean => host.congested(),
      onceDrained: (listener): void => host.onceDrained(listener),
      onDisconnect: (handler): void => host.onDisconnect(handler),
    };
  } else if (claudeOptions) {
    const endKept = (): Promise<void> =>
      daemonClaudeKeptSessions()
        .close()
        .catch(() => undefined);
    host.onDisconnect(() => void endKept());
    channel = {
      postMessage: (message): void => host.postMessage(message),
      on: (event, listener): unknown => host.on(event, listener),
      once: (event, listener): unknown => host.once(event, listener),
      exit: (code): void => {
        void endKept().then(() => host.exit(code));
      },
      congested: (): boolean => host.congested(),
      onceDrained: (listener): void => host.onceDrained(listener),
      onDisconnect: (handler): void => host.onDisconnect(handler),
    };
  }
  const { codex, providers, resolveCwd, toolReloads } = options;
  const providerHarnesses =
    providers &&
    resolveCwd &&
    createDaemonProviderHarnesses({
      ...providers,
      dataRoot: options.dataRoot,
      ...(options.secureDataRoot !== undefined && {
        secureDataRoot: options.secureDataRoot,
      }),
      os: options.os,
      environment: options.environment,
      ...(options.agentCustody && { agentCustody: options.agentCustody }),
      ...(options.processes && { processes: options.processes }),
      ...(claudeOptions && { claude: claudeOptions }),
      turnRefused: (reason) => new DaemonAgentTurnRefusedError(reason),
      ...(options.continuations && { continuations: options.continuations }),
      ...(toolReloads && { toolReloads }),
      resolveCwd,
    });
  const codexSecrets =
    codex?.secrets && codexTurnSecrets(codex.secrets, codex.turnStarter);
  const claudeReloads =
    claudeHarness && options.toolReloads?.wrap(claudeHarness);
  startInProcessDaemonAgentHost({
    channel,
    dataRoot: options.dataRoot,
    ...(options.secureDataRoot !== undefined && {
      secureDataRoot: options.secureDataRoot,
    }),
    os: options.os,
    environment: options.environment,
    ...(options.noteConfinedWrites && {
      noteConfinedWrites: options.noteConfinedWrites,
    }),
    ...(options.codexSettings && {
      checkCodexSettings: options.codexSettings.check,
      askForCodexSettings: ({
        scope: { workspaceId: projectId, worktreeId, chatId },
        ...turn
      }): Promise<boolean> =>
        options.codexSettings?.waitUntilAgreed({
          ...turn,
          chat: { projectId, worktreeId, chatId },
        }) ?? Promise.resolve(false),
      tellCodexNotSent: ({
        scope: { workspaceId: projectId, worktreeId, chatId },
        messageId,
      }): void =>
        options.codexSettings?.notSent({
          chat: { projectId, worktreeId, chatId },
          messageId,
        }),
    }),
    ...(options.resolveCwd && { resolveCwd: options.resolveCwd }),
    ...(options.continuations && { continuations: options.continuations }),
    codexSuggestions: {
      wanted: daemonPromptSuggestionsWanted,
      offer: (suggestion) =>
        offerDaemonPromptSuggestion(suggestion, (hidden) => ({
          value: hidden,
        })),
      limitMs: DAEMON_PROMPT_SUGGESTION_WAIT_MS,
    },
    codexBackgroundWork,
    codexStoppedByPerson: codexTurnStoppedByPerson,
    codexAccountModels,
    ...(codex && {
      codexApprovals: async (turn): Promise<CodexTurnApprovalSession> =>
        (
          await import('./agent-codex-turn-approvals')
        ).openDaemonCodexTurnApprovals(
          {
            port: codex.approvals,
            turnStarter: codex.turnStarter,
            ...(codex.checkProjectTool && {
              checkProjectTool: codex.checkProjectTool,
            }),
            ...(codex.onToolCheckError && {
              onToolCheckError: codex.onToolCheckError,
            }),
            ...(codex.botTurn && { botTurn: codex.botTurn }),
            ...(codex.storedMode && { storedMode: codex.storedMode }),
            ...(codex.botGoesOn && { botGoesOn: codex.botGoesOn }),
            ...(codex.onBotModeSaved && {
              onBotModeSaved: codex.onBotModeSaved,
            }),
            dataRoot: options.dataRoot,
            ...(codexSecrets && { hide: codexSecrets(turn).hide }),
            ...(codex.localTurn?.(turn.turnRunId) && {
              shownProvider: 'ollama' as const,
            }),
          },
          turn,
        ),
      codexPlans: codex.proposePlan,
      ...(codex.childFrames && { codexChildFrames: codex.childFrames }),
      ...(codex.childWatch && { codexChildWatch: codex.childWatch }),
      ...(codex.onChildrenEnded && {
        onCodexChildrenEnded: codex.onChildrenEnded,
      }),
      ...(codexSecrets && { codexSecrets }),
      ...(codex.tools && { codexTools: codex.tools }),
      ...(toolReloads &&
        codex.tools && {
          wrapCodex: (
            turn: NonNullable<InProcessDaemonAgentHostOptions['harness']>,
          ): NonNullable<InProcessDaemonAgentHostOptions['harness']> => {
            const wrapped = toolReloads.wrap({
              run: turn.run.bind(turn),
              prepare: async (params, signal) =>
                (await turn.prepare?.(params, signal)) ??
                turn.refusal?.(params) ??
                null,
            });
            return { ...turn, run: wrapped.run.bind(wrapped) };
          },
        }),
      ...(codex.lease && { codexLease: codex.lease }),
      ...(codex.holdLease && { codexHoldLease: codex.holdLease }),
      ...(codex.localTurn && { codexLocalTurn: codex.localTurn }),
      ...(codex.capabilityRoots && {
        codexCapabilityRoots: codex.capabilityRoots,
      }),
      ...(codex.mcpServers && { codexMcpServers: codex.mcpServers }),
      ...(codex.leftOut && { codexLeftOut: codex.leftOut }),
      ...(codex.hostTools && { codexHostTools: codex.hostTools }),
      ...(codex.projectEnvironment && {
        codexProjectEnvironment: codex.projectEnvironment,
      }),
      ...(codex.leftWork && { codexLeftWork: codex.leftWork }),
    }),
    ...(claudeHarness && {
      claudeHarness: claudeReloads
        ? {
            ...(claudeHarness.prepare && {
              prepare: claudeHarness.prepare.bind(claudeHarness),
            }),
            run: claudeReloads.run.bind(claudeReloads),
          }
        : claudeHarness,
    }),
    ...(options.children && {
      subagents: lazyDelegatedChildren(options.children, {
        dataRoot: options.dataRoot,
        ...(options.secureDataRoot !== undefined && {
          secureDataRoot: options.secureDataRoot,
        }),
        environment: options.environment,
      }),
    }),
    ...(options.processes && { processes: options.processes }),
    ...(options.codexHistory && { codexHistory: options.codexHistory }),
    ...(providerHarnesses && { providerHarnesses }),
    executionHarness: withDaemonProviderModels((model) =>
      hostModelFacts.executionHarness(model),
    ),
    codexThinkingLevels: daemonPinnedThinkingLevels,
    ...(options.agentCustody && { agentCustody: options.agentCustody }),
    ...options.composition,
  });
  return launcher;
}
