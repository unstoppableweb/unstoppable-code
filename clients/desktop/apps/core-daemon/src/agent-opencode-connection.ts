import {
  openCodeProcessOwner,
  spawnOpenCodeProcessForWorkerRun,
  type OpenCodeExecutionRuntimeHandle,
} from '@canopy/core-runtime/node/agent/providers/opencode';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { currentAgentWorkerContext } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import {
  openCodeInferenceFailure,
  prepareOpenCodeInferenceRoute,
  type OpenCodeInferenceRoute,
} from '@canopy/desktop-shared/node/opencode/inference-route';
import { readOpenCodeProviderConfig } from '@canopy/desktop-shared/node/opencode/provider-config';
import { getRawOpenCodeModelId } from '@canopy/execution-engine/lib/opencode-models';
import { parseCanopyProxyError } from '@canopy/protocol/llm-gateway';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import type { DaemonOpenCodeConnection } from './agent-opencode-host-ports';
import {
  openCodeProjectEnvironment,
  proxiesWithoutSignIn,
  withProjectEnvironment,
  type DaemonTurnEnvironmentReader,
} from './agent-turn-environment';
import type { DaemonEgressPolicy } from './egress-policy';
import type { DaemonOpenCodeRuns } from './opencode';
import {
  OPENCODE_KEYS_WITHHELD_MESSAGE,
  openCodeSignInOfModel,
  takesKeyFromShell,
} from './opencode-sign-in';
import { scopedTurnEnvironment } from './scoped-turn-environment';
import {
  buildOpenCodeChildEnv,
  installedOpenCodeExecutable,
  resolveOpenCodePinnedArtifact,
  verifyPinnedOpenCodeExecutable,
  type OpenCodePinnedArtifact,
} from './opencode-runtime-probe';

export const DAEMON_OPENCODE_NO_LEASE_MESSAGE =
  "OpenCode has no credits or AI gateway route for this model, so your message wasn't sent. Choose another model, or send it again.";

export const DAEMON_OPENCODE_LEASE_MISMATCH_MESSAGE =
  "The billing route doesn't match the selected OpenCode model, so your message wasn't sent. Select the model again.";

export interface DaemonOpenCodeInferenceLease {
  readonly route: OpenCodeInferenceRoute;
  readonly funding: 'ai-credits' | 'org-gateway';
  readonly failureError?: OpenCodeExecutionRuntimeHandle['failureError'];
}

export interface DaemonOpenCodeConnectionOptions {
  readonly runs: DaemonOpenCodeRuns;
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly turnEnvironment?: DaemonTurnEnvironmentReader;
  readonly artifact?: Pick<
    OpenCodePinnedArtifact,
    'version' | 'executableSha256'
  >;
  readonly inferenceLease?: (
    turnRunId: string,
  ) => Pick<DaemonOpenCodeInferenceLease, 'route' | 'funding'> | undefined;
}

export function openCodeRouteLease(
  lease: Pick<DaemonOpenCodeInferenceLease, 'route' | 'funding'> | undefined,
): DaemonOpenCodeInferenceLease | undefined {
  return (
    lease && {
      ...lease,
      failureError: (fallback, requestRejected) => {
        const told =
          fallback instanceof Error
            ? fallback.message
            : typeof fallback === 'string'
              ? fallback
              : '';
        const proxyFailure = parseCanopyProxyError(told);
        return openCodeInferenceFailure({
          fallback,
          ...(requestRejected !== undefined && { requestRejected }),
          authorityUnavailable: false,
          ...(proxyFailure && {
            failure: {
              ...(proxyFailure.code === 'credentials_unavailable' && {
                status: 401,
              }),
              proxyFailure,
            },
          }),
        });
      },
    }
  );
}

type Payer = Pick<
  OpenCodeExecutionRuntimeHandle,
  | 'accountScope'
  | 'failureError'
  | 'inferenceFunding'
  | 'inferenceRoute'
  | 'rawModelId'
>;

function payerOf(
  model: string,
  lease: DaemonOpenCodeInferenceLease | undefined,
): Payer {
  const own = getRawOpenCodeModelId(model);
  if (!lease) {
    if (!own) throw new Error(DAEMON_OPENCODE_NO_LEASE_MESSAGE);
    return { rawModelId: own, accountScope: 'native' };
  }
  const { selection } = lease.route;
  if (own || (selection !== undefined && selection.modelId !== model))
    throw new Error(DAEMON_OPENCODE_LEASE_MISMATCH_MESSAGE);
  const { route, rawModelId } = prepareOpenCodeInferenceRoute(lease.route);
  return {
    rawModelId,
    inferenceRoute: route,
    accountScope: 'ai_credits',
    inferenceFunding: lease.funding,
    ...(lease.failureError && { failureError: lease.failureError }),
  };
}

