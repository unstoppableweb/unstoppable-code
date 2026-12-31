import type { PinnedShareablePluginRef } from '@canopy/protocol';

/**
 * CAN-10044: the commit a share pins can't be had: not reachable, or the
 * plugin is one its marketplace hosts or a built-in. Never names the commit.
 */
export const SHARED_PLUGIN_PIN_UNAVAILABLE =
  "This plugin isn't installed. The version the share names couldn't be downloaded.";
import type { PluginsAPI } from '@canopy/execution-engine/types/plugins';
import type { SkillsAPI } from '../../types/skills';

/**
 * What a shared skill, plugin or collection import reads and installs
 * through. The renderer passes its preload APIs; Electron main passes the
 * owners those APIs reach (CAN-6003), so both import the same way.
 */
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
    /**
     * Downloads a plugin `ref`, the share's own, named (CAN-9986). Main holds
     * it to the strict source rule and records it as shared. There is no
     * plain install here: nothing a share names installs any other way.
     * With no `sourceUrl`, a plugin its marketplace hosts: only the record
     * (CAN-10027). A commit the ref pins is downloaded exactly or refused
     * (CAN-10044).
     */
    installSharedPlugin(
      ref: PinnedShareablePluginRef,
      marketplaceId: string,
      pluginName: string,
      sourceUrl: string,
    ): ReturnType<PluginsAPI['installPlugin']>;
  };
  /** Whether shared skills carry receipts: the organization-projects flag. */
  receiptsEnforced(): boolean;
}

/** A function's parameters after the port, for callers that bind one. */
export type AfterPort<T extends unknown[]> = T extends [
  SharedImportPort,
  ...infer Rest,
]
  ? Rest
  : never;
