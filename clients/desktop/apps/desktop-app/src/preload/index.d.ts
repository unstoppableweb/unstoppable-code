import type { SkillShareNudgeAPI } from '@canopy/desktop-shared/lib/skill-share-nudge';
import type { SkillSuggestionsAPI } from '@canopy/desktop-shared/lib/skill-suggestions';
import { type ElectronAPI } from '@electron-toolkit/preload';
import { type CanopyApi } from '@canopy/desktop-shared/types';
import type { CollectionsAPI } from './api/collections-api';
import type { PipelinesAPI } from './api/pipelines-api';
import type { PluginsAPI } from './api/plugins-api';
import type { McpServersAPI } from './api/mcp-servers-api';
import type { SkillsAPI } from './api/skills-api';
import type { AgentModelsAPI } from './api/agents-api';
import type { InvocableInventoryAPI } from './api/invocable-inventory-api';
import type { InstalledItemsAPI } from '@canopy/desktop-shared/types/installed-items';
import type { CanopyCoreRelayApi } from '../shared/canopy-core-relay';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';

export type { BrowserApi } from '@canopy/desktop-shared/types';

declare module '@canopy/desktop-shared/types' {
  interface CreateChatProjectRequest {
    submissionId?: string;
  }
}

declare global {
  interface Window {
    electron: ElectronAPI;
    appErrors?: {
      resolve(message: string): unknown;
      resolveOperationFailure(message: string): unknown;
      hasConflictingOperationFailures?(message: string): boolean;
      resolveCoworkFolderMissing?(
        message: string,
        workspaceId: string,
      ): unknown;
    };
    platform: NodeJS.Platform;
    localPlatform?: NodeJS.Platform;
    api: CanopyApi;
    canopyClientTransport?: RemoteIpcTransport;
    canopyCore: CanopyCoreRelayApi;
    collections: CollectionsAPI;
    pipelines: PipelinesAPI;
    plugins: PluginsAPI;
    skills: SkillsAPI;
    agents: AgentModelsAPI;
    installedItems: InstalledItemsAPI;
    invocableInventory: InvocableInventoryAPI;
    skillShareNudge: SkillShareNudgeAPI;
    skillSuggestions: SkillSuggestionsAPI;
    mcpServers: McpServersAPI;
    devInfo: {
      isDev: boolean;
      branch: string | null;
    };
  }
}
