import { createHash } from 'node:crypto';
import {
  PIPELINE_PACKAGE_GRANTS,
  PipelinePackageInstallReleaseResultSchema,
  PipelinePackageInstallRestoreResultSchema,
  PipelinePackageInstallRepinResultSchema,
  PipelinePackageInstallInsertIfAbsentResultSchema,
  PipelinePackageInstallRemoveResultSchema,
  PipelinePackageInstallUpsertResultSchema,
  type CanopyCallerDescriptor,
  type PipelinePackageInstallInsertIfAbsentParams,
  type PipelinePackageInstallInsertIfAbsentResult,
  type PipelinePackageInstallRemoveParams,
  type PipelinePackageInstallRemoveResult,
  type PipelinePackageInstallReleaseParams,
  type PipelinePackageInstallReleaseResult,
  type PipelinePackageInstallRepinParams,
  type PipelinePackageInstallRepinResult,
  type PipelinePackageInstallRestoreParams,
  type PipelinePackageInstallRestoreResult,
  type PipelinePackageInstallUpsertParams,
  type PipelinePackageInstallUpsertResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  MAX_REPLAY_ENTRIES,
  PipelinePackageInstallLedgerRefusedError,
  type PipelinePackageInstallWriteOptions,
  type PipelinePackageInstallWriter,
} from './write';

/*
 * `core.pipeline.packageInstalls.*` (CAN-9910, Audit #430): the daemon's
 * writes to `<data>/pipeline-package-installs.json`, through the ledger's one
 * locked writer. Only the desktop app on this machine may write; the daemon
 * composition grants the write grant to the launching desktop's proven peer
 * alone.
 */

export const PIPELINE_PACKAGE_INSTALL_CALLER_REFUSED_MESSAGE =
  'Package installs are recorded only by the desktop app on this machine.';

export const CORE_PIPELINE_PACKAGE_INSTALL_WRITE_OPERATIONS = [
  'core.pipeline.packageInstalls.upsert',
  'core.pipeline.packageInstalls.remove',
  'core.pipeline.packageInstalls.insertIfAbsent',
  'core.pipeline.packageInstalls.repinLocalContent',
  'core.pipeline.packageInstalls.restore',
  'core.pipeline.packageInstalls.releasePackage',
] as const;

const NEVER = { kind: 'never' } as const;

// Persist only digests, never caller IDs, request keys or package payloads.
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface ReplayEntry {
  readonly fingerprint: string;
  result: Promise<unknown>;
  /** Set once the write settled; only settled entries are evicted. */
  settled: boolean;
  /** Past its commit boundary: every request joining it may see it commit. */
  dispatched: boolean;
  /** Requests still waiting on the write; it stops when none is left. */
  live: number;
  readonly controller: AbortController;
  readonly markDispatched: (() => void)[];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableJson(Reflect.get(value, key))}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function idempotencyConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message:
      'The idempotency key was already used with other package install parameters.',
    retry: NEVER,
  });
}

function isAllowedDesktopCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    (caller.principalId === 'local-desktop-user' ||
      caller.principalId === 'local-user') &&
    caller.interfaceKind === 'desktop' &&
    !caller.clientInstanceId.startsWith('portal-session:')
  );
}

function admit(context: CanopyHandlerContext): void {
  if (
    isAllowedDesktopCaller(context.caller) &&
    context.caller.grants.includes(PIPELINE_PACKAGE_GRANTS.write)
  ) {
    return;
  }
  throw new CanopyOperationError({
    kind: 'permission_denied',
    code: 'core.pipeline.callerRefused',
    message: PIPELINE_PACKAGE_INSTALL_CALLER_REFUSED_MESSAGE,
    retry: NEVER,
  });
}

async function refusedAsPrecondition<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PipelinePackageInstallLedgerRefusedError) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.pipeline.packageInstalls.ledgerRefused',
          message: error.message,
          retry: NEVER,
        },
        error,
      );
    }
    throw error;
  }
}

