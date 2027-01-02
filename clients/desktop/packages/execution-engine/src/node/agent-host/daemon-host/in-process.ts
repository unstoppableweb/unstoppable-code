import { createDaemonSubagentHarness } from './subagent-harness';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  continuingTurnHarness,
  type TurnContinuation,
  type TurnContinuations,
} from './continuing-turn';

export { loadAccountCodexModelCatalog } from '../../codex-runtime/bundled-model-catalog';
export { agentPluginFolderIncompatibility } from '../../plugins/agent-plugin-compatibility';
export { DaemonAgentTurnRefusedError } from './server';
export type { TurnContinuation, TurnContinuations };

import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import type { AgentHostProcesses } from '@canopy/core-runtime/node/agent/process-pid-files';
import type { CanopyAgentCustodyMode } from '@canopy/protocol/canopy-core';
import { createLocalCapabilityRoot } from '../../codex-runtime/capability-root';
import { CodexCapabilityStore } from '../../codex-runtime/capability-store';
import {
  createDaemonAgentHostCodexRuntime,
  type DaemonAgentHostCodexRuntime,
} from './codex-runtime';
import {
  createClaudeHelperHarness,
  createCodexHelperHarness,
  createDaemonHelperHarness,
  restrictCodexHelperRuntime,
  type DaemonHelperClaudeSpawn,
} from './helper-runner';
import type { ClaudeOwnPluginRules } from './claude-own-plugins';
import type { PluginListUser } from './plugin-capable-session';

export type { PluginListUser };
import type { DaemonCodexAccountModels } from './codex-account-models';
import { codexSignInProfile } from './codex-turn-profile';
import {
  createCodexTurnHarness,
  type CodexTurnHarnessOptions,
} from './codex-turn-harness';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import type { CodexThreadHistory } from './codex-thread-history';
import { forkCodexThread } from './codex-thread-fork';
import { createCodexGatewayCatalogs } from './codex-turn-lease';
import {
  createCodexTurnTools,
  type RegisterCodexTurnTools,
} from './codex-canopy-tools';
import type { DaemonCodexBackgroundWork } from './codex-background-work';

export {
  createDaemonCodexBackgroundWork,
  type DaemonCodexBackgroundWork,
} from './codex-background-work';
export type { CodexTurnLease } from './codex-turn-lease';
export { createGatedTurnMcp, type GatedTurnMcp } from './gated-turn-mcp';
export {
  claudeTurnMcpServers,
  codexTurnMcpServers,
  turnMcpServers,
  type TurnMcpServers,
  TurnMcpServersRefusedError,
  withoutCodexPluginServers,
} from './turn-mcp-servers';
import {
  serveDaemonAgentHost,
  type DaemonAgentHelperHarness,
  type DaemonAgentHostServeOptions,
  type DaemonAgentSubagentHarness,
  type DaemonAgentTurnHarness,
} from './server';

export interface DaemonProviderHarness extends DaemonAgentTurnHarness {
  loadsTools?(params: WorkerAgentTurnRunParams): boolean;
}

function continuingProvider(
  provider: DaemonProviderHarness,
  continuations: TurnContinuations | undefined,
): DaemonAgentTurnHarness {
  if (!continuations || !provider.loadsTools) return provider;
  return continuingTurnHarness(provider, {
    watch: (params, asked) =>
      provider.loadsTools?.(params)
        ? continuations.watch(params, asked)
        : (): void => undefined,
  });
}

export const IN_PROCESS_DAEMON_AGENT_HOST_TEARDOWN_GRACE_MS = 2_000;

export type CodexTurnCapabilityRoots = NonNullable<
  ReturnType<NonNullable<CodexTurnHarnessOptions['capabilityRoots']>>
>;

export async function publishCodexTurnFolders(
  dataRoot: string,
  folders: readonly string[],
): Promise<CodexTurnCapabilityRoots> {
  const { roots } = await new CodexCapabilityStore(
    dataRoot,
  ).publishSelectedRoots(
    folders.map((folder) => createLocalCapabilityRoot(folder)),
  );
  return roots;
}

export async function claudePluginSkillNames(
  folders: readonly string[],
): Promise<string[]> {
  const { pluginSkillNames } = await import('./plugin-capable-session');
  return (await Promise.all(folders.map(pluginSkillNames))).flat();
}

