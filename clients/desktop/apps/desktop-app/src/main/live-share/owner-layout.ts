import type {
  LiveShareOwnerLayoutRequest,
  LiveShareOwnerLayoutResult,
} from '@canopy/protocol/live-share';
import { publishLiveShareLayoutInDaemon } from '../canopy-runtime/daemon-live-share-route';
import type { LiveShareShownDevServers } from './dev-servers';

export interface LiveShareOwnerLayoutOptions {
  readonly flagEnabled: () => boolean;
  readonly signedIn: () => boolean;
  readonly shown: LiveShareShownDevServers;
  readonly log?: (message: string, details?: unknown) => void;
}

const latestRequest = new Map<string, number>();
let requests = 0;

export async function publishOwnerLayout(
  options: LiveShareOwnerLayoutOptions,
  request: LiveShareOwnerLayoutRequest,
): Promise<LiveShareOwnerLayoutResult> {
  const { projectId, entryId, layout } = request;
  const key = `${projectId}\0${entryId}`;
  const sequence = (requests += 1);
  latestRequest.set(key, sequence);
  const record = (shown: typeof layout | null): void => {
    if (latestRequest.get(key) !== sequence) return;
    options.shown.record(projectId, entryId, shown);
    if (shown === null) latestRequest.delete(key);
  };
  if (!options.flagEnabled() || !options.signedIn()) {
    record(null);
    return { ok: false, reason: 'unavailable' };
  }
  try {
    const published = await publishLiveShareLayoutInDaemon({
      projectId,
      entryId,
      layout,
    });
    record(published ? layout : null);
    return { ok: true, published };
  } catch (error) {
    record(null);
    options.log?.('Live share layout not published', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { ok: false, reason: 'failed' };
  }
}
