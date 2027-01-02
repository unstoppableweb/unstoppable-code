import { realpath } from 'node:fs/promises';
import { isInsideFolder } from '@canopy/core-runtime/node/agent/secrets';
import {
  ENVIRONMENT_SECRET_RECORD,
  environmentSecretSlot,
  type ExecutionSecretRead,
  type ExecutionSecretReader,
  type RedeemedExecutionSecrets,
} from '@canopy/core-runtime/node/execution-secrets';
import type {
  ExecutionSecretIntegration,
  ExecutionSecretSourceRef,
  WorkerScriptExecuteParams,
  WorkerScriptOutputSecrets,
} from '@canopy/protocol/canopy-core';
import { RUN_ISSUE_TRACKER_IDS } from '../canopy-runtime/issue-tracker-rollout';
import { readEnvironmentConfig } from '../lib/user-environment-store';
import { readSavedEnvironmentSecrets } from '../lib/user-environment-runtime';
import { readGitHubPatForExecution } from '../lib/github-pat-env';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { storedSecretRef } from '../lib/stored-secrets';
import { getChatSecretStore } from '../agent-secrets/chat-secret-store';

type StoredSource = Extract<
  ExecutionSecretSourceRef,
  { kind: 'stored-secret' }
>;
type MainStoredFamily = Exclude<StoredSource['family'], 'mcp.server'>;
async function storedValues(
  family: MainStoredFamily,
  source: StoredSource,
): Promise<ReadonlyMap<string, string>> {
  const values = new Map<string, string>();
  if (family === 'environment') {
    const { data } = await readEnvironmentConfig();
    for (const environment of data.environments) {
      for (const entry of environment.variables) {
        if (entry.secret === true)
          values.set(
            storedSecretRef(
              'environment',
              ENVIRONMENT_SECRET_RECORD,
              environmentSecretSlot(environment.id, entry.key),
            ),
            entry.value,
          );
      }
    }
  } else if (family === 'shared_container.run_env') {
    return values;
  } else if (family === 'agent.chat') {
    return getChatSecretStore().readForExecution(source.record, [source.ref]);
  } else {
    const unknown: never = family;
    throw new Error(`Unknown stored secret family: ${String(unknown)}`);
  }
  return values;
}

async function readIntegrationToken(
  provider: ExecutionSecretIntegration,
  signal: AbortSignal,
): Promise<ExecutionSecretRead> {
  const tracker = RUN_ISSUE_TRACKER_IDS.find((id) => id === provider);
  if (tracker !== undefined) {
    const { readIssueTrackerCredentialForExecutionOnDaemon } =
      await import('../canopy-runtime/daemon-linear-token-route');
    return readIssueTrackerCredentialForExecutionOnDaemon(tracker, signal);
  }
  if (provider !== 'github-pat') return { status: 'notGranted' };
  const value = readGitHubPatForExecution();
  return value === null ? { status: 'missing' } : { status: 'ok', value };
}

export const desktopExecutionSecretReader: ExecutionSecretReader = {
  read: async (bindings, signal): Promise<readonly ExecutionSecretRead[]> => {
    const stored = new Map<string, Promise<ReadonlyMap<string, string>>>();
    const tokens = new Map<string, ExecutionSecretRead>();
    const reads: ExecutionSecretRead[] = [];
    for (const { source } of bindings) {
      if (source.kind === 'account-proxy-route') {
        reads.push({ status: 'unsupported' });
        continue;
      }
      if (source.kind === 'integration-token') {
        let read = tokens.get(source.provider);
        if (!read) {
          read = await readIntegrationToken(source.provider, signal);
          tokens.set(source.provider, read);
        }
        reads.push(read);
        continue;
      }
      const { family } = source;
      if (family === 'mcp.server') {
        reads.push({ status: 'unsupported' });
        continue;
      }
      if (
        family === 'environment' &&
        source.record !== ENVIRONMENT_SECRET_RECORD
      ) {
        reads.push({ status: 'missing' });
        continue;
      }
      const key =
        family === 'agent.chat'
          ? `${family}\0${source.record}\0${source.ref}`
          : `${family}\0${source.record}`;
      let values = stored.get(key);
      if (!values) {
        values = storedValues(family, source);
        stored.set(key, values);
      }
      const value = (await values).get(source.ref);
      reads.push(
        value === undefined ? { status: 'missing' } : { status: 'ok', value },
      );
    }
    return reads;
  },
};

export async function readSavedScriptSecrets(request: {
  readonly scope: WorkerScriptExecuteParams['scope'];
  readonly cwd: string;
  readonly given: RedeemedExecutionSecrets;
}): Promise<WorkerScriptOutputSecrets> {
  const { scope, cwd, given } = request;
  try {
    const values = readSavedEnvironmentSecrets();
    if (given.env.GH_TOKEN === undefined) {
      const token = readGitHubPatForExecution();
      if (token !== null) values.push({ name: 'GH_TOKEN', value: token });
    }
    const chats = await getChatSecretStore().guardState();
    const root = await realpath(cwd).catch(() => cwd);
    const isUnreadableHere = chats.blocked.some(
      ({ projectId, worktreeId, path }) =>
        (projectId === scope.workspaceId && worktreeId === scope.worktreeId) ||
        (path !== undefined && isInsideFolder(root, path)),
    );
    if (chats.readable && !isUnreadableHere)
      return { state: 'known', values: [...values, ...chats.values] };
    logMainProcessWarn(
      "[execution-secrets] A chat secret couldn't be read; the script's output is hidden",
    );
  } catch (error) {
    logMainProcessWarn(
      "[execution-secrets] Saved secrets couldn't be read; the script's output is hidden",
      { error: error instanceof Error ? error.name : 'unknown error' },
    );
  }
  return { state: 'unreadable' };
}
