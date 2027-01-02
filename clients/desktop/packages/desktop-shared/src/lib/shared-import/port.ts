import type { PinnedShareablePluginRef } from '@canopy/protocol';

export const SHARED_PLUGIN_PIN_UNAVAILABLE =
  "This plugin isn't installed. The version the share names couldn't be downloaded.";
import type { PluginsAPI } from '@canopy/execution-engine/types/plugins';
import type { SkillsAPI } from '../../types/skills';

export interface SharedImportPort {
  skills: Pick<
    SkillsAPI,
    | 'getShared'
    | 'installCapabilityPackage'
    | 'installSkills'
    | 'loadSkills'
    | 'readRawSkill'
    | 'recordShareOrigin'
    | 'writeRawSkill'
  >;
  plugins: Pick<
    PluginsAPI,
    | 'addMarketplace'
    | 'installBuiltInPlugin'
    | 'loadMarketplaces'
    | 'loadMarketplacesCacheOnly'
    | 'refreshMarketplaces'
  > & {
    installSharedPlugin(
      ref: PinnedShareablePluginRef,
      marketplaceId: string,
      pluginName: string,
      sourceUrl: string,
    ): ReturnType<PluginsAPI['installPlugin']>;
  };
  receiptsEnforced(): boolean;
}

export type AfterPort<T extends unknown[]> = T extends [
  SharedImportPort,
  ...infer Rest,
]
  ? Rest
  : never;
