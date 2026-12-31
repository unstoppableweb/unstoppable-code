import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { safeRealpath } from '@canopy/core-runtime/node/external-projects/excluded-roots';
import { isQualifiedHostPath } from '@canopy/core-runtime/node/org-projects/folder-inspection-policy';
import type {
  ExternalProjectCandidate,
  ExternalProjectDetectedPlugin,
  ExternalProjectDiscoverRequest,
  ExternalProjectDiscoverResponse,
  ExternalProjectProvider,
} from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../lib/preferences-store';
import { readWorkspaceConfigDetailed } from '../lib/workspace-persistence';
import { requestChatHistoryProfileRefresh } from '../memory/local/chat-history-profile-refresh';
import { loadMarketplacesCacheOnly } from '../plugins/plugin-service';
import { collectChatHistoryProfileInput } from './chat-history-titles';
import { scanExternalProjectsInDaemon } from './daemon-external-project-discovery-route';
import { markExternalProjectScan } from './ledger';
import type { DiscoveredSession } from './types';
import { readSidebarItemsViaRuntime } from './workspace-reads';

const SCAN_CACHE_LIMIT = 4;

export interface CachedScan {
  scanId: string;
  scannedAt: string;
  candidates: ExternalProjectCandidate[];
  sessionsByCandidate: Map<string, DiscoveredSession[]>;
}

const scanCache = new Map<string, CachedScan>();

export function getCachedExternalProjectScan(
  scanId: string,
): CachedScan | null {
  return scanCache.get(scanId) ?? null;
}

export async function detectProviderPlugins(): Promise<
  ExternalProjectDetectedPlugin[]
> {
  const [cache, preferences] = await Promise.all([
    loadMarketplacesCacheOnly().catch(() => null),
    readPreferencesFile().catch(() => null),
  ]);
  if (!cache?.success || !cache.data) return [];
  const selected = new Set(
    (preferences?.globalPluginSelections?.pluginRefs ?? []).map(
      (ref) => `${ref.marketplaceId} ${ref.pluginName}`,
    ),
  );
  const detected: ExternalProjectDetectedPlugin[] = [];
  for (const marketplace of cache.data.marketplaces) {
    for (const plugin of marketplace.plugins) {
      const providers: ExternalProjectProvider[] = [];
      if (plugin.globalInstallStatus?.claude?.installed === true) {
        providers.push('claude');
      }
      if (plugin.globalInstallStatus?.codex?.installed === true) {
        providers.push('codex');
      }
      if (providers.length === 0) continue;
      if (selected.has(`${marketplace.id} ${plugin.name}`)) continue;
      detected.push({
        marketplaceId: marketplace.id,
        pluginName: plugin.name,
        displayName: plugin.displayName ?? plugin.name,
        providers,
      });
    }
  }
  return detected;
}

async function readPrivateRoots(): Promise<string[]> {
  const currentItems = await readSidebarItemsViaRuntime(
    'external-project-discovery',
  );
  const privateRoots = new Set<string>();
  for (const item of currentItems) {
    const read = await readWorkspaceConfigDetailed(item.id);
    if (
      read.authority === 'ok' &&
      !read.memoryMalformed &&
      read.config.privateMemory !== true
    )
      continue;
    const paths =
      item.type === 'single-repo'
        ? [item.repoPath, item.externalPath]
        : item.type === 'multi-repo'
          ? [
              item.sourceRepoPath,
              item.externalPath,
              ...item.repos.map((repo) => repo.repoPath),
            ]
          : [
              item.externalPath,
              ...read.config.repos
                .map((repo) => repo.repoPath)
                .filter((repoPath) =>
                  isQualifiedHostPath(
                    repoPath,
                    hostOperatingSystem() === 'win32',
                  ),
                ),
            ];
    for (const root of paths) {
      if (!root) continue;
      privateRoots.add(path.resolve(root));
      privateRoots.add(await safeRealpath(root));
    }
  }
  return Array.from(privateRoots);
}

export async function discoverExternalProjects(
  request: ExternalProjectDiscoverRequest,
): Promise<ExternalProjectDiscoverResponse> {
  const {
    scannedAt,
    candidates,
    sessions,
    history,
    diagnostics,
    providersDetected,
    customRootCandidates,
  } = await scanExternalProjectsInDaemon(request);
  const sessionsByCandidate = new Map(
    sessions.map((entry): [string, DiscoveredSession[]] => [
      entry.candidateId,
      entry.sessions,
    ]),
  );
  const scanId = randomUUID();
  scanCache.set(scanId, { scanId, scannedAt, candidates, sessionsByCandidate });
  while (scanCache.size > SCAN_CACHE_LIMIT) {
    const oldest = scanCache.keys().next().value;
    if (oldest === undefined) break;
    scanCache.delete(oldest);
  }
  await markExternalProjectScan(scannedAt).catch(() => undefined);
  if (history !== null) {
    void requestChatHistoryProfileRefresh(async () =>
      collectChatHistoryProfileInput({
        history,
        candidates,
        sessionsByCandidate,
        privateRoots: await readPrivateRoots(),
      }),
    );
  }

  return {
    scanId,
    scannedAt,
    candidates,
    diagnostics,
    providersDetected,
    detectedPlugins: await detectProviderPlugins(),
    customRootCandidateIds: Object.fromEntries(
      customRootCandidates.map(({ root, candidateId }) => [root, candidateId]),
    ),
  };
}