export interface ClaudePluginListRefusal {
  readonly reason: string;
  readonly pluginId?: string;
  readonly skill?: string;
  readonly cause: Error;
}

export async function claudeHomeMcpNames(
  folder: string,
  environment: Readonly<Record<string, string | undefined>>,
  ownPlugins?: ClaudeOwnPluginRules,
  ownServersOnly = false,
): Promise<readonly string[]> {
  const [
    { assertClaudeSettingsUsable, claudeHomeMcp },
    { ownServerVariableNames },
  ] = await Promise.all([
    import('./claude-project-settings'),
    import('./claude-home-mcp'),
  ]);
  await assertClaudeSettingsUsable(folder, environment);
  const found = claudeHomeMcp(folder, environment, ownPlugins);
  if (!found) return [];
  return ownServersOnly ? ownServerVariableNames(found) : found.variableNames;
}

export async function claudePluginListRefusal(
  entries: readonly unknown[],
  roots: readonly string[],
  skillRoots: readonly string[],
  usedBy?: PluginListUser,
): Promise<ClaudePluginListRefusal | null> {
  const { validatePluginCapableList, PluginCapableListRefusedError } =
    await import('./plugin-capable-session');
  try {
    await validatePluginCapableList(entries, roots, skillRoots, usedBy);
    return null;
  } catch (error) {
    if (!(error instanceof PluginCapableListRefusedError)) throw error;
    const { reason, pluginId, skill } = error;
    return { reason, pluginId, skill, cause: error };
  }
}

export { createDaemonCodexAccountModels } from './codex-account-models';
export { readCodexSignIn } from './codex-turn-profile';
export type { DaemonCodexOpenedThread } from './codex-background-work';

export interface InProcessDaemonAgentHostOptions {
  readonly channel: ConnectedExecutionHostChannel;
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly os: 'darwin' | 'linux' | 'win32';
  readonly environment: Readonly<Record<string, string>>;
  readonly resolveCwd?: CodexTurnHarnessOptions['resolveCwd'];
  readonly processes?: AgentHostProcesses;
  readonly codexSuggestions?: CodexTurnHarnessOptions['suggestions'];
  readonly codexBackgroundWork?: DaemonCodexBackgroundWork;
  readonly codexLeftWork?: CodexTurnHarnessOptions['leftWork'];
  readonly codexStoppedByPerson?: CodexTurnHarnessOptions['stoppedByPerson'];
  readonly codexAccountModels?: Pick<DaemonCodexAccountModels, 'bind'>;
  readonly codexApprovals?: CodexTurnHarnessOptions['approvals'];
  readonly codexPlans?: CodexTurnHarnessOptions['proposePlan'];
  readonly codexChildFrames?: CodexTurnHarnessOptions['childFrames'];
  readonly codexChildWatch?: CodexTurnHarnessOptions['childWatch'];
  readonly onCodexChildrenEnded?: CodexTurnHarnessOptions['onChildrenEnded'];
  readonly codexSecrets?: CodexTurnHarnessOptions['secrets'];
  readonly codexTools?: RegisterCodexTurnTools;
  readonly codexLease?: CodexTurnHarnessOptions['lease'];
  readonly codexHoldLease?: CodexTurnHarnessOptions['holdLease'];
  readonly codexLocalTurn?: CodexTurnHarnessOptions['localTurn'];
  readonly codexCapabilityRoots?: CodexTurnHarnessOptions['capabilityRoots'];
  readonly codexMcpServers?: CodexTurnHarnessOptions['mcpServers'];
  readonly codexLeftOut?: CodexTurnHarnessOptions['leftOut'];
  readonly codexHostTools?: CodexTurnHarnessOptions['hostTools'];
  readonly wrapCodex?: (turn: DaemonAgentTurnHarness) => DaemonAgentTurnHarness;
  readonly continuations?: TurnContinuations;
  readonly codexProjectEnvironment?: CodexTurnHarnessOptions['projectEnvironment'];
  readonly harness?: DaemonAgentTurnHarness;
  readonly providerHarnesses?: Readonly<Record<string, DaemonProviderHarness>>;
  readonly executionHarness?: DaemonAgentHostServeOptions['executionHarness'];
  readonly codexThinkingLevels?: CodexTurnHarnessOptions['thinkingLevels'];
  readonly claudeHarness?: NonNullable<
    DaemonAgentHostServeOptions['claudeHarness']
  >;
  readonly subagents?: (
    codex: () => ReturnType<DaemonAgentHostCodexRuntime['acquire']>,
  ) => DaemonAgentSubagentHarness;
  readonly codexHistory?: CodexThreadHistory;
  readonly agentCustody?: CanopyAgentCustodyMode;
  readonly helpers?: DaemonAgentHelperHarness;
  readonly serve?: (
    channel: ConnectedExecutionHostChannel,
    options: DaemonAgentHostServeOptions,
  ) => void;
  readonly codex?: DaemonAgentHostCodexRuntime;
  readonly noteConfinedWrites?: Parameters<
    typeof createDaemonAgentHostCodexRuntime
  >[0]['noteConfinedWrites'];
  readonly checkCodexSettings?: Parameters<
    typeof createDaemonAgentHostCodexRuntime
  >[0]['checkSettings'];
  readonly askForCodexSettings?: CodexTurnHarnessOptions['askForSettings'];
  readonly tellCodexNotSent?: CodexTurnHarnessOptions['tellNotSent'];
  readonly spawn?: DaemonHelperClaudeSpawn;
  readonly teardownGraceMs?: number;
}

