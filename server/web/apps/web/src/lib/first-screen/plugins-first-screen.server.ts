import 'server-only';

import { cache } from 'react';
import { respondCloudCuratedMcpServers } from '@/lib/cloud/read-responses/curated-mcp-servers';
import { respondCloudMcpConnections } from '@/lib/cloud/read-responses/mcp-connections';
import { respondBrowserDesktopInventory } from '@/lib/desktop-inventory/read-responses/browser-inventory';
import { respondCuratedAutomations } from '@/lib/remote-control/read-responses/marketplace/curated-automations';
import { respondCuratedPipelines } from '@/lib/remote-control/read-responses/marketplace/curated-pipelines';
import { respondSharedAgents } from '@/lib/remote-control/read-responses/marketplace/shared-agents';
import { respondSharedAutomations } from '@/lib/remote-control/read-responses/marketplace/shared-automations';
import { respondSharedCollections } from '@/lib/remote-control/read-responses/marketplace/shared-collections';
import { respondSharedPipelines } from '@/lib/remote-control/read-responses/marketplace/shared-pipelines';
import { respondSharedPlugins } from '@/lib/remote-control/read-responses/marketplace/shared-plugins';
import { respondSharedProjectTemplates } from '@/lib/remote-control/read-responses/marketplace/shared-project-templates';
import { respondSharedSkills } from '@/lib/remote-control/read-responses/marketplace/shared-skills';
import {
  CURATED_AUTOMATIONS_PATH,
  CURATED_MCP_SERVERS_PATH,
  CURATED_PIPELINES_PATH,
  DESKTOP_INVENTORY_PATH,
  MCP_CONNECTIONS_PATH,
  SHARED_AGENTS_PATH,
  SHARED_AUTOMATIONS_PATH,
  SHARED_COLLECTIONS_PATH,
  SHARED_PIPELINES_PATH,
  SHARED_PLUGINS_PATH,
  SHARED_PROJECT_TEMPLATES_PATH,
  SHARED_SKILLS_PATH,
  marketplaceFirstPagePath,
} from './first-screen-paths';
import type { FirstScreenPayload } from './first-screen-payload';
import {
  type FirstScreenLoad,
  firstScreenUser,
  readFirstScreenAll,
  trackFirstScreenLoad,
} from './first-screen-read.server';
import { loadAppFirstScreen } from './app-first-screen.server';

/**
 * The Marketplace's first-screen data: the synced desktop inventory, the
 * curated pipeline and MCP catalogs, the account's MCP connections, and the
 * first page of every cloud list it shows. Never rejects; an unanswered read
 * is left to the browser.
 */
const readPluginsFirstScreen = cache(
  async (): Promise<FirstScreenPayload | null> => {
    try {
      // After the app-wide reads, which the rail cannot stream: they get the
      // database first, and these stream behind the page's fallback.
      await loadAppFirstScreen().promise;
      const user = await firstScreenUser();
      if (user === null) return null;
      const reads = await readFirstScreenAll([
        {
          name: 'desktop-inventory',
          path: DESKTOP_INVENTORY_PATH,
          family: 'account',
          respond: (request) => respondBrowserDesktopInventory(request),
        },
        {
          name: 'curated-pipelines',
          path: marketplaceFirstPagePath(CURATED_PIPELINES_PATH),
          family: 'account',
          respond: respondCuratedPipelines,
        },
        {
          name: 'cloud-curated-mcp-servers',
          path: CURATED_MCP_SERVERS_PATH,
          family: 'cloud',
          respond: respondCloudCuratedMcpServers,
        },
        {
          name: 'cloud-mcp-connections',
          path: MCP_CONNECTIONS_PATH,
          family: 'cloud',
          respond: (request) => respondCloudMcpConnections(request),
        },
        {
          name: 'shared-automations',
          path: marketplaceFirstPagePath(SHARED_AUTOMATIONS_PATH),
          family: 'account',
          respond: respondSharedAutomations,
        },
        {
          name: 'curated-automations',
          path: marketplaceFirstPagePath(CURATED_AUTOMATIONS_PATH),
          family: 'account',
          respond: respondCuratedAutomations,
        },
        {
          name: 'shared-skills',
          path: marketplaceFirstPagePath(SHARED_SKILLS_PATH),
          family: 'account',
          respond: respondSharedSkills,
        },
        {
          name: 'shared-pipelines',
          path: marketplaceFirstPagePath(SHARED_PIPELINES_PATH),
          family: 'account',
          respond: respondSharedPipelines,
        },
        {
          name: 'shared-collections',
          path: marketplaceFirstPagePath(SHARED_COLLECTIONS_PATH),
          family: 'account',
          respond: respondSharedCollections,
        },
        {
          name: 'shared-agents',
          path: marketplaceFirstPagePath(SHARED_AGENTS_PATH),
          family: 'account',
          respond: respondSharedAgents,
        },
        {
          name: 'shared-plugins',
          path: SHARED_PLUGINS_PATH,
          family: 'account',
          respond: respondSharedPlugins,
        },
        {
          name: 'shared-project-templates',
          path: SHARED_PROJECT_TEMPLATES_PATH,
          family: 'account',
          respond: respondSharedProjectTemplates,
        },
      ]);
      return {
        accountKey: user.accountKey,
        authGeneration: user.authGeneration,
        reads,
      };
    } catch {
      return null;
    }
  },
);

export const loadPluginsFirstScreen = cache(
  (): FirstScreenLoad => trackFirstScreenLoad(readPluginsFirstScreen()),
);
