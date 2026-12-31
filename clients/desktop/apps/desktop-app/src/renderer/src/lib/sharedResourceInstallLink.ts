import type { DesktopShareDeepLinkAudience } from '@canopy/protocol/share-deep-link';
import type { UnifiedEntryRef } from '@canopy/protocol/unified-entry';
import type { DeepLinkShareOpenEvent } from '@canopy/desktop-shared/types';
import type { ShareInstallEntity } from '@canopy/ui-app/sharing/share-install-copy';

export type SharedResourceScope = 'private' | 'team' | 'organization';

export function shareScopeAudience(
  scope: SharedResourceScope | undefined,
): DesktopShareDeepLinkAudience | null {
  if (scope === 'team') return 'TEAM';
  if (scope === 'organization') return 'ORGANIZATION';
  return null;
}

export function sharedResourceInstallLink(input: {
  entity: ShareInstallEntity;
  externalId: string;
  scope: SharedResourceScope | undefined;
}): DeepLinkShareOpenEvent | null {
  const audience = shareScopeAudience(input.scope);
  if (audience === null) return null;
  return {
    entity: input.entity,
    externalId: input.externalId,
    intent: 'install',
    audience,
  };
}

const PUBLIC_SHARE_ENTITY: Readonly<
  Record<
    Extract<UnifiedEntryRef, { type: 'public-share' }>['shareKind'],
    ShareInstallEntity
  >
> = {
  skill: 'skill',
  plugin: 'plugin',
  pipeline: 'pipeline',
  agent: 'agent',
  blueprint: 'workspace',
  automation: 'automation',
  collection: 'collection',
};

export interface SharedInstallInventory {
  readonly sharedSkills: readonly {
    readonly id: string;
    readonly shareScope: SharedResourceScope;
  }[];
  readonly sharedCollections: readonly {
    readonly id: string;
    readonly shareScope: SharedResourceScope;
  }[];
  readonly sharedAgents: readonly {
    readonly id: string;
    readonly shareScope: SharedResourceScope;
  }[];
  readonly sharedPlugins: readonly {
    readonly externalId: string;
    readonly shareScope: SharedResourceScope;
  }[];
  readonly sharedBlueprints: readonly {
    readonly externalId: string;
    readonly audience: DesktopShareDeepLinkAudience;
    readonly pinnedContentHash: string;
  }[];
  readonly sharedAutomations: readonly {
    readonly id: string;
    readonly shareScope: SharedResourceScope;
  }[];
}

export function marketplaceEntryInstallLink(
  ref: UnifiedEntryRef,
  inventory: SharedInstallInventory,
): DeepLinkShareOpenEvent | null | undefined {
  switch (ref.type) {
    case 'shared-skill': {
      const skill = inventory.sharedSkills.find(
        (item) => item.id === ref.skillId,
      );
      return skill
        ? sharedResourceInstallLink({
            entity: 'skill',
            externalId: skill.id,
            scope: skill.shareScope,
          })
        : null;
    }
    case 'shared-collection': {
      const collection = inventory.sharedCollections.find(
        (item) => item.id === ref.collectionId,
      );
      return collection
        ? sharedResourceInstallLink({
            entity: 'collection',
            externalId: collection.id,
            scope: collection.shareScope,
          })
        : null;
    }
    case 'shared-agent': {
      const agent = inventory.sharedAgents.find(
        (item) => item.id === ref.agentId,
      );
      return agent
        ? sharedResourceInstallLink({
            entity: 'agent',
            externalId: agent.id,
            scope: agent.shareScope,
          })
        : null;
    }
    case 'shared-plugin': {
      const plugin = inventory.sharedPlugins.find(
        (item) => item.externalId === ref.pluginId,
      );
      return plugin
        ? sharedResourceInstallLink({
            entity: 'plugin',
            externalId: plugin.externalId,
            scope: plugin.shareScope,
          })
        : null;
    }
    case 'shared-blueprint': {
      const blueprint = inventory.sharedBlueprints.find(
        (item) => item.externalId === ref.blueprintId,
      );
      return blueprint ? sharedBlueprintInstallLink(blueprint) : null;
    }
    case 'shared-automation': {
      const automation = inventory.sharedAutomations.find(
        (item) => item.id === ref.automationId,
      );
      return automation
        ? sharedResourceInstallLink({
            entity: 'automation',
            externalId: automation.id,
            scope: automation.shareScope,
          })
        : null;
    }
    case 'curated-automation':
      return curatedAutomationInstallLink({ key: ref.key });
    case 'public-share':
      return {
        entity: PUBLIC_SHARE_ENTITY[ref.shareKind],
        externalId: ref.externalId,
        intent: 'install',
      };
    default:
      return undefined;
  }
}

export function sharedBlueprintInstallLink(blueprint: {
  readonly externalId: string;
  readonly audience: DesktopShareDeepLinkAudience;
  readonly pinnedContentHash: string;
}): DeepLinkShareOpenEvent {
  return {
    entity: 'workspace',
    externalId: blueprint.externalId,
    intent: 'install',
    audience: blueprint.audience,
    expectedWorkspaceTemplateContentHash: blueprint.pinnedContentHash,
  };
}

export function curatedAutomationInstallLink(automation: {
  readonly key: string;
  readonly contentHash?: string;
}): DeepLinkShareOpenEvent {
  return {
    entity: 'automation',
    externalId: automation.key,
    intent: 'install',
    automationSource: 'curated',
    ...(automation.contentHash !== undefined
      ? { expectedAutomationContentHash: automation.contentHash }
      : {}),
  };
}
