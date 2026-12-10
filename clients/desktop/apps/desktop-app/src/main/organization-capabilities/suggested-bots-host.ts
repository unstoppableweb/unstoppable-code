import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { OrganizationSuggestedBotsView } from '@canopy/desktop-shared/lib/organization-capabilities';
import { getWorkspaceScopingContext } from '../lib/workspace-context-service';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { sendToWebContents } from '../lib/web-contents-send';
import {
  createOrganizationSuggestedBotsService,
  type OrganizationSuggestedBotsService,
} from './suggested-bots';
import { createWebCoreOrganizationCapabilityCalls } from './web-core-calls';

/** The app's suggested Bots service (CAN-9817): one per process. */
let service: OrganizationSuggestedBotsService | null = null;

function broadcast(view: OrganizationSuggestedBotsView): void {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed())
      sendToWebContents(
        window.webContents,
        IPC_CHANNELS.organizationSuggestedBotsChanged,
        view,
      );
}

function productionService(): OrganizationSuggestedBotsService {
  if (service) return service;
  const calls = createWebCoreOrganizationCapabilityCalls();
  service = createOrganizationSuggestedBotsService({
    read: (organizationId) => calls.organizationDefaults(organizationId),
    async context() {
      const account = await readCanopyCloudAccountWithStatus().catch(
        () => null,
      );
      const entry = account?.status === 'ok' ? account.entry : null;
      // The organization the window's sidebar scopes to, if one.
      const scope = getWorkspaceScopingContext();
      const organizationId =
        scope?.kind === 'organization' ? scope.organizationId : null;
      return {
        accountId: entry?.account?.id ?? null,
        organizationId,
        organizationName:
          entry?.organizations?.find(
            (organization) => organization.id === organizationId,
          )?.name ?? null,
      };
    },
    onChanged: broadcast,
  });
  return service;
}

/** The selected organization's suggested Bots, for the Bots list. */
export function listOrganizationSuggestedBots(): Promise<OrganizationSuggestedBotsView> {
  return productionService().list();
}

/**
 * Reads the suggestions again with the organization's shared set: called
 * wherever organization capabilities refresh. A failure keeps the last list.
 */
export function refreshOrganizationSuggestedBots(organizationId: string): void {
  void productionService()
    .refreshOrganization(organizationId)
    .catch(() => undefined);
}
