import { randomUUID } from 'node:crypto';
import type { ExecutionSecretRead } from '@canopy/core-runtime/node/execution-secrets';
import {
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  issueTrackerCredentialWriteOf,
  type CoreIntegrationIssueTrackerCredentialPresenceParams,
  type CoreIntegrationIssueTrackerCredentialPresenceResult,
} from '@canopy/protocol/canopy-core';
import type { RunIssueTrackerId } from './issue-tracker-rollout';
import {
  runIssueTrackerPeerOperation,
  runLinearPeerOperation,
} from './daemon-linear-issue-search-route';

const SAVE = 'core.integration.linear.credential.save';

export async function saveLinearTokenOnDaemon(token: string): Promise<void> {
  const write = issueTrackerCredentialWriteOf(token);
  await runLinearPeerOperation(SAVE, 15_000, async (client, options) => {
    if (!client.instruction)
      throw new Error('Linear credential storage unavailable.');
    const reply = await client.instruction(
      SAVE,
      { secret: write.kind === 'set' ? write.secret : '' },
      {
        signal: options.signal,
        metadata: { ...options.metadata, idempotencyKey: randomUUID() },
      },
    );
    if (reply.configured !== (write.kind === 'set'))
      throw new Error('Linear credential storage did not confirm the change.');
  });
}

const PRESENCE_QUERY = 'core.integration.issueTracker.credential.presence';
const EXECUTION_READ_QUERY = 'core.vault.executionSecret.read';

const DAEMON_LINEAR_PRESENCE_DEADLINE_MS = 15_000;
const DAEMON_LINEAR_EXECUTION_READ_DEADLINE_MS = 15_000;

export function readLinearCredentialPresenceOnDaemon(): Promise<
  CoreIntegrationIssueTrackerCredentialPresenceResult['state']
> {
  return readIssueTrackerCredentialPresenceOnDaemon(
    LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  );
}

export async function readIssueTrackerCredentialPresenceOnDaemon(
  providerId: string,
): Promise<CoreIntegrationIssueTrackerCredentialPresenceResult['state']> {
  const params: CoreIntegrationIssueTrackerCredentialPresenceParams = {
    providerId,
  };
  try {
    const { state, custody } = await runIssueTrackerPeerOperation(
      PRESENCE_QUERY,
      DAEMON_LINEAR_PRESENCE_DEADLINE_MS,
      (client, options) => client.query(PRESENCE_QUERY, params, options),
    );
    return custody === 'owned' ? state : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

export async function readIssueTrackerCredentialForExecutionOnDaemon(
  provider: RunIssueTrackerId,
  signal?: AbortSignal,
): Promise<ExecutionSecretRead> {
  const { reads } = await runLinearPeerOperation(
    EXECUTION_READ_QUERY,
    DAEMON_LINEAR_EXECUTION_READ_DEADLINE_MS,
    (client, options) =>
      client.query(
        EXECUTION_READ_QUERY,
        {
          purpose: 'pipeline.execution',
          key: randomUUID(),
          sources: [{ kind: 'integration-token', provider }],
        },
        options,
      ),
    signal,
  );
  const [read] = reads;
  if (reads.length !== 1 || !read)
    throw new Error('The issue tracker credential read was unavailable.');
  return read;
}
