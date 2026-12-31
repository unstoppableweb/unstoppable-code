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
      const { installedItemService } =
        await import('../installed-items/installed-item-service');
      return installedItemService.setStatus(
        context === undefined ? operation : { ...operation, context },
        // A Remote Control bridge window keeps the in-process fallback.
        resolveRemoteBridgeSender(event.sender) === null
          ? { ...admission, windowCall: true }
          : admission,
      );
    },
  );
  registerIpcHandler(
    INSTALLED_ITEM_CHANNELS.UNINSTALL,
    async (event, request: unknown) => {
      const parsed = UninstallInstalledItemRequestSchema.parse(request);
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
      const { installedItemService } =
        await import('../installed-items/installed-item-service');
      return installedItemService.uninstall(
        context === undefined ? operation : { ...operation, context },
        // As set-status: this computer's window refuses a device MCP
        // removal's outage; a Remote Control bridge window keeps the
        // in-process fallback until W2b.
        resolveRemoteBridgeSender(event.sender) === null
          ? { ...admission, windowCall: true }
          : admission,
      );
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
