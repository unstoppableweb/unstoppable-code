import 'server-only';
import {
  CORE_LIVE_SHARE_INSTRUCTIONS as I,
  CORE_LIVE_SHARE_QUERIES as Q,
  LIVE_SHARE_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { isLiveShareEnabledForOwner } from '@/lib/feature-flags/live-share';
import {
  addLiveShareViewer,
  createLiveShare,
  deleteLiveShare,
  dismissLiveShareSharedWithMe,
  listLiveSharesSharedWithMe,
  listLiveShareViewers,
  LiveShareError,
  openLiveShareSharedWithMe,
  removeLiveShareViewer,
  touchLiveShare,
} from '@/lib/live-share/live-share-service';
import { loggerFor } from '@/lib/logger';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import type { WebCoreSession } from './connections';
import { defineWebCoreOperation, refuse, WebCoreError } from './operations';

/**
 * Live share on the web core (CAN-10166, docs/live-share.md). Desktop-key
 * sessions only: v1 hosts and viewers are desktops (CAN-10118, D23), and
 * agent sessions never hold either grant. Creating a share and adding people
 * are behind `canopy-live-share`, evaluated for the caller as the owner.
 * Listing, removing and ending are not, so an owner can always see and
 * revoke who has access. The viewer's "Shared with you" list never is
 * either, so a viewer with a live grant is never blocked by their own flag
 * (D27). Every call authorizes again in the service: a share someone else
 * owns reads as not_found.
 */

const log = loggerFor('web-core-live-share');
const ownerAvailability = new WeakMap<WebCoreSession, Promise<boolean>>();

function isDesktopPerson(session: WebCoreSession): boolean {
  return session.auth.kind === 'desktop-key' && !session.user.isAnonymous;
}

function ownerAvailable(session: WebCoreSession): Promise<boolean> {
  if (!isDesktopPerson(session)) return Promise.resolve(false);
  let pending = ownerAvailability.get(session);
  if (pending === undefined) {
    // Fail closed, and don't remember a failure: the next call asks again.
    pending = isLiveShareEnabledForOwner(session.user).catch(
      (error: unknown) => {
        ownerAvailability.delete(session);
        log.warn('Live share availability check failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return false;
      },
    );
    ownerAvailability.set(session, pending);
  }
  return pending;
}

/** Desktop people only, whatever the flag says. */
function desktopAvailable(session: WebCoreSession): boolean {
  return isDesktopPerson(session);
}

function mapError(error: unknown): unknown {
  if (error instanceof WebCoreError) return error;
  if (error instanceof LiveShareError) {
    switch (error.kind) {
      case 'not_found':
        return refuse('not_found', error.message);
      case 'invalid':
        return refuse('invalid_argument', error.message);
      case 'conflict':
        return refuse('conflict', error.message);
      case 'viewer_limit':
        return refuse('failed_precondition', error.message, {
          code: LIVE_SHARE_ERROR_CODES.viewerLimit,
        });
      case 'outside_sharing_disabled':
        return refuse('failed_precondition', error.message, {
          code: LIVE_SHARE_ERROR_CODES.outsideSharingDisabled,
        });
      case 'rate_limited':
        return refuse('resource_exhausted', error.message, {
          code: LIVE_SHARE_ERROR_CODES.rateLimited,
        });
      case 'workspace_unverified':
        return refuse('failed_precondition', error.message, {
          code: LIVE_SHARE_ERROR_CODES.workspaceUnverified,
        });
      case 'organization_changed':
        return refuse('failed_precondition', error.message, {
          code: LIVE_SHARE_ERROR_CODES.organizationChanged,
        });
      case 'unavailable':
        return refuse('unavailable', error.message, {
          code: LIVE_SHARE_ERROR_CODES.storeUnavailable,
          retry: { kind: 'same_request' },
        });
    }
  }
  if (classifyDatabaseRequestError(error) !== undefined) {
    return refuse('unavailable', 'Live shares are temporarily unavailable.', {
      code: LIVE_SHARE_ERROR_CODES.storeUnavailable,
      retry: { kind: 'same_request' },
      cause: error,
    });
  }
  return error;
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapError(error);
  }
}

export const WEB_CORE_LIVE_SHARE_OPERATIONS = {
  'core.liveShare.share.create': defineWebCoreOperation(
    'core.liveShare.share.create',
    I['core.liveShare.share.create'],
    ({ session, params }) =>
      guarded(() => createLiveShare(session.user, params)),
    ownerAvailable,
  ),
  'core.liveShare.share.delete': defineWebCoreOperation(
    'core.liveShare.share.delete',
    I['core.liveShare.share.delete'],
    ({ session, params }) =>
      guarded(() => deleteLiveShare(session.user, params.shareId)),
    desktopAvailable,
  ),
  'core.liveShare.share.touch': defineWebCoreOperation(
    'core.liveShare.share.touch',
    I['core.liveShare.share.touch'],
    ({ session, params }) =>
      guarded(() => touchLiveShare(session.user, params.shareId)),
    ownerAvailable,
  ),
  'core.liveShare.viewer.add': defineWebCoreOperation(
    'core.liveShare.viewer.add',
    I['core.liveShare.viewer.add'],
    ({ session, params }) =>
      guarded(() =>
        addLiveShareViewer(session.user, params.shareId, params.email),
      ),
    ownerAvailable,
  ),
  'core.liveShare.viewer.remove': defineWebCoreOperation(
    'core.liveShare.viewer.remove',
    I['core.liveShare.viewer.remove'],
    ({ session, params }) =>
      guarded(() =>
        removeLiveShareViewer(session.user, params.shareId, params.viewerId),
      ),
    desktopAvailable,
  ),
  'core.liveShare.viewer.list': defineWebCoreOperation(
    'core.liveShare.viewer.list',
    Q['core.liveShare.viewer.list'],
    ({ session, params }) =>
      guarded(() => listLiveShareViewers(session.user, params)),
    desktopAvailable,
  ),
  'core.liveShare.sharedWithMe.open': defineWebCoreOperation(
    'core.liveShare.sharedWithMe.open',
    I['core.liveShare.sharedWithMe.open'],
    ({ session, params }) =>
      guarded(() => openLiveShareSharedWithMe(session.user, params.grantId)),
    desktopAvailable,
  ),
  'core.liveShare.sharedWithMe.dismiss': defineWebCoreOperation(
    'core.liveShare.sharedWithMe.dismiss',
    I['core.liveShare.sharedWithMe.dismiss'],
    ({ session, params }) =>
      guarded(() => dismissLiveShareSharedWithMe(session.user, params.grantId)),
    desktopAvailable,
  ),
  'core.liveShare.sharedWithMe.list': defineWebCoreOperation(
    'core.liveShare.sharedWithMe.list',
    Q['core.liveShare.sharedWithMe.list'],
    ({ session, params }) =>
      guarded(() => listLiveSharesSharedWithMe(session.user, params)),
    desktopAvailable,
  ),
};
