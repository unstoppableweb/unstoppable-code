import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { evaluateClaudeWorkerRuntimeWrite } from '@canopy/core-runtime/node/agent/hosting';
import { DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS } from '../canopy-runtime/daemon-claude-worker-runner-route';
import {
  CLAUDE_WORKER_NETWORK_ENV,
  CLAUDE_WORKER_PROVIDER_ROUTING_ENV,
  isClaudeWorkerAccountEnvKey,
} from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import { shellVariablesForDaemonTurn } from '../canopy-runtime/daemon-turn-shell-variables';
import { getFeatureFlagService } from '../feature-flags';

const DEFAULT_WORKER_CONCURRENCY_LIMIT = 5;

export function isClaudePipelineWorkerTurnedOff(
  preferences: Pick<PreferencesData, 'pipelinesMode'>,
): boolean {
  return preferences.pipelinesMode === 'terminal';
}

export function getConfiguredClaudeWorkerConcurrencyLimit(
  preferences: Pick<PreferencesData, 'workerConcurrencyLimit'> | null,
): number {
  const raw = preferences?.workerConcurrencyLimit;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(16, Math.round(raw)));
  }
  return DEFAULT_WORKER_CONCURRENCY_LIMIT;
}

function isDaemonClaudeWorkerRunnerEnabled(): boolean {
  let os: ReturnType<typeof hostPlatformOperatingSystem>;
  try {
    os = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  if (!DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS[os]) {
    return false;
  }
  if (!evaluateClaudeWorkerRuntimeWrite(undefined, os).allowed) {
    return false;
  }
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key,
  );
}

export interface DaemonClaudeWorkerEligibilityInput {
  readonly settingSources?: readonly string[];
  readonly pluginSelections?: unknown;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly onResultRejected?: unknown;
  readonly resultValidationSchema?: unknown;
  readonly permission?: {
    readonly tools?: readonly string[];
  };
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly claudeEnvOverride?: Readonly<Record<string, string>>;
  readonly profileEnvironment?: Readonly<Record<string, string | undefined>>;
}

const CLAUDE_HOME_KEYS = ['HOME', 'USERPROFILE'] as const;

function envValuesFor(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): (string | undefined)[] {
  if (env === undefined) return [];
  const upper = key.toUpperCase();
  const values: (string | undefined)[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper) values.push(value);
  }
  return values;
}

const ROUTED_KEYS = new Set(
  CLAUDE_WORKER_PROVIDER_ROUTING_ENV.map((key) => key.toUpperCase()),
);

const NETWORK_KEYS = new Set(CLAUDE_WORKER_NETWORK_ENV);

function usesDefaultClaudeProfile(
  request: DaemonClaudeWorkerEligibilityInput,
): boolean {
  const override = request.claudeEnvOverride;
  const forwarded = (name: string, value: string | undefined): boolean =>
    ROUTED_KEYS.has(name.toUpperCase()) &&
    value !== undefined &&
    envValuesFor(override, name).includes(value);
  for (const [name] of Object.entries(override ?? {})) {
    if (
      isClaudeWorkerAccountEnvKey(name) &&
      !ROUTED_KEYS.has(name.toUpperCase())
    ) {
      return false;
    }
  }
  const profile = request.profileEnvironment ?? {};
  let passedOn: Readonly<Record<string, string>> | undefined;
  for (const source of [process.env, profile]) {
    for (const [name, value] of Object.entries(source)) {
      if (!isClaudeWorkerAccountEnvKey(name) || forwarded(name, value))
        continue;
      if (!NETWORK_KEYS.has(name) && !NETWORK_KEYS.has(name.toUpperCase()))
        return false;
      passedOn ??= shellVariablesForDaemonTurn({}).variables;
      const passed = envValuesFor(passedOn, name);
      if (source === profile ? !passed.includes(value) : passed.length === 0)
        return false;
    }
  }
  for (const key of CLAUDE_HOME_KEYS) {
    if (envValuesFor(override, key).length > 0) return false;
    const host = process.env[key];
    if (
      envValuesFor(request.profileEnvironment, key).some(
        (value) => value !== undefined && value !== host,
      )
    ) {
      return false;
    }
  }
  return true;
}

export function isEligibleForDaemonClaudeWorkerRunner(
  request: DaemonClaudeWorkerEligibilityInput,
): boolean {
  if (!isDaemonClaudeWorkerRunnerEnabled()) {
    return false;
  }
  if (
    !Array.isArray(request.settingSources) ||
    request.settingSources.length > 0
  ) {
    return false;
  }
  if (request.pluginSelections !== undefined) {
    return false;
  }
  if (
    request.mcpServers !== undefined &&
    Object.keys(request.mcpServers).length > 0
  ) {
    return false;
  }
  if (
    request.onResultRejected !== undefined ||
    request.resultValidationSchema !== undefined
  ) {
    return false;
  }
  const hasToolFreePermission =
    Array.isArray(request.permission?.tools) &&
    request.permission.tools.length === 0;
  const hasCheckoutScope =
    typeof request.projectId === 'string' &&
    request.projectId.length > 0 &&
    typeof request.worktreeId === 'string' &&
    request.worktreeId.length > 0;
  if (!hasToolFreePermission && !hasCheckoutScope) {
    return false;
  }
  return usesDefaultClaudeProfile(request);
}
