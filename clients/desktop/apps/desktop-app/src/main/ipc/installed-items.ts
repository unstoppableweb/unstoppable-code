import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  ListInstalledItemStatusArgsSchema,
  SetInstalledItemStatusRequestSchema,
  type InstalledItemSnapshot,
  type ListInstalledItemStatusRequest,
  UninstallInstalledItemRequestSchema,
} from '@canopy/protocol/installed-items';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';
import { getWorkspaceScopingContext } from '../lib/workspace-context-service';
import { subscribeWorkspaceConfigWritten } from '../plugins/project-plugin-defaults-cache';
import { subscribeOrganizationLayerChanged } from '../organization-capabilities/service';
import { notifyInstalledItemSnapshotChanged } from '../installed-items/installed-item-events';
import { subscribeDesktopInventoryChanges } from '../services/desktop-inventory-sync-signals';
import {
  installedItemMutationAdmission,
  unscopedInstalledItemMutationAdmission,
  withVerifiedUnscopedInstalledItemScope,
  withVerifiedInstalledItemScope,
} from '../installed-items/installed-item-admission';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { registerIpcHandler } from './register';

export function registerInstalledItemHandlers(): () => void {
  registerIpcHandler<
    [request?: ListInstalledItemStatusRequest],
    InstalledItemSnapshot
  >(INSTALLED_ITEM_CHANNELS.LIST_STATUS, async (_event, ...args) => {
    const parsed = ListInstalledItemStatusArgsSchema.safeParse(args);
    if (!parsed.success)
      throw classifyError(
        new Error(
          'Expected zero arguments or one installed item status scope.',
        ),
        'input.not_accepted',
      );
    const explicitContext = parsed.data[0]?.context !== undefined;
    const context = parsed.data[0]?.context ?? getWorkspaceScopingContext();
    if (context === undefined)
      return withVerifiedUnscopedInstalledItemScope(async () => {
        const { listInstalledItemStatusInDaemon } =
          await import('../lib/daemon-installed-item-route');
        return listInstalledItemStatusInDaemon(null);
      });
    return withVerifiedInstalledItemScope(
      context,
      parsed.data[0]?.expectedWorkspaceRevision,
      parsed.data[0]?.expectedAccountEpoch,
      async () => {
        const { listInstalledItemStatusInDaemon } =
          await import('../lib/daemon-installed-item-route');
        return listInstalledItemStatusInDaemon(context);
      },
      !explicitContext,
    );
  });
  registerIpcHandler(
    INSTALLED_ITEM_CHANNELS.SET_STATUS,
    async (event, request: unknown) => {
      const parsed = SetInstalledItemStatusRequestSchema.parse(request);
      const { expectedWorkspaceRevision, expectedAccountEpoch, ...operation } =
        parsed;
      const hostDerived = operation.context === undefined;
      const context = operation.context ?? getWorkspaceScopingContext();
      const admission =
        context === undefined
          ? await unscopedInstalledItemMutationAdmission(
              expectedWorkspaceRevision,
              expectedAccountEpoch,
            )
          : await installedItemMutationAdmission(
              context,
              expectedWorkspaceRevision,
              expectedAccountEpoch,
              hostDerived,
            );
      const { setInstalledItemStatusInDaemon } =
        await import('../lib/daemon-installed-item-route');
      // A Remote Control bridge window keeps the in-process fallback.
      const bridge = resolveRemoteBridgeSender(event.sender) !== null;
      return setInstalledItemStatusInDaemon(
        context === undefined ? operation : { ...operation, context },
        admission,
        bridge,
      );
    },
  );
  registerIpcHandler(
    INSTALLED_ITEM_CHANNELS.UNINSTALL,
    async (event, request: unknown) => {
      const parsed = UninstallInstalledItemRequestSchema.parse(request);
      // CAN-9911 L5: the core daemon admits (expected revision and account
      // epoch, the host-derived scope), serializes and records the
      // uninstall. Every window, Remote Control included (R4), refuses an
      // outage with nothing removed: there is no in-process path.
      const { uninstallInstalledItemOnDaemon } =
        await import('../lib/daemon-installed-item-uninstall-route');
      return uninstallInstalledItemOnDaemon({
        request: parsed,
        initiator:
          resolveRemoteBridgeSender(event.sender) === null
            ? 'window'
            : 'remote_control',
      });
    },
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const scheduleRefresh = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      notifyInstalledItemSnapshotChanged();
    }, 250);
    timer.unref();
  };
  const stopWorkspace = subscribeWorkspaceConfigWritten(scheduleRefresh);
  const stopOrganization = subscribeOrganizationLayerChanged(scheduleRefresh);
  const stopCollections = subscribeDesktopInventoryChanges((kinds) => {
    if (kinds.includes('collections')) scheduleRefresh();
  });
  return () => {
    stopWorkspace();
    stopOrganization();
    stopCollections();
    clearTimeout(timer);
  };
}
