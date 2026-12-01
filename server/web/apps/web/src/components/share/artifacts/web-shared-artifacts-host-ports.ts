import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import type { SharedArtifactsClient } from '@canopy/app-core';
import {
  createWebSharedArtifactOperations,
  createWebSharedArtifactsClient,
  fetchSharedArtifactContent,
  fetchSharedArtifactPoster,
  postSignedOutSharedArtifactReport,
} from '@/lib/canopy-client/web-shared-artifacts-client';

/**
 * The web's shared artifact host ports (CAN-8017, CAN-8018), shared by the
 * share page and the organization settings host so both build links, copy
 * and open artifacts the same way.
 */

/** An absolute URL for a same-origin path. */
export function sharedArtifactAbsoluteUrl(path: string): string {
  return typeof window === 'undefined'
    ? path
    : new URL(path, window.location.origin).href;
}

export async function copySharedArtifactText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function sharedArtifactSignInHref(returnPath: string): string {
  return `/login?callbackURL=${encodeURIComponent(returnPath)}`;
}

/** Opens the web viewer for a validated id, in this tab. */
export function openSharedArtifactPage(artifactId: string): void {
  window.location.assign(sharedArtifactSharePath(artifactId));
}

/**
 * The web `SharedArtifactsClient` over the operations route. A signed-out
 * viewer's report goes to the report route instead.
 */
export function createBoundWebSharedArtifactsClient(options: {
  readonly signedIn: boolean;
}): SharedArtifactsClient {
  return createWebSharedArtifactsClient({
    ...createWebSharedArtifactOperations(),
    ...(options.signedIn
      ? {}
      : {
          reportSignedOut: (body) => postSignedOutSharedArtifactReport(body),
        }),
    fetchContent: (id, signal) => fetchSharedArtifactContent(id, signal),
    fetchPoster: (id, signal) => fetchSharedArtifactPoster(id, signal),
  });
}
