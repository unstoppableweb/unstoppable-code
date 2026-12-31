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
