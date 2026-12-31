import { randomUUID } from 'node:crypto';
import type { ExecutionSecretRead } from '@canopy/core-runtime/node/execution-secrets';
import type { CoreIntegrationLinearCredentialPresenceResult } from '@canopy/protocol/canopy-core';
import {
  runLinearPeerQuery,
  type LinearIssueSearchRoute,
} from './daemon-linear-issue-search-route';

/*
 * CAN-10593 (L-3): main's daemon reads of the Linear key under owned
 * custody, used only while `LINEAR_TOKEN_OWNED_CUSTODY` is on. Presence,
 * including main's pipeline binding decision, reads the daemon; the raw key
 * reaches main only through the q-10 execution read, for the pipeline run it
 * is bound to. The owned save is L-3b's own peer-only instruction.
 */

const PRESENCE_QUERY = 'core.integration.linear.credential.presence';
const EXECUTION_READ_QUERY = 'core.vault.executionSecret.read';

/** Covers attach, owner adoption and one vault lookup. */
const DAEMON_LINEAR_PRESENCE_DEADLINE_MS = 15_000;
/** Covers attach, owner adoption and one vault read. */
const DAEMON_LINEAR_EXECUTION_READ_DEADLINE_MS = 15_000;

/**
 * Whether the daemon holds the key; any failure to ask reads `unreadable`.
 * Only an owned row echoes `custody`: a mirror-only daemon (an older build's,
 * the CAN-8121 handoff admission) may say `stored` and then refuse the
 * execution read, so its answer is `unreadable` too.
 */
export async function readLinearCredentialPresenceOnDaemon(
  route: LinearIssueSearchRoute = {},
): Promise<CoreIntegrationLinearCredentialPresenceResult['state']> {
  try {
    const { state, custody } = await runLinearPeerQuery(
      PRESENCE_QUERY,
      route,
      DAEMON_LINEAR_PRESENCE_DEADLINE_MS,
      (client, options) => client.query(PRESENCE_QUERY, {}, options),
    );
    return custody === 'owned' ? state : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/**
 * The q-10 read (`core.vault.executionSecret.read`) of the Linear key for a
 * pipeline run, never cached. A refusal or an unreachable daemon throws, so
 * the grants report the source as failed; the value is never logged.
 */
export async function readLinearTokenForExecutionOnDaemon(
  /** The run's own: its cancellation ends the read and releases the route. */
  signal?: AbortSignal,
  route: LinearIssueSearchRoute = {},
): Promise<ExecutionSecretRead> {
  const { reads } = await runLinearPeerQuery(
    EXECUTION_READ_QUERY,
    route,
    DAEMON_LINEAR_EXECUTION_READ_DEADLINE_MS,
    (client, options) =>
      client.query(
        EXECUTION_READ_QUERY,
        {
          purpose: 'pipeline.execution',
          key: randomUUID(),
          sources: [{ kind: 'integration-token', provider: 'linear' }],
        },
        options,
      ),
    signal,
  );
  const [read] = reads;
  if (reads.length !== 1 || !read)
    throw new Error('The Linear key read was unavailable.');
  return read;
}
