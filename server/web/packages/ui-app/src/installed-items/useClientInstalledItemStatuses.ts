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

export type InstalledItemStatusScope =
  ListInstalledItemStatusRequest['context'];

const HOST_OUTDATED_CODE = 'remote_host_outdated';

export function hostOutdatedMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  return Reflect.get(error, 'code') === HOST_OUTDATED_CODE &&
    error.message.trim() !== ''
    ? error.message
    : null;
}

export interface InstalledItemStatusSourceOptions {
  readonly context?: InstalledItemStatusScope;
  readonly onRemoved?: (removed: readonly InstalledItemTarget[]) => void;
  readonly onStatusChange?: (
    event: InstalledItemsChangedEvent,
    refresh: () => Promise<boolean>,
  ) => void;
}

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
  readonly client: CanopyClient | null;
  readonly unsupportedReason: string;
  readonly generation: string;
  readonly onRemoved?: (removed: readonly InstalledItemTarget[]) => void;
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
  const source = useMemo(() => {
    void generation;
    return client !== null && statusOn && !deferred
      ? installedItemStatusSourceFromClient(client, {
          context: scopeFromKey(scope),
          onRemoved,
          onStatusChange,
        })
      : null;
  }, [
    client,
    generation,
    statusOn,
    deferred,
    scope,
    onRemoved,
    onStatusChange,
  ]);
  const controller = useInstalledItemStatuses(source, unsupportedReason);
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
