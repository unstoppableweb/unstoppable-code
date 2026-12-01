import { z } from 'zod';
import { readRemoteOperationFailure } from '@canopy/protocol/remote-control';
import {
  USAGE_LIMITS_MAX_ACCOUNTS,
  UsageLimitAccountSchema,
  UsageLimitsGetResultSchema,
  UsageLimitsSnapshotSchema,
  type UsageLimitAccount,
  type UsageLimitsGetResult,
  type UsageLimitsSnapshot,
} from '@canopy/protocol/provider-usage';
import { enforceLiveReadRate } from '../../limits/live-reads';
import { hostIdSchema } from '../../host-wire';
import type { ConnectedHostRoute } from '../../host-tool';
import { HostedChannelRefusedError } from '../../remotes/direct/hosted-tool-client';
import {
  HostedReplyMalformedError,
  HostedUsageLimitsTooLargeError,
} from '../../remotes/direct/hosted-host-operations';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import { toolError, type RetryAdvice, type ToolError } from '../../tool-errors';
import { fitReadPage } from '../hosts/read-result-budget';
import {
  DIRECT_STATUS,
  directReadError,
  directReadStatus,
} from './direct-reads';
import {
  openDirectSession,
  pageFrozenSnapshotWithMetadata,
  requireActiveRemote,
  type SnapshotBinding,
} from './target';

const MAX_USAGE_LIMITS_WAIT_MS = 25_000;
const CURSOR_PLACEHOLDER = '00000000-0000-4000-8000-000000000000';

const usageLimitsInputSchema = z.strictObject({
  host: hostIdSchema,
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.uuid().optional(),
});

const usageLimitsMetadataSchema = UsageLimitsSnapshotSchema.pick({
  snapshotAt: true,
  sources: true,
  completeness: true,
});

type UsageLimitsInput = z.infer<typeof usageLimitsInputSchema>;
type UsageLimitsMetadata = z.infer<typeof usageLimitsMetadataSchema>;
type ReadFailure = { readonly ok: false; readonly error: ToolError };
type UsageLimitsSnapshotRead =
  | { readonly ok: true; readonly snapshot: UsageLimitsSnapshot }
  | ReadFailure;

function workerFailure(status: unknown, retry?: RetryAdvice): ToolError | null {
  switch (status) {
    case 'capability_unavailable': {
      const error = toolError(
        'capability_missing',
        'Provider usage limits are not available for this host.',
      );
      return { ...error, ...(retry === undefined ? {} : { retry }) };
    }
    case 'unavailable': {
      const error = toolError(
        'unavailable',
        'Provider usage limits could not be read from this host.',
      );
      return { ...error, ...(retry === undefined ? {} : { retry }) };
    }
    case 'resource_exhausted': {
      const error = toolError(
        'resource_exhausted',
        'The provider usage result is larger than this server can return.',
      );
      return { ...error, ...(retry === undefined ? {} : { retry }) };
    }
    case 'internal':
      return toolError(
        'internal_error',
        'The host returned invalid provider usage data.',
      );
    default:
      return null;
  }
}

function directUsageFailure(error: unknown): ToolError {
  const operation = readRemoteOperationFailure(error);
  const typedFailure =
    operation === undefined
      ? null
      : workerFailure(operation.status, operation.retry.kind);
  if (typedFailure !== null) return typedFailure;
  if (error instanceof HostedUsageLimitsTooLargeError) {
    return (
      workerFailure('resource_exhausted', 'never') ?? {
        ...toolError('resource_exhausted'),
        retry: 'never',
      }
    );
  }
  if (error instanceof HostedReplyMalformedError) {
    return toolError(
      'internal_error',
      'The host returned invalid provider usage data.',
    );
  }
  const status = directReadStatus(error);
  if (
    error instanceof HostedChannelRefusedError ||
    status === DIRECT_STATUS.hostOutdated ||
    status === DIRECT_STATUS.unsupported
  ) {
    return toolError(
      'capability_missing',
      'Provider usage limits are not available for this direct connection.',
    );
  }
  return directReadError(status);
}

function usageText(
  completeness: UsageLimitsMetadata['completeness'],
  accountCount: number,
): string {
  if (completeness === 'partial') {
    return 'Some provider account data is unavailable.';
  }
  return accountCount === 0
    ? 'No connected provider accounts were reported.'
    : 'Loaded provider usage limits.';
}

class UsageLimitsReadTimeoutError extends Error {
  constructor() {
    super('Provider usage limits read timed out.');
    this.name = 'UsageLimitsReadTimeoutError';
  }
}

