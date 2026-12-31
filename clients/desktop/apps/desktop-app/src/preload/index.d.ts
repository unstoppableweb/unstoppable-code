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

/**
 * In-app browser preload bridge surface, declared on `window.api.browser`.
 *
 * The interface is defined once in `@canopy/desktop-shared` (alongside the rest
 * of the browser transport types) and attached to `Window['api']` via the
 * `browser` member of {@link CanopyApi}. It is re-surfaced here so the preload
 * package — which implements the bridge in `index.ts` — declares the matching
 * `BrowserApi` shape. See the browser transport types for the per-method
 * channel mapping and the `onEvent` subscription contract.
 */
export type { BrowserApi } from '@canopy/desktop-shared/types';

declare module '@canopy/desktop-shared/types' {
  interface CreateChatProjectRequest {
    /**
     * Per-submission retry identity from the local create flow (CAN-9912 L6 S2).
     * Reused across retries of the same failed submission so a lost reply
     * replays the daemon's receipt instead of creating a duplicate, while a
     * new submission with the same name mints a fresh create.
     */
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
    /**
     * This computer's platform; differs from `platform` in a window that
     * shows another computer. Absent outside the app's preload.
     */
    localPlatform?: NodeJS.Platform;
    api: CanopyApi;
    /**
     * The renderer CanopyClient's transport, limited to the portable
     * adapter's channels (`@canopy/ipc-canopy-client`). Absent outside the
     * app's preload.
     */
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
