import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import type { SharedArtifactsClient } from '@canopy/app-core';
import {
  createWebSharedArtifactOperations,
  createWebSharedArtifactsClient,
  fetchSharedArtifactContent,
  fetchSharedArtifactPoster,
  postSignedOutLiveArtifactViewerCode,
  postSignedOutSharedArtifactReport,
} from '@/lib/canopy-client/web-shared-artifacts-client';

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

export function openSharedArtifactPage(artifactId: string): void {
  window.location.assign(sharedArtifactSharePath(artifactId));
}

export function createBoundWebSharedArtifactsClient(options: {
  readonly signedIn: boolean;
}): SharedArtifactsClient {
  return createWebSharedArtifactsClient({
    ...createWebSharedArtifactOperations(),
    ...(options.signedIn
      ? {}
      : {
          reportSignedOut: (body) => postSignedOutSharedArtifactReport(body),
          viewerCodeSignedOut: (body) =>
            postSignedOutLiveArtifactViewerCode(body),
        }),
    fetchContent: (id, signal) => fetchSharedArtifactContent(id, signal),
    fetchPoster: (id, signal) => fetchSharedArtifactPoster(id, signal),
  });
}
