import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CORE_W5_RECOVERY_INSTRUCTIONS,
  type CoreW5MaintenanceRequest,
  type CoreW5MaintenanceReply,
} from '@canopy/protocol/canopy-core';
import { w5RecoveryRefusalFromExitCode } from '@canopy/core-transport';
import { CanopyClientError } from '../errors';
import { connectCanopyClient } from './connect';
import { Deadline, fixed } from './launch-deadline';
import { canopyConnectError, type CanopyClientEndpoint } from './endpoint';
import type { CanopyOwnedDaemonChildren } from './daemon-host';

export interface W5RecoveryHostOptions {
  readonly dataRoot: string;
  readonly runtimeMode: 'prod' | 'rc' | 'dev';
  readonly executable: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly children: CanopyOwnedDaemonChildren;
  readonly endpointFor: (name: string) => string;
  readonly signal?: AbortSignal;
  /** The host's platform: win32 selects a named pipe and the longer startup deadline. */
  readonly platform: NodeJS.Platform;
}
export interface W5RecoveryLaunchOptions extends W5RecoveryHostOptions {
  readonly request: CoreW5MaintenanceRequest;
}
const STARTUP_MS = 10_000;
// Before binding, the Windows daemon runs sequential ACL reads, each capped at
// 15 s (core-platform windows-acl.ts): an internal build's storage admission
// reads about three, recovery two more. The 10 s still covers the rest.
const WINDOWS_ACL_READ_MS = 15_000;
const WINDOWS_STARTUP_MS = STARTUP_MS + 5 * WINDOWS_ACL_READ_MS;
const definitions = {
  queries: {},
  instructions: CORE_W5_RECOVERY_INSTRUCTIONS,
  streams: {},
};
type RecoveryClient = Awaited<
  ReturnType<
    typeof connectCanopyClient<
      typeof definitions.queries,
      typeof definitions.instructions,
      typeof definitions.streams
    >
  >
>;

export async function prepareW5Recovery(
  options: W5RecoveryHostOptions,
): Promise<void> {
  const reply = await withRecoveryClient(options, (client) =>
    client.instruction(
      'core.workspaceRecovery.prepare',
      {},
      { signal: options.signal },
    ),
  );
  if (reply.state === 'refused')
    throw Object.assign(new Error('Recovery request refused.'), {
      reason: reply.reason,
    });
}

export function executeW5Recovery(
  options: W5RecoveryLaunchOptions,
): Promise<CoreW5MaintenanceReply> {
  return withRecoveryClient(options, (client) =>
    client.instruction('core.workspaceRecovery.execute', options.request, {
      signal: options.signal,
    }),
  );
}

/** Owns the cold child until its observed exit; it never creates an ordinary lease. */
async function withRecoveryClient<T>(
  options: W5RecoveryHostOptions,
  send: (client: RecoveryClient) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  const nonce = randomBytes(12).toString('hex');
  const auth = {
    secret: randomBytes(32).toString('hex'),
    dataRootHash: createHash('sha256').update(options.dataRoot).digest('hex'),
  };
  const child = await options.children.spawn({
    executable: options.executable,
    args: [
      '--data-root',
      options.dataRoot,
      '--runtime-mode',
      options.runtimeMode,
      '--w5-recovery',
      nonce,
    ],
    environment: {
      ...options.environment,
      CANOPY_DAEMON_CLAIM_HANDOFF: 'stdin-recovery-v1',
    },
    stdin: JSON.stringify({ auth }),
  });
  const windows = options.platform === 'win32';
  const deadline = new Deadline(
    windows ? WINDOWS_STARTUP_MS : STARTUP_MS,
    options.signal,
  );
  let client: RecoveryClient | undefined;
  try {
    const path = options.endpointFor(`w5-recovery-${nonce}`);
    const endpoint: CanopyClientEndpoint = windows
      ? { kind: 'pipe', path, auth }
      : { kind: 'socket', path, auth };
    while (!client) {
      try {
        client = await connectCanopyClient({
          endpoint,
          definitions,
          clientName: 'w5-recovery-launcher',
          clientVersion: '1',
          timeoutMs: deadline.remainingMs(),
          signal: deadline.signal,
        });
      } catch (error) {
        if (
          !(error instanceof CanopyClientError) ||
          error.payload.kind !== 'unavailable' ||
          !deadline.isBeforeExpiration()
        )
          throw error;
        const exit = await deadline.run(
          (signal) =>
            Promise.race([delay(25, undefined, { signal }), child.exited]),
          fixed('Recovery service did not start.'),
        );
        if (exit) {
          const failure = canopyConnectError(
            'unavailable',
            'Recovery service did not start.',
          );
          const reason = exit.signal
            ? undefined
            : w5RecoveryRefusalFromExitCode(exit.code);
          // Decode after deadline redaction; only our fixed status codes carry reasons.
          throw reason ? Object.assign(failure, { reason }) : failure;
        }
      }
    }
    // Startup is bounded separately; maintenance retains the worker's own bounds.
    deadline.dispose();
    const reply = await send(client);
    await client.close();
    client = undefined;
    const stopping = new Deadline(10000, options.signal);
    try {
      const exit = await stopping.run(
        () => child.exited,
        fixed('Recovery service did not stop.'),
      );
      if (exit.code !== 0)
        throw Object.assign(new Error('Recovery release is uncertain.'), {
          reason: 'release-uncertain',
        });
    } finally {
      stopping.dispose();
    }
    return reply;
  } catch (error) {
    await client?.close().catch(() => undefined);
    try {
      await child.terminate(AbortSignal.timeout(5000));
    } catch (cleanupError) {
      throw Object.assign(new Error('Recovery service exit is unconfirmed.'), {
        reason: 'writer-exit-unconfirmed',
        cause: error,
        cleanupError,
      });
    }
    throw error;
  } finally {
    deadline.dispose();
  }
}
