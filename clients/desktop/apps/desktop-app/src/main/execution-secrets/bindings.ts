import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { resolveLinearToken } from '../lib/linear-auth';
import { LINEAR_TOKEN_OWNED_CUSTODY } from '../lib/linear-token-owned-custody';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  EXECUTION_SECRET_BINDINGS_MAX,
  type ExecutionSecretBinding,
  type WorkerScriptContext,
} from '@canopy/protocol/canopy-core';
import {
  ExecutionSecretStageError,
  executionSecretUnavailableError,
} from '@canopy/core-runtime/node/execution-secrets';
import { scriptContextUnavailableError } from '@canopy/core-runtime/node/script/execution';
import { userEnvironmentSecretBindings } from '@canopy/core-runtime/node/vault';
import type { ResolveEnvironmentRequest } from '@canopy/execution-engine/types/user-environment';
import { readEnvironmentConfig } from '../lib/user-environment-store';
import { readGitHubPatForExecution } from '../lib/github-pat-env';

/**
 * Whether to bind the Linear key. Under owned custody (CAN-10593) the
 * daemon's typed presence read decides, so the key itself reaches main only
 * through the run's q-10 read. Only `stored` binds it: a bound source that
 * reads `missing` refuses the run. An unreadable key was always left out; it
 * now also logs.
 */
async function linearTokenConfigured(): Promise<boolean> {
  if (!LINEAR_TOKEN_OWNED_CUSTODY) return Boolean(await resolveLinearToken());
  const { readLinearCredentialPresenceOnDaemon } =
    await import('../canopy-runtime/daemon-linear-token-route');
  const state = await readLinearCredentialPresenceOnDaemon();
  if (state === 'unreadable')
    logMainProcessWarn(
      '[execution-secrets] Linear key unreadable; the run starts without it',
    );
  return state === 'stored';
}

async function environmentBindings(
  request: ResolveEnvironmentRequest,
): Promise<ExecutionSecretBinding[]> {
  try {
    const { data } = await readEnvironmentConfig();
    // The daemon's injector computes the same bindings (CAN-10295).
    return userEnvironmentSecretBindings(data, request);
  } catch {
    throw executionSecretUnavailableError();
  }
}
/**
 * Whether a GitHub PAT should be bound. `refuse` turns an unreadable stored
 * PAT into the fixed unavailable error; `omit` leaves the binding out.
 */
function githubPatConfigured(onUnreadable: 'omit' | 'refuse'): boolean {
  try {
    return readGitHubPatForExecution() !== null;
  } catch {
    if (onUnreadable === 'omit') return false;
    throw executionSecretUnavailableError();
  }
}
function checkedBindings(
  bindings: Iterable<ExecutionSecretBinding>,
): ExecutionSecretBinding[] {
  const byName = new Map<string, ExecutionSecretBinding>();
  for (const binding of bindings) byName.set(binding.name, binding);
  if (byName.size > EXECUTION_SECRET_BINDINGS_MAX)
    throw new ExecutionSecretStageError(
      'invalid_bindings',
      'This work would receive more than 64 secrets, or two with the same name. Mark fewer variables as secret.',
    );
  return Array.from(byName.values());
}
export async function buildScriptSecretBindings(args: {
  context: WorkerScriptContext;
  workspaceId: string | undefined;
  worktreeId: string | undefined;
}): Promise<ExecutionSecretBinding[]> {
  // Every host refuses the retired shared-container context (CAN-10121), so
  // refuse it before any secret is resolved or staged.
  if (args.context.kind === 'shared-container')
    throw scriptContextUnavailableError();
  const bindings = await environmentBindings({
    runtime: 'canopy',
    ...(args.context.kind !== 'automation-home' &&
    args.workspaceId !== undefined
      ? { workspaceId: args.workspaceId }
      : {}),
  });
  // Scripts keep their best-effort GH_TOKEN: an unreadable PAT omits the
  // binding (the read already reported it) instead of refusing the script.
  if (githubPatConfigured('omit'))
    bindings.push({
      name: 'GH_TOKEN',
      source: { kind: 'integration-token', provider: 'github-pat' },
    });
  return checkedBindings(bindings);
}

export async function buildPipelineSecretBindings(args: {
  workspaceId: string | undefined;
}): Promise<ExecutionSecretBinding[]> {
  const bindings: ExecutionSecretBinding[] = [];
  // A stored but unreadable PAT refuses the run before any step starts.
  if (githubPatConfigured('refuse'))
    bindings.push({
      name: 'GH_TOKEN',
      source: { kind: 'integration-token', provider: 'github-pat' },
    });
  bindings.push(
    ...(await environmentBindings({
      runtime: 'pipeline',
      ...(args.workspaceId !== undefined
        ? { workspaceId: args.workspaceId }
        : {}),
    })),
  );
  if (await linearTokenConfigured())
    bindings.push({
      name: brandEnvName('LINEAR_API_KEY'),
      source: { kind: 'integration-token', provider: 'linear' },
    });
  return checkedBindings(bindings);
}
