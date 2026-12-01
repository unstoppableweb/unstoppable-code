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

/**
 * Which of a project's default plugins its chats cannot use (REG-3042), so
 * project settings can show each with its status and a Remove action. The
 * defaults are resolved the way a chat's bundle is, by the producer, so the
 * settings say exactly what a chat would. Only refs the defaults name
 * themselves are answered; a degraded one still works and is left out.
 *
 * A `gone` record reads as `unavailable`: the defaults serve chats of every
 * brand, but `ctx` names only the brand of the host that opened the settings,
 * and a picker drops a gone ref from its save. So a default stays until it is
 * removed, and each chat's own rebuild prunes what is gone for its brand.
 *
 * Best effort: the settings load must not fail because a default could not
 * be classified, so a failure answers nothing and is logged.
 */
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

/**
 * {@link workspaceDefaultsUnavailable} for the project settings load: the
 * defaults as stored, resolved in the project's owner lane with the caller's
 * session and brand. Answers nothing when the session cannot be bridged.
 */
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
