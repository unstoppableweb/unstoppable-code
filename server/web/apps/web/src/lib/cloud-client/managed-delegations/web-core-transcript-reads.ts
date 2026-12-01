// A cloud delegate's child pages over the browser's web core connection
// (CAN-6303). The reads themselves are shared with the desktop in
// `@canopy/app-state/core-cowork`; this binds them to the page's connection.

import type {
  TranscriptReadClient,
  TranscriptReadSource,
} from '@canopy/app-core';
import {
  createWebCoreTranscriptReadClient as createSharedWebCoreTranscriptReadClient,
  type WebCoreTranscriptScope,
} from '@canopy/app-state/core-cowork';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

export type { WebCoreTranscriptScope };

/**
 * The transcript reads of cloud chats. `scopeFor` maps the reader's local
 * source to the chat's web core ids; null (a chat the web core doesn't
 * serve) and a missing connection read as unavailable.
 */
export function createWebCoreTranscriptReadClient(deps: {
  readonly connection: () => WebCoreConnection | null;
  readonly scopeFor: (
    source: TranscriptReadSource,
  ) => WebCoreTranscriptScope | null;
}): TranscriptReadClient {
  return createSharedWebCoreTranscriptReadClient({
    invoker: () => deps.connection()?.invoker ?? null,
    scopeFor: deps.scopeFor,
  });
}