export function startInProcessDaemonAgentHost(
  options: InProcessDaemonAgentHostOptions,
): void {
  const { channel, processes } = options;
  const lifetime = new AbortController();
  const running = new Set<Promise<unknown>>();
  const children = new Set<ChildProcess>();
  const codex =
    options.codex ??
    createDaemonAgentHostCodexRuntime({
      dataRoot: options.dataRoot,
      ...(options.secureDataRoot !== undefined && {
        secureDataRoot: options.secureDataRoot,
      }),
      ...(processes && { processes }),
      ...(options.noteConfinedWrites && {
        noteConfinedWrites: options.noteConfinedWrites,
      }),
      ...(options.checkCodexSettings && {
        checkSettings: options.checkCodexSettings,
      }),
    });
  const base =
    options.helpers ??
    createDaemonHelperHarness({
      claude: createClaudeHelperHarness(
        {
          environment: options.environment,
          os: options.os,
          track: (child) => {
            children.add(child);
            child.once('exit', () => children.delete(child));
            if (processes?.started('claude_cli', child) === false) {
              child.kill('SIGKILL');
              throw new Error('The agent process could not be recorded.');
            }
          },
          ...(options.spawn && { spawn: options.spawn }),
        },
        options.agentCustody,
      ),
      codex: createCodexHelperHarness(
        () => restrictCodexHelperRuntime(codex.acquire()),
        options.codexThinkingLevels,
      ),
    });
  const track = <T extends { readonly signal: AbortSignal }, R>(
    input: T,
    start: (input: T) => Promise<R>,
  ): Promise<R> => {
    if (lifetime.signal.aborted)
      return Promise.reject(new Error('The agent host is stopping.'));
    const run = start({
      ...input,
      signal: AbortSignal.any([input.signal, lifetime.signal]),
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    running.add(settled);
    void settled.then(() => running.delete(settled));
    return run;
  };
  const helpers: DaemonAgentHelperHarness = {
    run: (input) =>
      track(input, (tracked) =>
        processes
          ? processes.helper(() => base.run(tracked))
          : base.run(tracked),
      ),
    ...(base.usageOf && { usageOf: base.usageOf.bind(base) }),
    ...(base.connectorReadUnavailableOf && {
      connectorReadUnavailableOf: base.connectorReadUnavailableOf.bind(base),
    }),
  };
  const { resolveCwd } = options;
  const backgroundWork = options.codexBackgroundWork?.host();
  const releaseAccountModels = options.codexAccountModels?.bind({
    runtime: () => codex.acquire(),
    profile: () => codexSignInProfile(options.environment),
  });
  const gatewayCatalogs = createCodexGatewayCatalogs(() => codex.acquire());
  const turns =
    options.harness ??
    (resolveCwd &&
      createCodexTurnHarness({
        reloads: options.wrapCodex !== undefined,
        ...(options.askForCodexSettings && {
          askForSettings: options.askForCodexSettings,
        }),
        ...(options.tellCodexNotSent && {
          tellNotSent: options.tellCodexNotSent,
        }),
        runtime: () => codex.acquire(),
        ...(options.codexThinkingLevels && {
          thinkingLevels: options.codexThinkingLevels,
        }),
        ...(options.codexHistory && { history: options.codexHistory }),
        environment: options.environment,
        resolveCwd: async (scope, cwdRootId) => {
          const cwd = await resolveCwd(scope, cwdRootId);
          processes?.usesCodex(cwd);
          return cwd;
        },
        threadCapabilitySnapshot: (threadId) =>
          new CodexCapabilityStore(options.dataRoot)
            .readLease(threadId)
            .then((lease) => lease?.snapshotId ?? null),
        threadCapabilityRoots: (threadId) =>
          new CodexCapabilityStore(options.dataRoot)
            .readLease(threadId)
            .then((lease) => lease?.rootContentIds ?? []),
        ...(options.codexCapabilityRoots && {
          capabilityRoots: options.codexCapabilityRoots,
        }),
        ...(options.codexMcpServers && {
          mcpServers: options.codexMcpServers,
        }),
        ...(options.codexLeftOut && { leftOut: options.codexLeftOut }),
        ...(options.codexHostTools && { hostTools: options.codexHostTools }),
        ...(options.codexProjectEnvironment && {
          projectEnvironment: options.codexProjectEnvironment,
        }),
        threadRouteFamily: (threadId) =>
          new CodexCapabilityStore(options.dataRoot)
            .readLease(threadId)
            .then((lease) => lease?.reasoningRouteFamily ?? null),
        gatewayCatalogs,
        ...(options.codexLease && { lease: options.codexLease }),
        ...(options.codexHoldLease && { holdLease: options.codexHoldLease }),
        ...(options.codexLocalTurn && { localTurn: options.codexLocalTurn }),
        ...(options.codexSuggestions && {
          suggestions: options.codexSuggestions,
        }),
        ...(options.codexApprovals && { approvals: options.codexApprovals }),
        ...(options.codexPlans && { proposePlan: options.codexPlans }),
        ...(options.codexChildFrames && {
          childFrames: options.codexChildFrames,
        }),
        ...(options.codexChildWatch && { childWatch: options.codexChildWatch }),
        ...(options.onCodexChildrenEnded && {
          onChildrenEnded: options.onCodexChildrenEnded,
        }),
        ...(options.codexSecrets && { secrets: options.codexSecrets }),
        ...(options.codexTools && {
          tools: createCodexTurnTools(options.codexTools),
        }),
        trackLate: (late) => {
          const settled = late.then(
            () => undefined,
            () => undefined,
          );
          running.add(settled);
          void settled.then(() => running.delete(settled));
        },
        ...(backgroundWork && { backgroundWork }),
        ...(options.codexLeftWork && { leftWork: options.codexLeftWork }),
        ...(options.codexStoppedByPerson && {
          stoppedByPerson: options.codexStoppedByPerson,
        }),
      }));
  const inTurn = <T>(
    {
      scope,
      turnRunId,
    }: Pick<WorkerAgentTurnRunParams, 'scope'> & {
      readonly turnRunId?: string;
    },
    run: () => Promise<T>,
  ): Promise<T> =>
    processes
      ? processes.turn({ ...scope, ...(turnRunId && { turnRunId }) }, run)
      : run();
  const hosted = (turn: DaemonAgentTurnHarness): DaemonAgentTurnHarness => {
    const prepare = turn.prepare?.bind(turn);
    return {
      ...(turn.refusal && { refusal: turn.refusal.bind(turn) }),
      ...(prepare && {
        prepare: (params, signal) =>
          inTurn(
            params,
            async () =>
              (await prepare(
                params,
                AbortSignal.any([signal, lifetime.signal]),
              )) ?? null,
          ),
      }),
      run: (input) =>
        track(input, (tracked) =>
          inTurn(tracked.params, () => turn.run(tracked)),
        ),
    };
  };
  const served =
    turns && options.continuations
      ? continuingTurnHarness(turns, options.continuations)
      : turns;
  const own = served && hosted(options.wrapCodex?.(served) ?? served);
  const providers = new Map(
    Object.entries(options.providerHarnesses ?? {}).map(([name, provider]) => [
      name,
      hosted(continuingProvider(provider, options.continuations)),
    ]),
  );
  const harnessOf = (
    { providerId, launch }: WorkerAgentTurnRunParams,
    fallback: DaemonAgentTurnHarness,
  ): DaemonAgentTurnHarness =>
    (launch?.executionHarness === providerId && providers.get(providerId)) ||
    fallback;
  const harness: DaemonAgentTurnHarness | undefined = own && {
    refusal: (params) => harnessOf(params, own).refusal?.(params) ?? null,
    prepare: (params, signal) =>
      harnessOf(params, own).prepare?.(params, signal),
    run: (input) => harnessOf(input.params, own).run(input),
  };
  const claude =
    options.claudeHarness && options.continuations
      ? continuingTurnHarness(options.claudeHarness, options.continuations)
      : options.claudeHarness;
  const claudeHarness: DaemonAgentHostServeOptions['claudeHarness'] =
    claude && {
      ...(claude.prepare && {
        prepare: (params, signal) =>
          inTurn(
            params,
            () =>
              claude.prepare?.(
                params,
                AbortSignal.any([signal, lifetime.signal]),
              ) ?? Promise.resolve(null),
          ),
      }),
      run: (input) =>
        track(input, (tracked) =>
          inTurn(tracked.params, () => claude.run(tracked)),
        ),
    };
  const childHarness = options.subagents?.(() => codex.acquire());
  const subagents: DaemonAgentSubagentHarness | undefined = childHarness
    ? {
        run: (input) =>
          track(input, (tracked) =>
            inTurn(tracked.params, async () => {
              const { harnessId, scope, launch } = tracked.params;
              if (harnessId === 'codex')
                processes?.usesCodex(
                  launch
                    ? ((await resolveCwd?.(scope, launch.cwdRootId)) ?? null)
                    : null,
                );
              return childHarness.run(tracked);
            }),
          ),
      }
    : own && createDaemonSubagentHarness(own);

  let stopping = false;
  const stop = async (code: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    lifetime.abort();
    releaseAccountModels?.();
    const grace =
      options.teardownGraceMs ?? IN_PROCESS_DAEMON_AGENT_HOST_TEARDOWN_GRACE_MS;
    await Promise.race([
      Promise.all([...running]),
      sleep(grace, undefined, { ref: false }),
    ]);
    await Promise.all([
      codex.shutdown().catch(() => undefined),
      Promise.race([
        Promise.allSettled(
          Object.values(options.providerHarnesses ?? {}).map(async (provider) =>
            provider.close?.(),
          ),
        ),
        sleep(grace, undefined, { ref: false }),
      ]),
    ]);
    backgroundWork?.close();
    void gatewayCatalogs.close().catch(() => undefined);
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    channel.exit(code);
  };
  channel.onDisconnect(() => void stop(1));
  const servedChannel: ConnectedExecutionHostChannel = {
    postMessage: (message) => channel.postMessage(message),
    on: (event, listener) => channel.on(event, listener),
    once: (event, listener) => channel.once(event, listener),
    exit: (code) => void stop(code),
    congested: () => channel.congested(),
    onceDrained: (listener) => channel.onceDrained(listener),
    onDisconnect: (handler) => channel.onDisconnect(handler),
  };
  (options.serve ?? serveDaemonAgentHost)(servedChannel, {
    helpers,
    ...(harness && { harness }),
    ...(subagents && { subagents }),
    ...(claudeHarness && { claudeHarness }),
    forkCodexThread: (fork) =>
      track({ signal: lifetime.signal }, () =>
        inTurn(fork, () => {
          processes?.usesCodex(fork.cwd);
          return forkCodexThread(
            () => codex.acquire(),
            options.environment,
            fork,
          );
        }),
      ),
    ...(options.executionHarness && {
      executionHarness: options.executionHarness,
    }),
    signal: lifetime.signal,
  });
}