const FOLDERS_OF_OPENCODE_ITSELF = ['XDG_DATA_HOME', 'XDG_CONFIG_HOME'];

function environmentWithoutKeys(
  own: Readonly<Record<string, string | undefined>>,
  os: PlatformOperatingSystem,
): Record<string, string> {
  const kept = scopedTurnEnvironment(own, os, FOLDERS_OF_OPENCODE_ITSELF);
  if (!kept) throw new Error('OpenCode is not available on this device.');
  return kept;
}

export function createDaemonOpenCodeConnection(
  options: DaemonOpenCodeConnectionOptions,
): DaemonOpenCodeConnection {
  const { runs, os, arch } = options;
  return {
    assertOpenCodeConnectionGeneration: (generation) =>
      runs.assertCurrent(generation),
    resolveSessionAiCreditsAttribution: () => Promise.resolve({}),
    openExecutionRuntime: async ({ model, signal, scope }) => {
      const turn = currentAgentWorkerContext();
      const payer = payerOf(
        model,
        turn?.kind === 'turn'
          ? openCodeRouteLease(options.inferenceLease?.(turn.runId))
          : undefined,
      );
      const { inferenceRoute } = payer;
      const withholdsKeys =
        turn?.kind === 'turn' && isDaemonScopedRun(turn.runId);
      const artifact =
        options.artifact ?? resolveOpenCodePinnedArtifact(os, arch);
      if (!artifact)
        throw new Error('OpenCode is not available on this device.');
      const run = await runs.open(signal);
      try {
        const executable = await installedOpenCodeExecutable(options, artifact);
        await verifyPinnedOpenCodeExecutable(
          executable,
          artifact.executableSha256,
          os,
          run.signal,
        );
        const providerConfig = inferenceRoute
          ? {}
          : await readOpenCodeProviderConfig(
              buildOpenCodeChildEnv(options.environment, options.egressPolicy),
            );
        if (
          withholdsKeys &&
          takesKeyFromShell(providerConfig, payer.rawModelId)
        )
          throw new Error(OPENCODE_KEYS_WITHHELD_MESSAGE);
        const environment = withholdsKeys
          ? environmentWithoutKeys(options.environment, os)
          : options.environment;
        const shell =
          inferenceRoute || withholdsKeys
            ? {}
            : await runs.signIn(run.signal, {
                rawModelId: payer.rawModelId,
                settings: providerConfig,
              });
        const signIn =
          shell &&
          openCodeSignInOfModel(shell, payer.rawModelId, providerConfig);
        const ownEnv = buildOpenCodeChildEnv(
          openCodeSignInOfModel(
            { ...signIn, ...environment },
            payer.rawModelId,
            providerConfig,
          ),
          options.egressPolicy,
        );
        const projectEnv =
          turn?.kind === 'turn' &&
          scope !== undefined &&
          options.turnEnvironment
            ? openCodeProjectEnvironment(
                await options.turnEnvironment(
                  { scope, turnRunId: turn.runId },
                  run.signal,
                  { includeGitHubToken: false },
                ),
                providerConfig,
                signIn,
              )
            : {};
        const ownModel = (): ReturnType<DaemonOpenCodeRuns['model']> =>
          withholdsKeys
            ? runs.modelWithoutKeys(
                model,
                run.signal,
                environment,
                Object.keys(proxiesWithoutSignIn(options.environment)).length >
                  0,
              )
            : runs.model(model, run.signal, signIn !== undefined, signIn);
        const own = inferenceRoute ? undefined : await ownModel();
        run.signal.throwIfAborted();
        runs.assertCurrent(run.generation);
        return {
          runtimeIdentity: {
            version: artifact.version,
            executableSha256: artifact.executableSha256,
            platform: `${os}-${arch}`,
          },
          executable,
          spawnProcess: spawnOpenCodeProcessForWorkerRun,
          processOwner: openCodeProcessOwner('agent'),
          env: withProjectEnvironment(ownEnv, projectEnv, os === 'win32'),
          projectVariableNames: Object.keys(projectEnv),
          providerConfig,
          generation: run.generation,
          signal: run.signal,
          abandoned: run.abandoned,
          close: () => {
            run.close();
            return Promise.resolve();
          },
          ...payer,
          supportsVision: inferenceRoute
            ? inferenceRoute.model.supportsVision
            : own?.supportsVision === true,
          supportedThinkingLevels: own?.supportedThinkingLevels ?? [],
        };
      } catch (error) {
        run.close();
        throw error;
      }
    },
  };
}
