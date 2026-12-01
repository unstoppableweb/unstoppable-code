import 'server-only';

import { cache } from 'react';
import { respondCloudCapabilityCatalog } from '@/lib/cloud/read-responses/capability-catalog';
import { respondCloudCuratedMcpServers } from '@/lib/cloud/read-responses/curated-mcp-servers';
import { respondCloudMcpConnections } from '@/lib/cloud/read-responses/mcp-connections';
import { respondCloudModels } from '@/lib/cloud/read-responses/models';
import { respondCloudRetained } from '@/lib/cloud/read-responses/retained';
import { respondCloudWorkspaceSettings } from '@/lib/cloud/read-responses/workspace-settings';
import {
  respondSharedWithMe,
  respondSharedByMe,
} from '@/lib/shared-containers/read-responses';
import { loadWorkspaceContextOrganizations } from '@/lib/teams/workspace-context-organizations';
import {
  settingsWorkspaceOf,
  storedStarterPromptsOf,
} from '@/lib/cloud/workspace-settings-body';
import { pickSuggestedPrompts } from '@/components/remote-control/suggestedPrompts';
import { loadAppFirstScreen } from './app-first-screen.server';
import {
  CLOUD_RETAINED_PATH,
  CLOUD_WORKSPACES_PATH,
  CURATED_MCP_SERVERS_PATH,
  MCP_CONNECTIONS_PATH,
  cloudCapabilityCatalogPath,
  cloudWorkspaceSettingsPath,
  modelCatalogPath,
  sharedContainerListPath,
} from './first-screen-paths';
import {
  firstScreenBody,
  type FirstScreenPayload,
  type FirstScreenRead,
  type FirstScreenStarterPrompts,
} from './first-screen-payload';
import {
  chatFirstScreenProject,
  chatRouteSelection,
  listedCloudWorkspaces,
} from './chat-first-screen-target';
import {
  type FirstScreenLoad,
  type FirstScreenReadSpec,
  firstScreenUser,
  readFirstScreenAll,
  trackFirstScreenLoad,
} from './first-screen-read.server';

/**
 * The opened project's stored starter prompts, picked here for the same
 * reason the generic pool is picked on the server (`suggestedPrompts.ts`).
 */
function starterPromptsOf(
  workspaceExternalId: string,
  settings: FirstScreenRead | undefined,
): FirstScreenStarterPrompts | undefined {
  const workspace = settingsWorkspaceOf(firstScreenBody(settings));
  const stored = workspace === null ? null : storedStarterPromptsOf(workspace);
  return stored === null || stored === undefined
    ? undefined
    : { workspaceExternalId, prompts: pickSuggestedPrompts(stored) };
}

/**
 * The chat surface's first-screen data: what its stage-one bootstrap reads
 * (retained items, the model catalog, shared listings) and, for the project
 * the surface opens on, its settings and capability catalog and the account's
 * MCP rows. The project is the one the browser opens on: the route chat's,
 * the selection cookie's, or the default the browser picks from the same
 * listing (`chat-first-screen-target.ts`).
 */
const readChatFirstScreen = cache(
  async (routeChatId: string | null): Promise<FirstScreenPayload | null> => {
    try {
      const user = await firstScreenUser();
      if (user === null) return null;
      const [app, organizations] = await Promise.all([
        loadAppFirstScreen().promise,
        // The organizations the chat surface lists shared chats for, read as
        // the protected layout reads them.
        loadWorkspaceContextOrganizations(user).catch(() => []),
      ]);
      if (app === null) return null;
      const workspaces = listedCloudWorkspaces(
        app.reads[CLOUD_WORKSPACES_PATH],
      );
      const projectId = chatFirstScreenProject(
        workspaces,
        (routeChatId === null
          ? null
          : chatRouteSelection(workspaces, routeChatId)) ??
          app.selection ??
          null,
      );
      const scope = projectId === undefined ? {} : { workspaceId: projectId };
      const specs: FirstScreenReadSpec[] = [
        {
          name: 'cloud-models',
          path: modelCatalogPath(scope),
          family: 'cloud',
          respond: respondCloudModels,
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
          name: 'cloud-retained',
          path: CLOUD_RETAINED_PATH,
          family: 'cloud',
          respond: respondCloudRetained,
        },
      ];
      if (projectId !== undefined) {
        specs.push(
          {
            name: 'cloud-workspace-settings',
            path: cloudWorkspaceSettingsPath(projectId),
            family: 'cloud',
            respond: (request) =>
              respondCloudWorkspaceSettings(request, projectId),
          },
          {
            name: 'cloud-capability-catalog',
            path: cloudCapabilityCatalogPath(projectId),
            family: 'cloud',
            respond: respondCloudCapabilityCatalog,
          },
        );
      }
      for (const { id: organizationId } of organizations) {
        specs.push(
          {
            name: 'shared-with-me',
            path: sharedContainerListPath('shared-with-me', organizationId),
            family: 'account',
            respond: respondSharedWithMe,
          },
          {
            name: 'shared-by-me',
            path: sharedContainerListPath('shared-by-me', organizationId),
            family: 'account',
            respond: respondSharedByMe,
          },
        );
      }
      const reads = await readFirstScreenAll(specs);
      const starterPrompts =
        projectId === undefined
          ? undefined
          : starterPromptsOf(
              projectId,
              reads[cloudWorkspaceSettingsPath(projectId)],
            );
      return {
        accountKey: app.accountKey,
        authGeneration: app.authGeneration,
        reads,
        ...(starterPrompts === undefined ? {} : { starterPrompts }),
      };
    } catch {
      return null;
    }
  },
);

export const loadChatFirstScreen = cache(
  (routeChatId: string | null): FirstScreenLoad =>
    trackFirstScreenLoad(readChatFirstScreen(routeChatId)),
);
