import type {
  LiveShareOwnerLayoutRequest,
  LiveShareOwnerLayoutResult,
} from '@canopy/protocol/live-share';
import { publishLiveShareLayoutInDaemon } from '../canopy-runtime/daemon-live-share-route';
import type { LiveShareShownDevServers } from './dev-servers';

/*
 * The owner's window layout for a shared entry (CAN-10565), on its way to
 * core: core keeps only what live share serves and sends it to the entry's
 * viewers. Main keeps the dev-server ports it shows, the only ones the
 * tunnel dials for that entry's viewers; an entry that isn't shared, or a
 * publish core refused, shows none.
 */

export interface LiveShareOwnerLayoutOptions {
  readonly flagEnabled: () => boolean;
  readonly signedIn: () => boolean;
  readonly shown: LiveShareShownDevServers;
  readonly publish?: typeof publishLiveShareLayoutInDaemon;
  readonly log?: (message: string, details?: unknown) => void;
}

/** The newest publish started per entry; an older one records nothing. */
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
  // Only the newest publish for the entry says which dev servers it shows:
  // an older one answered late never re-allows a port the owner closed.
  const record = (shown: typeof layout | null): void => {
    if (latestRequest.get(key) !== sequence) return;
    options.shown.record(projectId, entryId, shown);
    // An entry that isn't shown any more needs no ordering.
    if (shown === null) latestRequest.delete(key);
  };
  if (!options.flagEnabled() || !options.signedIn()) {
    record(null);
    return { ok: false, reason: 'unavailable' };
  }
  try {
    const published = await (options.publish ?? publishLiveShareLayoutInDaemon)(
      { projectId, entryId, layout },
    );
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
