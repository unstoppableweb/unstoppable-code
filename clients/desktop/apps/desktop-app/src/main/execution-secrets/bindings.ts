import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  isIssueTrackerOffered,
  RUN_ISSUE_TRACKER_IDS,
  type RunIssueTrackerId,
} from '../canopy-runtime/issue-tracker-rollout';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  EXECUTION_SECRET_BINDINGS_MAX,
  JIRA_ISSUE_TRACKER,
  LINEAR_ISSUE_TRACKER,
  issueTrackerCredentialEnvSuffix,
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

const RUN_ISSUE_TRACKER_LABELS: Readonly<Record<RunIssueTrackerId, string>> = {
  linear: LINEAR_ISSUE_TRACKER.label,
  jira: JIRA_ISSUE_TRACKER.label,
};

async function issueTrackerBinding(
  id: RunIssueTrackerId,
): Promise<ExecutionSecretBinding[]> {
  if (!isIssueTrackerOffered(id)) return [];
  const { readIssueTrackerCredentialPresenceOnDaemon } =
    await import('../canopy-runtime/daemon-linear-token-route');
  const state = await readIssueTrackerCredentialPresenceOnDaemon(id);
  if (state === 'unreadable')
    logMainProcessWarn(
      `[execution-secrets] ${RUN_ISSUE_TRACKER_LABELS[id]} key unreadable; the run starts without it`,
    );
  return state === 'stored'
    ? [
        {
          name: brandEnvName(issueTrackerCredentialEnvSuffix(id)),
          source: { kind: 'integration-token', provider: id },
        },
      ]
    : [];
}

async function environmentBindings(
  request: ResolveEnvironmentRequest,
): Promise<ExecutionSecretBinding[]> {
  try {
    const { data } = await readEnvironmentConfig();
    return userEnvironmentSecretBindings(data, request);
  } catch {
    throw executionSecretUnavailableError();
  }
}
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
  if (args.context.kind === 'shared-container')
    throw scriptContextUnavailableError();
  const bindings = await environmentBindings({
    runtime: 'canopy',
    ...(args.context.kind !== 'automation-home' &&
    args.workspaceId !== undefined
      ? { workspaceId: args.workspaceId }
      : {}),
  });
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
  for (const tracker of await Promise.all(
    RUN_ISSUE_TRACKER_IDS.map(issueTrackerBinding),
  ))
    bindings.push(...tracker);
  return checkedBindings(bindings);
}
