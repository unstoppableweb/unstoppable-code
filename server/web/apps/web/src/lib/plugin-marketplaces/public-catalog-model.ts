import type {
  CapabilityBundleFileTreeEntry,
  PluginDetails,
} from '@canopy/protocol';
import type { HarnessCompatibility } from '@canopy/protocol/plugins';

export interface SystemMarketplacePlugin {
  harnessCompatibility?: HarnessCompatibility;
  marketplaceId: string;
  pluginKey: string;
  name: string;
  description: string;
  tryNowPrompt?: string;
  version: string | null;
  categories: string[];
  contentHash: string;
  homepage?: string | null;
  authorName?: string | null;
  logo?:
    | { type: 'url'; url: string }
    | {
        type: 'asset';
        path: string;
        sha256: string;
        size: number;
        contentType: string;
      }
    | null;
  readme?: string | null;
  readmeTruncated?: boolean;
  details?: PluginDetails;
  /** Exact exposed entry documents, including supported generated Codex members. */
  componentFiles?: string[];
  sourceUrl: string | null;
  license: string | null;
  providerSupport: { claude: boolean; codex: boolean };
  members: {
    skills: Array<{ name: string; description: string }>;
    commands: Array<{ name: string; description: string }>;
    agents: Array<{ name: string; description: string }>;
    mcpServers: string[];
  };
  manifests: {
    claude: CapabilityBundleFileTreeEntry[];
    codex: CapabilityBundleFileTreeEntry[];
  };
  updatedAt: string;
}

export interface SystemMarketplaceCatalog {
  id: string;
  name: string;
  revision: string;
  plugins: SystemMarketplacePlugin[];
}