function withTimeout<T>(
  read: (isTimedOut: () => boolean) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new UsageLimitsReadTimeoutError());
    }, MAX_USAGE_LIMITS_WAIT_MS);
  });
  return Promise.race([
    Promise.resolve().then(() => read(() => timedOut)),
    timeout,
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function directUsageLimitsSnapshot(
  remote: ResolvedRemote,
): Promise<UsageLimitsSnapshotRead> {
  try {
    const deadline = Date.now() + MAX_USAGE_LIMITS_WAIT_MS;
    return await withTimeout(
      async (isTimedOut): Promise<UsageLimitsSnapshotRead> => {
        const opened = await openDirectSession(remote);
        if (!opened.ok) return opened;
        if (isTimedOut() || Date.now() >= deadline) {
          throw new UsageLimitsReadTimeoutError();
        }
        return {
          ok: true,
          snapshot: await opened.session.host.getUsageLimits(),
        };
      },
    );
  } catch (error) {
    if (error instanceof UsageLimitsReadTimeoutError) {
      return {
        ok: false,
        error: toolError(
          'deadline_exceeded',
          'Provider usage limits did not arrive before the read timed out.',
        ),
      };
    }
    return { ok: false, error: directUsageFailure(error) };
  }
}

function usageResult(
  host: string,
  accounts: readonly UsageLimitAccount[],
  metadata: UsageLimitsMetadata,
  nextCursor: string | null,
): UsageLimitsGetResult {
  return UsageLimitsGetResultSchema.parse({
    schemaVersion: 1,
    host,
    snapshotAt: metadata.snapshotAt,
    accounts,
    sources: metadata.sources,
    nextCursor,
    completeness: metadata.completeness,
  });
}

async function usageLimitsPage(
  input: UsageLimitsInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<
  | {
      readonly ok: true;
      readonly result: UsageLimitsGetResult;
      readonly text: string;
    }
  | ReadFailure
> {
  const binding: SnapshotBinding = {
    remoteId: remote.remoteId,
    projectId: null,
    worktreeId: null,
    noCache: false,
    filters: {
      host: input.host,
      hostPolicy: JSON.stringify(context.policy.hosts),
      transport: 'direct',
    },
  };
  const page = await pageFrozenSnapshotWithMetadata(context, {
    toolName: 'usage_limits_get',
    binding,
    cursor: input.cursor,
    limit: input.limit,
    itemSchema: UsageLimitAccountSchema,
    metadataSchema: usageLimitsMetadataSchema,
    fitPage: (accounts, metadata, hasMoreAfterPage) => {
      const fitted = fitReadPage(accounts, (candidate) => {
        const nextCursor =
          hasMoreAfterPage || candidate.length < accounts.length
            ? CURSOR_PLACEHOLDER
            : null;
        const result = usageResult(input.host, candidate, metadata, nextCursor);
        return {
          structuredContent: result,
          text: usageText(metadata.completeness, candidate.length),
        };
      });
      return fitted?.items ?? null;
    },
    load: async () => {
      const admitted = await enforceLiveReadRate({
        agentConnectionId: context.connection.externalId,
        ...(context.policy.limits?.liveReadsPerMinute === undefined
          ? {}
          : {
              liveReadsPerMinute: context.policy.limits.liveReadsPerMinute,
            }),
      });
      if (!admitted.ok) return admitted;

      // A connected host is reached directly only (CAN-5986).
      const direct = await directUsageLimitsSnapshot(remote);
      if (!direct.ok) return direct;
      const snapshot = direct.snapshot;

      if (snapshot.accounts.length > USAGE_LIMITS_MAX_ACCOUNTS) {
        return {
          ok: false,
          error: workerFailure('resource_exhausted', 'never') ?? {
            ...toolError('resource_exhausted'),
            retry: 'never',
          },
        };
      }
      return {
        ok: true,
        items: snapshot.accounts,
        metadata: {
          snapshotAt: snapshot.snapshotAt,
          sources: snapshot.sources,
          completeness: snapshot.completeness,
        },
        cut: false,
      };
    },
  });
  if (!page.ok) return page;
  return {
    ok: true,
    result: usageResult(input.host, page.items, page.metadata, page.nextCursor),
    text: usageText(page.metadata.completeness, page.items.length),
  };
}

export const connectedUsageLimitsGetRoute: ConnectedHostRoute<
  UsageLimitsInput,
  UsageLimitsGetResult
> = {
  connected: async (input, context, remote) => {
    try {
      const inactive = await requireActiveRemote(remote);
      if (inactive !== null) return inactive;
      const page = await usageLimitsPage(input, context, remote);
      return page.ok
        ? { ok: true, output: page.result, text: page.text }
        : page;
    } catch {
      return {
        ok: false,
        error: toolError(
          'unavailable',
          'Provider usage limits could not be loaded.',
        ),
      };
    }
  },
};
