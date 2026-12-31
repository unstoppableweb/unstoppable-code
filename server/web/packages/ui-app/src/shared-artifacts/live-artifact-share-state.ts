import { useSyncExternalStore } from 'react';
import type {
  LiveArtifactServing,
  LiveArtifactsClient,
} from '@canopy/app-core';
import type { LiveArtifact } from '@canopy/protocol/canopy-core';
import {
  MAX_LIVE_ARTIFACT_PORT,
  MIN_LIVE_ARTIFACT_PORT,
  type LiveArtifactOfflineReason,
  type LiveArtifactWorkspace,
} from '@canopy/protocol/shared-artifacts';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { sharedArtifactWorkOrganizationId } from './shared-artifact-view-model';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
]);

export function liveArtifactPagePort(url: string): number | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host) && !host.endsWith('.localhost')) return null;
  const port =
    parsed.port === ''
      ? parsed.protocol === 'https:'
        ? 443
        : 80
      : Number(parsed.port);
  return Number.isInteger(port) &&
    port >= MIN_LIVE_ARTIFACT_PORT &&
    port <= MAX_LIVE_ARTIFACT_PORT
    ? port
    : null;
}

let revision = 0;
const listeners = new Set<() => void>();

export function publishLiveArtifactChange(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useLiveArtifactRevision(): number {
  return useSyncExternalStore(
    subscribe,
    () => revision,
    () => 0,
  );
}

export interface LiveArtifactLocalStatus {
  readonly connected: boolean;
  readonly port: number;
  readonly offlineReason: LiveArtifactOfflineReason | null;
  readonly lastConnectedAt: string | null;
}

export function liveArtifactLocalStatus(
  served: readonly LiveArtifactServing[],
  artifactId: string,
): LiveArtifactLocalStatus | null {
  const id = artifactId.toLowerCase();
  const entry = served.find((item) => item.artifactId.toLowerCase() === id);
  if (entry === undefined) return null;
  return {
    connected: entry.connected,
    port: entry.port,
    offlineReason: entry.offlineReason ?? null,
    lastConnectedAt: entry.lastConnectedAt ?? null,
  };
}

export function liveArtifactConnected(
  artifact: LiveArtifact,
  local: LiveArtifactLocalStatus | null | undefined,
): boolean {
  return local?.connected ?? artifact.live.connected;
}

export type LiveArtifactAppState = 'online' | 'connecting' | 'offline';

export function liveArtifactAppState(
  artifact: LiveArtifact,
  local: LiveArtifactLocalStatus | null | undefined,
): LiveArtifactAppState {
  if (liveArtifactConnected(artifact, local)) return 'online';
  return local !== null && local !== undefined && local.offlineReason === null
    ? 'connecting'
    : 'offline';
}

export interface LiveArtifactPortState {
  readonly artifact: LiveArtifact | null;
  readonly local?: LiveArtifactLocalStatus | null;
  readonly movable: readonly {
    readonly artifact: LiveArtifact;
    readonly port: number;
  }[];
}

export async function readLiveArtifactPortState(
  live: Pick<LiveArtifactsClient, 'get' | 'servedIn'>,
  workspace: LiveArtifactWorkspace,
  port: number,
): Promise<LiveArtifactPortState> {
  if (live.servedIn === undefined) return { artifact: null, movable: [] };
  const served = await live.servedIn(workspace);
  const wanted = served.filter(
    (entry) => entry.port === port || !entry.connected,
  );
  const read = await Promise.all(
    wanted.map(async (entry) => {
      try {
        const artifact = await live.get(entry.artifactId);
        return artifact.kind === 'live' ? { entry, artifact } : null;
      } catch (error) {
        if (entry.port === port) throw error;
        return null;
      }
    }),
  );
  let artifact: LiveArtifact | null = null;
  const movable: { artifact: LiveArtifact; port: number }[] = [];
  for (const found of read) {
    if (found === null) continue;
    if (found.entry.port === port) artifact = found.artifact;
    else if (found.artifact.takedown === null)
      movable.push({ artifact: found.artifact, port: found.entry.port });
  }
  return {
    artifact,
    local:
      artifact === null ? null : liveArtifactLocalStatus(served, artifact.id),
    movable,
  };
}

export interface LiveArtifactShareContext {
  readonly context: WorkspaceContext | undefined;
  readonly publicLinkOrganizationId: string | null;
}

export function liveArtifactShareContext(navigation: {
  readonly context: WorkspaceContext | undefined;
  readonly personalOrganizationId: string | null;
}): LiveArtifactShareContext {
  return {
    context: navigation.context,
    publicLinkOrganizationId: sharedArtifactWorkOrganizationId(
      undefined,
      navigation.context,
      navigation.personalOrganizationId,
    ),
  };
}
