import type { ChatSettings } from '@canopy/protocol/portable-tasks';
import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatTabPluginSelections,
} from '@canopy/protocol/remote-control/shell';
import type { CloudWorktreeFirstChatInput } from '@/lib/cloud/cloud-worktrees';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import {
  managedChatModelProviderError,
  managedChatProviderModelInputError,
  managedPlanModeRefusal,
} from './chat-settings';
import { resolveManagedCloudTaskCreatePluginSelections } from './cloud-plugin-selections';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';

type CloudTaskCreateFirstChatDefaults = Omit<
  CloudWorktreeFirstChatInput,
  'externalId' | 'title'
>;

type CloudTaskCreateSettingsMapping =
  | { readonly ok: true; readonly firstChat: CloudTaskCreateFirstChatDefaults }
  | { readonly ok: false; readonly error: ToolError };

function unsupportedSettings(): ToolError {
  return toolError(
    'capability_missing',
    'The requested settings are not available for this chat.',
  );
}

export function cloudTaskCreateSettingsInputError(
  settings: ChatSettings | undefined,
): ToolError | null {
  if (settings?.auto === true && settings.model !== undefined) {
    return toolError(
      'invalid_argument',
      'Choose either a model or automatic routing, not both.',
    );
  }
  if (settings?.speed === 'ultrafast' || settings?.thinkingLevel === 'ultra') {
    return unsupportedSettings();
  }
  const providerError = managedChatProviderModelInputError(settings);
  if (providerError !== null) return providerError;
  return managedPlanModeRefusal(settings);
}

export async function mapCloudTaskCreateSettings(input: {
  readonly context: ServerAuthorizedToolContext;
  readonly owner: VerifiedWorkOwner;
  readonly catalogBrand?: string;
  readonly settings?: ChatSettings;
}): Promise<CloudTaskCreateSettingsMapping> {
  const inputError = cloudTaskCreateSettingsInputError(input.settings);
  if (inputError !== null) return { ok: false, error: inputError };

  const settings = input.settings;
  let catalog: Awaited<ReturnType<typeof loadCloudModelCatalogForUser>> | null =
    null;
  if (settings?.model !== undefined || settings?.auto === true) {
    try {
      catalog = await loadCloudModelCatalogForUser(input.context.user.id, {
        owner: input.owner,
        workOwner: input.owner,
        ...(settings.model === undefined
          ? {}
          : { modelDefinitionId: settings.model }),
      });
    } catch {
      return { ok: false, error: unsupportedSettings() };
    }
  }

  if (settings?.auto === true) {
    if (catalog?.modelLibrary !== 'unlocked') {
      return { ok: false, error: unsupportedSettings() };
    }
    try {
      const user = await getCanopyApiUserById(input.context.user.id);
      if (user === null || !(await isModelRoutingEnabledForBrowserUser(user))) {
        return { ok: false, error: unsupportedSettings() };
      }
    } catch {
      return { ok: false, error: unsupportedSettings() };
    }
  }

  let modelHarness: RemoteControlChatAgentProviderType | undefined;
  if (settings?.model !== undefined && catalog !== null) {
    const model = catalog.models.find((item) => item.id === settings.model);
    const providerError = managedChatModelProviderError(
      settings,
      model?.provider,
    );
    if (providerError !== null) return { ok: false, error: providerError };
    if (
      model === undefined ||
      (catalog.modelLibrary !== 'unlocked' &&
        model.libraryEligibility !== 'available')
    ) {
      return { ok: false, error: unsupportedSettings() };
    }
    const harness = model.harness ?? catalog.modelHarnesses[settings.model];
    modelHarness =
      harness === 'claude' || harness === 'codex' ? harness : undefined;
  }

  const firstChat: CloudTaskCreateFirstChatDefaults = {
    ...(settings?.model === undefined
      ? {}
      : { modelDefinitionId: settings.model }),
    ...(settings?.auto === true ? { modelSelectionMode: 'auto' as const } : {}),
    ...(settings?.thinkingLevel === undefined ||
    settings.thinkingLevel === 'ultra'
      ? {}
      : { thinkingLevel: settings.thinkingLevel }),
    ...(settings?.speed === undefined
      ? {}
      : { fastMode: settings.speed === 'fast' }),
    ...(input.catalogBrand === undefined
      ? {}
      : { catalogBrand: input.catalogBrand }),
  };

  if (settings?.plugins !== undefined) {
    const resolved = await resolveManagedCloudTaskCreatePluginSelections(
      input.context,
      {
        owner: input.owner,
        catalogBrand: input.catalogBrand ?? null,
        ...(modelHarness === undefined ? {} : { providerType: modelHarness }),
        itemIds: settings.plugins,
      },
    );
    if (!resolved.ok) return resolved;
    const pluginSelections: RemoteControlChatTabPluginSelections =
      resolved.selections;
    return {
      ok: true,
      firstChat: { ...firstChat, pluginSelections },
    };
  }
  return { ok: true, firstChat };
}
