import {
  capabilityUnavailableDisposition,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { getWorkspaceCapabilityDefaults } from '@/lib/cloud/cloud-service';
import { loggerFor } from '@/lib/logger';
import { resolveCapabilityProducerContext } from './cloud-chat-capability-request';
import {
  resolveCapabilityBundle,
  type CapabilityBundleProducerContext,
} from './capability-bundle-producer';
import { CapabilityBundleTooLargeError } from './cloud-chat-capabilities';
import { isEmptyPluginSelection } from './plugin-selection-overrides';

const logger = loggerFor('workspace-default-unavailability');

export async function workspaceDefaultsUnavailable(
  defaults: RemoteControlChatTabPluginSelections | null,
  ctx: CapabilityBundleProducerContext,
): Promise<CapabilityUnavailable[]> {
  if (isEmptyPluginSelection(defaults) || defaults === null) return [];
  try {
    const { unavailable } = await resolveCapabilityBundle(defaults, ctx);
    return unavailable.flatMap((record): CapabilityUnavailable[] => {
      if (record.ref.via.kind !== 'direct') return [];
      const disposition = capabilityUnavailableDisposition(record);
      if (disposition === 'degraded') return [];
      return disposition === 'gone'
        ? [{ ...record, disposition: 'unavailable' }]
        : [record];
    });
  } catch (error) {
    if (!(error instanceof CapabilityBundleTooLargeError))
      logger.warn('project default plugins not classified', {
        error: error instanceof Error ? error.message : String(error),
      });
    return [];
  }
}

export async function workspaceSettingsDefaultsUnavailable(
  request: Request,
  sessionUser: CurrentAccountUser,
  workspaceExternalId: string,
): Promise<CapabilityUnavailable[]> {
  try {
    const context = await resolveCapabilityProducerContext(
      request,
      sessionUser,
    );
    if (context === null || context instanceof Response) return [];
    const defaults = await getWorkspaceCapabilityDefaults(
      sessionUser.id,
      workspaceExternalId,
      request,
    );
    return await workspaceDefaultsUnavailable(
      defaults.defaultPluginSelections,
      {
        ...context,
        ownerOrganizationId: defaults.ownerOrganizationId,
      },
    );
  } catch (error) {
    logger.warn('project default plugins not classified', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
