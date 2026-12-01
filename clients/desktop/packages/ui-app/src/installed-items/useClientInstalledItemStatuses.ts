'use client';

import { useMemo } from 'react';
import type {
  CanopyClient,
  InstalledItemsChangedEvent,
} from '@canopy/app-core';
import type {
  InstalledItemSnapshot,
  InstalledItemTarget,
  ListInstalledItemStatusRequest,
} from '@canopy/protocol/installed-items';
import {
  useInstalledItemStatuses,
  type InstalledItemSnapshotState,
  type InstalledItemStatusController,
  type InstalledItemStatusSource,
} from '@canopy/ui-shared';

const LOADING: InstalledItemSnapshotState = { kind: 'loading' };

/** The workspace scope a status read asks the host to report. */
export type InstalledItemStatusScope =
  ListInstalledItemStatusRequest['context'];

/**
 * The error code a portable adapter gives a host on a release without the
 * installed-item channels (`REMOTE_HOST_OUTDATED_CODE` in
 * `@canopy/ipc-canopy-client`, which this package does not depend on).
 */
const HOST_OUTDATED_CODE = 'remote_host_outdated';

/**
 * The host's update message when it refused an operation because its release
 * is too old, or null for any other failure.
 */
export function hostOutdatedMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  return Reflect.get(error, 'code') === HOST_OUTDATED_CODE &&
    error.message.trim() !== ''
    ? error.message
    : null;
}

export interface InstalledItemStatusSourceOptions {
  /**
   * The scope to read. Omitted, the read sends no argument and the host
   * reports its own current scope.
   */
  readonly context?: InstalledItemStatusScope;
  /**
   * Called with the targets an uninstall's result names as removed, only
   * when the host answered; never for a failed or unanswered request.
   */
  readonly onRemoved?: (removed: readonly InstalledItemTarget[]) => void;
  /** Per subscriber: schedule a read, or reuse a read for the same mutation. */
  readonly onStatusChange?: (
    event: InstalledItemsChangedEvent,
    refresh: () => Promise<boolean>,
  ) => void;
}

/**
 * Adapts a {@link CanopyClient} to the shared {@link InstalledItemStatusSource}
 * (CAN-7442). Reads coalesce: while one read is in flight, any number of
 * further requests share a single trailing read, so a burst of
 * `installedItems.changed` pushes costs at most two reads.
 */
export function installedItemStatusSourceFromClient(
  client: CanopyClient,
  options: InstalledItemStatusSourceOptions = {},
): InstalledItemStatusSource {
  let inFlight: Promise<InstalledItemSnapshot> | null = null;
  let trailing: Promise<InstalledItemSnapshot> | null = null;
  const query = async (): Promise<InstalledItemSnapshot> => {
    const context = options.context;
    if (context === undefined)
      return client.query('installedItems.listStatus', {});
    return client.query('installedItems.listStatus', { context });
  };
  const start = (): Promise<InstalledItemSnapshot> => {
    const read = query();
    inFlight = read;
    const clear = (): void => {
      if (inFlight === read) inFlight = null;
    };
    void read.then(clear, clear);
    return read;
  };
  return {
    unsupportedReason: hostOutdatedMessage,
    listStatus() {
      const current = inFlight;
      if (current === null) return start();
      trailing ??= current
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          trailing = null;
          return start();
        });
      return trailing;
    },
    setStatus: (request) =>
      client.command(
        'installedItems.setStatus',
        options.context === undefined
          ? request
          : { ...request, context: options.context },
      ),
    uninstall: async (request) => {
      const result = await client.command(
        'installedItems.uninstall',
        options.context === undefined
          ? request
          : { ...request, context: options.context },
      );
      if (result.removed.length > 0) options.onRemoved?.(result.removed);
      return result;
    },
    subscribe: (refresh) =>
      client.subscribe('installedItems.changed', (event) => {
        if (options.onStatusChange === undefined) void refresh();
        else options.onStatusChange(event, refresh);
      }),
  };
}

export interface UseClientInstalledItemStatusesInput extends Pick<
  InstalledItemStatusSourceOptions,
  'onStatusChange'
> {
  /** The host client, or null when the page has none to read from. */
  readonly client: CanopyClient | null;
  /** Shown while the host can't serve status. */
  readonly unsupportedReason: string;
  /**
   * Changes whenever the host's capabilities may have changed or its
   * connection reopened: the hook re-reads the capability then, and takes a
   * fresh snapshot, since pushes were missed while the connection was down.
   */
  readonly generation: string;
  /**
   * See {@link InstalledItemStatusSourceOptions.onRemoved}. Keep its identity
   * stable: a new callback rebuilds the source and reads the snapshot again.
   */
  readonly onRemoved?: (removed: readonly InstalledItemTarget[]) => void;
  /**
   * The browser tab's scope. `undefined` (scoping off, or a host-scoped
   * reader) sends no argument; `null` (scoping on but still loading) defers
   * the read. A new scope replaces the source and hides the previous rows.
   */
  readonly context?: InstalledItemStatusScope | null;
}

function scopeKey(
  context: InstalledItemStatusScope | null | undefined,
): string {
  if (context === undefined) return 'host';
  if (context === null) return 'loading';
  return context.kind === 'personal'
    ? 'personal'
    : `organization:${context.organizationId}`;
}

function scopeFromKey(key: string): InstalledItemStatusScope | undefined {
  if (key === 'personal') return { kind: 'personal' };
  const prefix = 'organization:';
  return key.startsWith(prefix)
    ? { kind: 'organization', organizationId: key.slice(prefix.length) }
    : undefined;
}

/**
 * Installed-item status through a {@link CanopyClient} (CAN-7442). It is
 * read-only with `unsupportedReason` while `installedItemStatus` is off, and
 * read-only with the host's update message once a host on an older release
 * refuses the read; that refusal is not retried until `generation` changes.
 * Uninstall is offered only when `canUninstall` is true.
 */
export function useClientInstalledItemStatuses({
  client,
  unsupportedReason,
  generation,
  onRemoved,
  onStatusChange,
  context,
}: UseClientInstalledItemStatusesInput): InstalledItemStatusController & {
  readonly canUninstall: boolean;
} {
  const statusOn = client?.capabilities.installedItemStatus === true;
  const canUninstall =
    statusOn && client?.capabilities.installedItemUninstall === true;
  const scope = scopeKey(context);
  const deferred = scope === 'loading';
  const source = useMemo(
    () => {
      void generation;
      return client !== null && statusOn && !deferred
        ? installedItemStatusSourceFromClient(client, {
            context: scopeFromKey(scope),
            onRemoved,
            onStatusChange,
          })
        : null;
    },
    // `generation` and `scope` rebuild the source, so a reopened connection
    // or another tab scope reads again and never shows the previous rows.
    [client, generation, statusOn, deferred, scope, onRemoved, onStatusChange],
  );
  const controller = useInstalledItemStatuses(source, unsupportedReason);
  // The shared hook hides a previous source's rows itself. A deferred read
  // has no source yet, but it is loading, not unsupported.
  const state: InstalledItemSnapshotState =
    deferred && statusOn && client !== null ? LOADING : controller.state;
  const { pendingKeys, refresh, refreshAndReport, setStatus, uninstall } =
    controller;
  return useMemo(
    () => ({
      state,
      pendingKeys,
      refresh,
      refreshAndReport,
      setStatus,
      uninstall,
      canUninstall,
    }),
    [
      state,
      pendingKeys,
      refresh,
      refreshAndReport,
      setStatus,
      uninstall,
      canUninstall,
    ],
  );
}
