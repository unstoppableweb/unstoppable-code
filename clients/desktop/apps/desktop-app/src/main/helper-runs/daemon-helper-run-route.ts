import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { StructuredHelperQueryError } from '@canopy/execution-engine/lib/helper-error-usage';
import { WorkerAgentHelperUsageSchema } from '@canopy/protocol/canopy-core';
import {
  BrokeredHelperParamsSchema,
  BrokeredHelperResultSchema,
  type BrokeredHelperParams,
  type BrokeredHelperResult,
} from '@canopy/protocol/canopy-core/worker/agent-brokered-helper';
import type { DaemonHelperRequest } from '../lib/daemon-helper-request-route';

export const DAEMON_HELPER_RUN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type DaemonHelperUnavailableReason =
  | 'platform-unserved'
  | 'daemon-unreachable';

export class DaemonHelperUnavailableError extends CanopyOperationError {
  public readonly reason: DaemonHelperUnavailableReason;

  public constructor(reason: DaemonHelperUnavailableReason) {
    super({
      kind: 'capability_unavailable',
      code: 'worker.agent.helperUnavailable',
      message: 'The background service cannot run this helper.',
      retry: { kind: 'never' },
    });
    this.reason = reason;
  }
}

interface HelperOwnerManifest {
  readonly manifest: {
    has(kind: 'operations', name: string): boolean;
  };
}

interface HelperOwner {
  instruction(
    name: 'worker.agent.helper.run',
    params: BrokeredHelperParams,
    options: { signal: AbortSignal; metadata: { idempotencyKey: string } },
  ): Promise<BrokeredHelperResult>;
}

export function daemonServesBrokeredHelper(
  owner: HelperOwnerManifest,
): boolean {
  return (
    DAEMON_HELPER_RUN_PLATFORMS[hostPlatformOperatingSystem()] &&
    owner.manifest.has('operations', 'worker.agent.helper.run')
  );
}

export async function runBrokeredHelper<T>(
  owner: () => Promise<HelperOwner>,
  request: DaemonHelperRequest,
  funding: BrokeredHelperParams['funding'],
  isResult: (value: unknown) => value is T,
  signal: AbortSignal,
): Promise<{ value: T | null; usage: BrokeredHelperResult['usage'] }> {
  let reply: BrokeredHelperResult;
  try {
    signal.throwIfAborted();
    if (!DAEMON_HELPER_RUN_PLATFORMS[hostPlatformOperatingSystem()])
      throw new DaemonHelperUnavailableError('platform-unserved');
    const helperRunId = randomUUID();
    const params = BrokeredHelperParamsSchema.parse({
      ...request,
      funding,
      helperRunId,
    });
    const client = await owner();
    signal.throwIfAborted();
    reply = BrokeredHelperResultSchema.parse(
      await client.instruction('worker.agent.helper.run', params, {
        signal,
        metadata: { idempotencyKey: helperRunId },
      }),
    );
    signal.throwIfAborted();
    if (reply.helperRunId !== helperRunId || reply.kind !== request.kind)
      throw new DaemonHelperUnavailableError('daemon-unreachable');
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CanopyClientError) {
      const { code, details } = error.payload;
      if (code === 'worker.agent.helperPolicyBlocked') throw error;
      if (code === 'worker.agent.helperFailed') {
        const usage = WorkerAgentHelperUsageSchema.safeParse(
          details && typeof details === 'object' && 'usage' in details
            ? details.usage
            : undefined,
        );
        throw new StructuredHelperQueryError(
          'The helper model run failed.',
          usage.success ? usage.data : {},
        );
      }
    }
    throw new DaemonHelperUnavailableError('daemon-unreachable');
  }
  const candidates: readonly unknown[] = reply.candidates;
  return { value: candidates.find(isResult) ?? null, usage: reply.usage };
}
