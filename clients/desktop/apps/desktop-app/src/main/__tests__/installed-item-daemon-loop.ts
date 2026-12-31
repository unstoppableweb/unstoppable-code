import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS,
  INSTALLED_ITEM_HOST_GRANT,
} from '@canopy/protocol/canopy-core';
import { join } from 'node:path';
import {
  createDaemonWorkspaceContextStore,
  type DaemonWorkspaceContextHeld,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  createDaemonInstalledItemUninstall,
  createDaemonPluginMutationSlot,
} from '../../../../core-daemon/src/installed-item-uninstall';
import { PluginMutationQueue } from '../../../../core-daemon/src/plugin-mutation';

const OPERATIONS = new Set<string>([
  ...Object.keys(CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS),
  'core.catalog.installedItems.hostRequests',
]);

export function isInstalledItemUninstallCaller(caller: unknown): boolean {
  return (
    typeof caller === 'object' &&
    caller !== null &&
    'clientInstanceId' in caller &&
    caller.clientInstanceId === 'electron-main:installed-items'
  );
}

export interface InstalledItemDaemonLoop {
  connection(): Promise<{ client: unknown; signal: AbortSignal }>;
  syncAccount(): Promise<void>;
  readonly log: string[];
  close(): void;
}

export function installedItemDaemonLoop(options: {
  readonly dataRoot: () => string;
  readonly reachable?: () => boolean;
}): InstalledItemDaemonLoop {
  const log: string[] = [];
  const queue = new PluginMutationQueue();
  const lifetime = new AbortController();
  const context = {
    requestId: 'installed-item-daemon-loop',
    metadata: {},
    signal: lifetime.signal,
    caller: {
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      clientInstanceId: 'electron-main:installed-items',
      principalId: 'local-desktop-user',
      grants: [INSTALLED_ITEM_HOST_GRANT],
    },
  } as unknown as CanopyHandlerContext;
  const store = createDaemonWorkspaceContextStore({
    dataRoot: join(options.dataRoot(), 'installed-item-daemon-loop'),
  });
  let synced: Promise<void> | undefined;
  const syncAccount = async (): Promise<void> => {
    const { getWorkspaceContextService, getWorkspaceScopingContext } =
      await import('../lib/workspace-context-service');
    const service = getWorkspaceContextService();
    await store.syncAccount({
      accountId: service.accountId(),
      organizations: service
        .getState()
        .organizations.map(({ id, name, logoUrl, role }) => ({
          id,
          name,
          role,
          ...(logoUrl !== undefined && { logoUrl }),
        })),
      organizationProjectsAvailable: getWorkspaceScopingContext() !== undefined,
    });
  };
  const module = createDaemonInstalledItemUninstall({
    dataRoot: options.dataRoot(),
    workspaceContext: () => ({
      hold: async <T>(
        work: (current: DaemonWorkspaceContextHeld) => Promise<T>,
      ): Promise<T> => {
        synced ??= syncAccount();
        await synced;
        return store.hold(work);
      },
    }),
    preferences: () => ({
      readTyped: async (): Promise<{
        preferences: PreferencesData;
        authority: 'ok';
      }> => {
        const { readPreferencesFile } =
          await import('../lib/preferences-store');
        return {
          preferences: await readPreferencesFile(),
          authority: 'ok' as const,
        };
      },
      updateTyped: async (
        updater: (latest: PreferencesData) => Partial<PreferencesData> | null,
      ): Promise<{ previous: PreferencesData; next: PreferencesData }> => {
        const { updatePreferencesFile } =
          await import('../lib/preferences-store');
        let previous: PreferencesData | undefined;
        const next = await updatePreferencesFile((current) => {
          previous = current;
          return updater(current) ?? {};
        });
        return {
          previous: previous ?? next,
          next,
        };
      },
    }),
    slot: createDaemonPluginMutationSlot(queue),
    harnessRecords: () => ({
      updateHarnessRecords: (): Promise<{ removed: boolean }> =>
        Promise.resolve({ removed: true }),
    }),
    claudeLauncher: () => undefined,
    skillInstallState: () => undefined,
    readHarnessRecords: () => Promise.resolve({}),
    log: (line) => log.push(line),
  });
  const instructions = module.module.handlers.instructions as Record<
    string,
    (params: unknown, context: CanopyHandlerContext) => Promise<unknown>
  >;
  const streams = module.module.handlers.streams as Record<
    string,
    (
      params: unknown,
      context: CanopyHandlerContext,
      sink: unknown,
    ) => Promise<() => void>
  >;
  const client = {
    signal: lifetime.signal,
    manifest: {
      has: (_kind: string, name: string): boolean => OPERATIONS.has(name),
    },
    instruction: (name: string, params: unknown): Promise<unknown> => {
      const definition =
        CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS[
          name as keyof typeof CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS
        ];
      const run = instructions[name];
      if (!definition || !run)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'not_found',
            message: `Not served here: ${name}.`,
            retry: { kind: 'never' },
          }),
        );
      return run(definition.params.parse(params), context);
    },
    openStream: async (
      name: string,
      params: unknown,
    ): Promise<{
      onFrame(listener: (frame: unknown) => void): () => void;
      close(): void;
    }> => {
      const listeners = new Set<(frame: unknown) => void>();
      let sequence = 0;
      const release = await streams[name]?.(params, context, {
        emit: (item: unknown) => {
          for (const listener of listeners) listener({ kind: 'item', item });
          sequence += 1;
          return { epoch: 'loop', sequence };
        },
        end: () => {
          for (const listener of listeners) listener({ kind: 'end' });
        },
      });
      return {
        onFrame: (listener: (frame: unknown) => void): (() => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        close: (): void => {
          listeners.clear();
          release?.();
        },
      };
    },
  };
  return {
    connection: async () => {
      if (options.reachable?.() === false) {
        const { markUnreachable } =
          await import('../canopy-runtime/electron-daemon-connection');
        throw markUnreachable(
          new Error('daemon socket dir missing'),
          'host_unavailable',
        );
      }
      return { client, signal: lifetime.signal };
    },
    syncAccount: async () => {
      synced = syncAccount();
      await synced;
    },
    log,
    close: () => {
      store.dispose();
      module.close();
      queue.close();
      lifetime.abort();
    },
  };
}
