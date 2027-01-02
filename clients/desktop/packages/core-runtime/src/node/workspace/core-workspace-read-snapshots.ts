import { randomBytes } from 'node:crypto';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';

export type CoreReadSnapshotOperation =
  | 'core.workspace.list'
  | 'core.worktree.list';

export interface CoreReadSnapshotBinding {
  readonly operation: CoreReadSnapshotOperation;
  readonly scope: {
    readonly workspaceId?: string;
    readonly organizationId?: string;
    readonly worktreeId?: string;
  };
  readonly pageSize: number;
  readonly caller?: CanopyCallerDescriptor;
}

export interface CoreReadSnapshotLimits {
  readonly lifetimeMs: number;
  readonly maxSnapshots: number;
  readonly maxSnapshotsPerCaller: number;
  readonly maxBytes: number;
}

export const CORE_READ_SNAPSHOT_LIMITS: CoreReadSnapshotLimits = {
  lifetimeMs: 10 * 60_000,
  maxSnapshots: 64,
  maxSnapshotsPerCaller: 8,
  maxBytes: 32 * 1024 * 1024,
};

const TOKEN_BYTES = 24;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

interface Snapshot<Pinned> {
  readonly caller: string;
  readonly request: string;
  readonly pinned: Pinned;
  readonly total: number;
  readonly pageSize: number;
  readonly pinnedAt: number;
  readonly expiresAt: number;
  readonly bytes: number;
  readonly tokens: Map<number, string>;
}

export interface CoreReadSnapshotPage<Pinned> {
  readonly pinned: Pinned;
  readonly offset: number;
  readonly nextCursor: string | null;
}

function refuse(
  kind: 'invalid_argument' | 'failed_precondition',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({ kind, message, retry: { kind: 'never' } });
}

function callerKey(caller: CanopyCallerDescriptor | undefined): string {
  return JSON.stringify(
    caller
      ? [
          caller.principalId,
          caller.authorityId,
          caller.interfaceKind,
          caller.clientInstanceId,
        ]
      : null,
  );
}

function requestKey(binding: CoreReadSnapshotBinding): string {
  return JSON.stringify([
    binding.operation,
    binding.scope.workspaceId ?? null,
    binding.scope.organizationId ?? null,
    binding.scope.worktreeId ?? null,
    binding.pageSize,
  ]);
}

export interface CoreReadSnapshotStore<Pinned> {
  open(
    binding: CoreReadSnapshotBinding,
    pinned: Pinned,
    total: number,
  ): string | null;
  resume(
    cursor: string,
    binding: CoreReadSnapshotBinding,
  ): CoreReadSnapshotPage<Pinned>;
  retained(): { readonly snapshots: number; readonly bytes: number };
  close(): void;
}

export function createCoreReadSnapshotStore<Pinned>(
  limits: CoreReadSnapshotLimits = CORE_READ_SNAPSHOT_LIMITS,
  now: () => number = Date.now,
): CoreReadSnapshotStore<Pinned> {
  const snapshots = new Set<Snapshot<Pinned>>();
  const pages = new Map<
    string,
    { snapshot: Snapshot<Pinned>; offset: number }
  >();
  let bytes = 0;
  let closed = false;
  let sweep: ReturnType<typeof setTimeout> | undefined;

  const token = (snapshot: Snapshot<Pinned>, offset: number): string => {
    const known = snapshot.tokens.get(offset);
    if (known) return known;
    const minted = randomBytes(TOKEN_BYTES).toString('base64url');
    snapshot.tokens.set(offset, minted);
    pages.set(minted, { snapshot, offset });
    return minted;
  };
  const evict = (snapshot: Snapshot<Pinned>): void => {
    if (!snapshots.delete(snapshot)) return;
    bytes -= snapshot.bytes;
    snapshot.tokens.forEach((minted) => pages.delete(minted));
  };
  const purgeExpired = (): void => {
    const current = now();
    for (const snapshot of Array.from(snapshots))
      if (snapshot.expiresAt <= current || current < snapshot.pinnedAt)
        evict(snapshot);
  };
  const scheduleSweep = (): void => {
    clearTimeout(sweep);
    sweep = undefined;
    if (snapshots.size === 0) return;
    const earliest = Math.min(
      ...Array.from(snapshots, (snapshot) => snapshot.expiresAt),
    );
    sweep = setTimeout(
      () => {
        purgeExpired();
        scheduleSweep();
      },
      Math.min(Math.max(0, earliest - now()), MAX_TIMER_DELAY_MS),
    );
    sweep.unref();
  };
  const evictFor = (incoming: Snapshot<Pinned>): void => {
    const own = Array.from(snapshots).filter(
      (snapshot) => snapshot.caller === incoming.caller,
    );
    for (const snapshot of own.slice(
      0,
      Math.max(0, own.length - limits.maxSnapshotsPerCaller + 1),
    ))
      evict(snapshot);
    for (const snapshot of Array.from(snapshots)) {
      if (
        snapshots.size < limits.maxSnapshots &&
        bytes + incoming.bytes <= limits.maxBytes
      )
        break;
      evict(snapshot);
    }
  };

  return {
    open: (binding, pinned, total): string | null => {
      if (total <= binding.pageSize) return null;
      if (closed)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'This listing is unavailable while Canopy shuts down.',
          retry: { kind: 'never' },
        });
      purgeExpired();
      const retained = structuredClone(pinned);
      const size = Buffer.byteLength(JSON.stringify(retained), 'utf8');
      if (size > limits.maxBytes)
        throw new CanopyOperationError({
          kind: 'resource_exhausted',
          message: 'This listing is too large to page. Narrow its scope.',
          retry: { kind: 'never' },
        });
      const pinnedAt = now();
      const snapshot: Snapshot<Pinned> = {
        caller: callerKey(binding.caller),
        request: requestKey(binding),
        pinned: retained,
        total,
        pageSize: binding.pageSize,
        pinnedAt,
        expiresAt: pinnedAt + limits.lifetimeMs,
        bytes: size,
        tokens: new Map(),
      };
      evictFor(snapshot);
      snapshots.add(snapshot);
      bytes += size;
      scheduleSweep();
      return token(snapshot, binding.pageSize);
    },
    resume: (cursor, binding): CoreReadSnapshotPage<Pinned> => {
      if (/^[0-9]+$/.test(cursor))
        throw refuse(
          'invalid_argument',
          'Numeric list cursors are no longer accepted. Restart the listing without a cursor.',
        );
      if (!TOKEN_PATTERN.test(cursor))
        throw refuse('invalid_argument', 'This list cursor is not valid.');
      purgeExpired();
      const page = pages.get(cursor);
      if (!page || page.snapshot.caller !== callerKey(binding.caller))
        throw refuse(
          'failed_precondition',
          'This list cursor has expired. Restart the listing without a cursor.',
        );
      const { snapshot, offset } = page;
      if (snapshot.request !== requestKey(binding))
        throw refuse(
          'invalid_argument',
          'This list cursor belongs to a different listing. Repeat the scope and page size it was issued for.',
        );
      const end = offset + snapshot.pageSize;
      return {
        pinned: structuredClone(snapshot.pinned),
        offset,
        nextCursor: end < snapshot.total ? token(snapshot, end) : null,
      };
    },
    retained: (): { snapshots: number; bytes: number } => {
      purgeExpired();
      return { snapshots: snapshots.size, bytes };
    },
    close: (): void => {
      closed = true;
      snapshots.clear();
      pages.clear();
      bytes = 0;
      scheduleSweep();
    },
  };
}
