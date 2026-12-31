import type { PluginInfo } from '@canopy/protocol/plugins';
import type { CatalogPluginDetailModel } from './catalog-plugin-detail-model';

export type RemoteControlCloudPluginEntry = Pick<
  PluginInfo,
  'name' | 'author' | 'description' | 'homepage' | 'logoUrl' | 'tryNowPrompt'
> & {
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

export type RemoteControlCloudPlugin =
  | { source: 'catalog'; model: CatalogPluginDetailModel }
  | { source: 'curated'; entry: RemoteControlCloudPluginEntry };
