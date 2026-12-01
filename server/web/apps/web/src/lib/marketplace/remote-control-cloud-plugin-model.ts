import type { PluginInfo } from '@canopy/protocol/plugins';
import type { CatalogPluginDetailModel } from './catalog-plugin-detail-model';

/** Serializable summary of a curated manifest, which has no rich model. */
export type RemoteControlCloudPluginEntry = Pick<
  PluginInfo,
  'name' | 'author' | 'description' | 'homepage' | 'logoUrl' | 'tryNowPrompt'
> & {
  /** The curated plugin's stable catalog key, its runtime `pluginName`. */
  catalogKey?: string;
  bundledLogo?: string;
  brandMark?: boolean;
  categories: readonly string[];
  components: {
    skills: number;
    mcpServers: number;
    commands: number;
    agents: number;
  };
};

/** Public detail passed from the server to standalone and paired fallback pages. */
export type RemoteControlCloudPlugin =
  | { source: 'catalog'; model: CatalogPluginDetailModel }
  | { source: 'curated'; entry: RemoteControlCloudPluginEntry };