export function createCorePipelinePackageInstallWriteHandlers(
  writer: PipelinePackageInstallWriter,
): {
  'core.pipeline.packageInstalls.upsert': (
    params: PipelinePackageInstallUpsertParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageInstallUpsertResult>;
  'core.pipeline.packageInstalls.remove': (
    params: PipelinePackageInstallRemoveParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageInstallRemoveResult>;
  'core.pipeline.packageInstalls.insertIfAbsent': (
    params: PipelinePackageInstallInsertIfAbsentParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageInstallInsertIfAbsentResult>;
  'core.pipeline.packageInstalls.repinLocalContent': (
    params: PipelinePackageInstallRepinParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageInstallRepinResult>;
  'core.pipeline.packageInstalls.restore': (
    params: PipelinePackageInstallRestoreParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageInstallRestoreResult>;
  'core.pipeline.packageInstalls.releasePackage': (
    params: PipelinePackageInstallReleaseParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageInstallReleaseResult>;
} {
  // A replayed key answers the first request's result instead of writing
  // again, so a retry after a lost reply never undoes a later write for the
  // same owner; the key with other parameters is a conflict. A failed write
  // releases its key so the same request can be retried. The write runs on
  // its own signal, cancelled only when every request waiting on it has gone,
  // so a retry that joins it never inherits the first request's cancel.
  const replays = new Map<string, ReplayEntry>();

  function attach(entry: ReplayEntry, context: CanopyHandlerContext): void {
    if (context.markDispatched) {
      if (entry.dispatched) context.markDispatched();
      else entry.markDispatched.push(context.markDispatched);
    }
    entry.live += 1;
    const leave = (): void => {
      entry.live -= 1;
      if (entry.live === 0 && !entry.settled)
        entry.controller.abort(context.signal.reason);
    };
    if (context.signal.aborted) leave();
    else context.signal.addEventListener('abort', leave, { once: true });
  }

  function evictSettled(): void {
    if (replays.size < MAX_REPLAY_ENTRIES) return;
    for (const [key, entry] of replays) {
      if (!entry.settled) continue;
      replays.delete(key);
      if (replays.size < MAX_REPLAY_ENTRIES) return;
    }
  }

  function keyed<T>(
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
    schema: { parse: (value: unknown) => T },
    run: (options: PipelinePackageInstallWriteOptions) => Promise<T>,
  ): Promise<T> {
    admit(context);
    const idempotencyKey = context.metadata.idempotencyKey;
    const fingerprint = digest(stableJson(params));
    // JSON keeps caller, client, operation and key apart whatever they hold.
    const replayKey =
      idempotencyKey === undefined
        ? undefined
        : JSON.stringify([
            context.caller.principalId,
            context.caller.clientInstanceId,
            operation,
            idempotencyKey,
          ]);
    const cached = replayKey === undefined ? undefined : replays.get(replayKey);
    // A write every request left before its commit boundary checks that
    // under the lock and never lands, so a resend starts the write again
    // rather than inherit that cancel.
    const existing =
      cached && cached.controller.signal.aborted && !cached.dispatched
        ? undefined
        : cached;
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        return Promise.reject(idempotencyConflict());
      if (!existing.settled) attach(existing, context);
      return existing.result.then((value) => schema.parse(value));
    }
    if (replayKey !== undefined) {
      evictSettled();
      // Every kept entry is a write still in flight: take no new key until
      // one settles, so the replay map stays bounded.
      if (replays.size >= MAX_REPLAY_ENTRIES)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'resource_exhausted',
            message: 'Too many package install writes are in flight.',
            retry: { kind: 'same_idempotency_key' },
          }),
        );
    }
    const controller = new AbortController();
    const entry: ReplayEntry = {
      fingerprint,
      result: Promise.resolve(),
      settled: false,
      dispatched: false,
      live: 0,
      controller,
      markDispatched: [],
    };
    const result = refusedAsPrecondition(() =>
      run({
        ...(replayKey === undefined
          ? {}
          : {
              receipt: {
                key: digest(replayKey),
                fingerprint,
                conflict: idempotencyConflict,
              },
            }),
        signal: controller.signal,
        onCommitBoundary: () => {
          entry.dispatched = true;
          for (const mark of entry.markDispatched.splice(0)) mark();
        },
      }),
    );
    entry.result = result;
    attach(entry, context);
    result.then(
      () => {
        entry.settled = true;
      },
      () => {
        entry.settled = true;
        if (replayKey !== undefined && replays.get(replayKey) === entry)
          replays.delete(replayKey);
      },
    );
    if (replayKey !== undefined) replays.set(replayKey, entry);
    return result;
  }

  return {
    'core.pipeline.packageInstalls.upsert': (params, context) =>
      keyed(
        'upsert',
        params,
        context,
        PipelinePackageInstallUpsertResultSchema,
        async (options) => {
          await writer.upsert(params.record, options);
          return {};
        },
      ),
    'core.pipeline.packageInstalls.remove': (params, context) =>
      keyed(
        'remove',
        params,
        context,
        PipelinePackageInstallRemoveResultSchema,
        async (options) => {
          await writer.remove(params.owner, {
            ...options,
            ...(params.ifRecord !== undefined
              ? { ifRecord: params.ifRecord }
              : {}),
            ...(params.ifPackageDigest !== undefined
              ? { ifPackageDigest: params.ifPackageDigest }
              : {}),
          });
          return {};
        },
      ),
    'core.pipeline.packageInstalls.insertIfAbsent': (params, context) =>
      keyed(
        'insertIfAbsent',
        params,
        context,
        PipelinePackageInstallInsertIfAbsentResultSchema,
        async (options) => ({
          inserted: await writer.insertIfAbsent(params.record, options),
        }),
      ),
    'core.pipeline.packageInstalls.repinLocalContent': (params, context) =>
      keyed(
        'repinLocalContent',
        params,
        context,
        PipelinePackageInstallRepinResultSchema,
        async (options) => ({
          repinned: await writer.repinLocalContent(
            params.owner,
            params.expected,
            params.next,
            options,
          ),
        }),
      ),
    'core.pipeline.packageInstalls.restore': (params, context) =>
      keyed(
        'restore',
        params,
        context,
        PipelinePackageInstallRestoreResultSchema,
        async (options) => ({
          restored: await writer.restore(
            params.owner,
            params.expected,
            params.replacement,
            options,
          ),
        }),
      ),
    'core.pipeline.packageInstalls.releasePackage': (params, context) =>
      keyed(
        'releasePackage',
        params,
        context,
        PipelinePackageInstallReleaseResultSchema,
        async (options) => ({
          released: await writer.releasePackage(
            params.packageDigest,
            params.observed,
            options,
          ),
        }),
      ),
  };
}
