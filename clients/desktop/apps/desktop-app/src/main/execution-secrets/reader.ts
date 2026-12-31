import {
  ENVIRONMENT_SECRET_RECORD,
  environmentSecretSlot,
  type ExecutionSecretRead,
  type ExecutionSecretReader,
} from '@canopy/core-runtime/node/execution-secrets';
import type {
  ExecutionSecretIntegration,
  ExecutionSecretSourceRef,
} from '@canopy/protocol/canopy-core';
import { RUN_ISSUE_TRACKER_IDS } from '../canopy-runtime/issue-tracker-rollout';
import { readEnvironmentConfig } from '../lib/user-environment-store';
import { readGitHubPatForExecution } from '../lib/github-pat-env';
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
