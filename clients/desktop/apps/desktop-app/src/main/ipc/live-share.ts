import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  LiveShareOwnerCommentRequestSchema,
  LiveShareOwnerLayoutRequestSchema,
  LiveShareOwnerLayoutWantedRequestSchema,
  LiveShareOwnerRequestSchema,
  LiveShareOwnerTitlesRequestSchema,
  LiveShareViewerRequestSchema,
  type LiveShareOwnerCommentResult,
  type LiveShareOwnerLayoutResult,
  type LiveShareOwnerLayoutWantedResult,
  type LiveShareOwnerResult,
  type LiveShareOwnerTitlesResult,
  type LiveShareViewerResult,
} from '@canopy/protocol/live-share';
import type {
  RendererRelayEvent,
  RendererRelaySurfaceResolution,
} from '../canopy-runtime/renderer-relay/relay';
import { getLiveShare, liveShareOwnerLayoutOptions } from '../live-share';
import { publishOwnerLayout } from '../live-share/owner-layout';
import { handleOwnerCommentRequest } from '../live-share/owner-comments';
import { registerIpcHandler } from './register';

/**
 * Live share over IPC (CAN-10120, docs/live-share.md): the owner's Share
 * dialog and the viewer's list and view. This computer's main window only;
 * never tunneled for Remote Control. Main validates every request; the
 * owner's flag is checked in the owner service, and viewer requests need
 * only a live grant (D27).
 */
export function registerLiveShareHandlers(
  resolveSurface: (event: RendererRelayEvent) => RendererRelaySurfaceResolution,
): void {
  const mainWindowOnly = (event: RendererRelayEvent): boolean => {
    try {
      return resolveSurface(event).surface === 'main';
    } catch {
      return false;
    }
  };

  registerIpcHandler<
    [unknown],
    | LiveShareOwnerResult
    | LiveShareOwnerCommentResult
    | LiveShareOwnerTitlesResult
    | LiveShareOwnerLayoutResult
    | LiveShareOwnerLayoutWantedResult
  >(IPC_CHANNELS.liveShareOwner, async (event, input) => {
    const liveShare = getLiveShare();
    if (LiveShareOwnerLayoutWantedRequestSchema.safeParse(input).success)
      return mainWindowOnly(event) && liveShare
        ? { ok: true, entries: liveShare.hosting.layoutWanted() }
        : { ok: false, reason: 'unavailable' };
    // The owner's layout for a shared entry, to follow (CAN-10565).
    const layout = LiveShareOwnerLayoutRequestSchema.safeParse(input);
    if (layout.success)
      return mainWindowOnly(event) && liveShare
        ? publishOwnerLayout(
            liveShareOwnerLayoutOptions(liveShare),
            layout.data,
          )
        : { ok: false, reason: 'unavailable' };
    // The owner's current row titles, kept on shared entries (CAN-10561).
    const titles = LiveShareOwnerTitlesRequestSchema.safeParse(input);
    if (titles.success)
      return mainWindowOnly(event) && liveShare
        ? liveShare.owner.titles(titles.data.entries)
        : { ok: false, reason: 'unavailable' };
    // Viewers' messages in the owner's own chats (CAN-10119).
    const comments = LiveShareOwnerCommentRequestSchema.safeParse(input);
    if (comments.success)
      return mainWindowOnly(event) && liveShare
        ? handleOwnerCommentRequest(comments.data)
        : { ok: false, reason: 'unavailable' };
    const request = LiveShareOwnerRequestSchema.safeParse(input);
    if (!mainWindowOnly(event) || !liveShare || !request.success)
      return { ok: false, reason: 'unavailable' };
    switch (request.data.type) {
      case 'state':
        return liveShare.owner.state(request.data.entry);
      case 'viewing':
        return liveShare.owner.viewing(request.data.entry);
      case 'add':
        return liveShare.owner.add(request.data.entry, request.data.emails);
      case 'remove':
        return liveShare.owner.remove(
          request.data.entry,
          request.data.viewerId,
        );
    }
  });

  registerIpcHandler<[unknown], LiveShareViewerResult>(
    IPC_CHANNELS.liveShareViewer,
    async (event, input) => {
      const liveShare = getLiveShare();
      const request = LiveShareViewerRequestSchema.safeParse(input);
      if (!mainWindowOnly(event) || !liveShare || !request.success)
        return {
          ok: false,
          reason: 'unavailable',
          message: 'Live share is not available.',
        };
      return liveShare.viewer.handle(request.data);
    },
  );
}
