import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { LiveShareViewerIdentity } from '@canopy/protocol/canopy-core';
import {
  onLiveShareSession,
  relayViewerStream,
  selectDaemonLiveShareHost,
} from './daemon-live-share-route';

/*
 * A live-share viewer's chats on core-daemon (CAN-10120, CAN-10172). Once the
 * agent-host rows hand chat storage to the daemon (CAN-6995), the viewer's
 * chat list, the transcript page and events run beside the live-share host that admits the viewer,
 * over the chats the daemon now owns: Electron main builds no chat state
 * under those rows, so it keeps no transcript reader of its own. Under the
 * in-process agent host, main's in-process core still serves them
 * (core-live-share-transcript-adapter.ts). No fallback: an unreachable or
 * refusing daemon ends the viewer's read typed. The daemon grants the
 * transcript transport to the launching desktop's proven peer only, on the
 * same sessions as the host's viewer reads.
 */

/** Whether core-daemon serves a viewer's chat list, page and events here. */
export function selectDaemonLiveShareTranscript(): boolean {
  return selectDaemonLiveShareHost() && selectAgentHostRoute() === 'daemon';
}

/**
 * The chats the share shows this viewer, under the relay's attestation only
 * (CAN-9907): the viewer's chat list and the check behind a viewer's
 * messages, presence and layout. The daemon admits the viewer again on every
 * call; a refused or unknown viewer gets no list.
 */
export function queryLiveShareViewerChatsInDaemon(
  viewer: LiveShareViewerIdentity,
): Promise<unknown> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareTranscript.chats.list', { viewer }),
  );
}

/** One page of a shared chat, under the relay's attestation only. */
export function queryLiveShareViewerTranscriptPageInDaemon(
  viewer: LiveShareViewerIdentity,
  request: { chatId: string; before?: number },
): Promise<unknown> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareTranscript.page', {
      viewer,
      chatId: request.chatId,
      ...(request.before !== undefined && { before: request.before }),
    }),
  );
}

/** The shared chats' changes; returns the close function. */
export function openLiveShareViewerTranscriptEventsInDaemon(params: {
  viewer: LiveShareViewerIdentity;
  onItem: (item: unknown) => void;
  /** The stream ended; `code` is the daemon's failure code, if any. */
  onEnd: (failure: { code?: string } | null) => void;
}): Promise<() => void> {
  return onLiveShareSession(
    async (s) => {
      const handle = await s.openStream('core.liveShareTranscript.events', {
        viewer: params.viewer,
        cursor: null,
      });
      return relayViewerStream(s, handle, params);
    },
    // The viewer streams' session, as the file and layout watches use.
    'electron-main:live-share-watch',
  );
}
