import {
  SharedArtifactsClientError,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import type { SharedArtifactIpcResult } from '@canopy/desktop-shared/types';
import {
  isSharedArtifactSiteRefusalReason,
  normalizeSharedArtifactSitePagePath,
} from '@canopy/protocol/shared-artifacts';

/** Rebuilds main's typed answer into the value or a client error. */
async function unwrap<T>(
  call: () => Promise<SharedArtifactIpcResult<T>>,
): Promise<T> {
  let result: SharedArtifactIpcResult<T>;
  try {
    result = await call();
  } catch {
    // The channel itself failed (no handler, a closed window): never a
    // server answer, so it reads as unavailable.
    throw new SharedArtifactsClientError({ kind: 'unavailable' });
  }
  if (result.ok) return result.value;
  if (result.code === undefined)
    throw new SharedArtifactsClientError({ kind: result.kind });
  // A site refusal's local facts (CAN-8079), checked again on receipt: an
  // unknown detail, or a page that isn't a normalized page path, is dropped.
  const detail = isSharedArtifactSiteRefusalReason(result.detail)
    ? result.detail
    : undefined;
  const page =
    detail !== undefined &&
    result.page !== undefined &&
    normalizeSharedArtifactSitePagePath(result.page) === result.page
      ? result.page
      : undefined;
  throw new SharedArtifactsClientError({
    kind: result.kind,
    code: result.code,
    ...(detail === undefined ? {} : { detail }),
    ...(page === undefined ? {} : { page }),
  });
}

/**
 * The desktop `SharedArtifactsClient` (CAN-8018) over main's shared
 * artifact channels. Main owns the hosted calls, source reads, preparation,
 * upload and the source index; this sends locators and idempotency keys.
 *
 * Desktop mounts no viewer yet (in-app viewing is deferred; opening an
 * artifact opens the web viewer), so `report` and `readContent` reject with
 * `capability_unavailable` and main has no channel for them.
 */
export function createDesktopSharedArtifactsClient(
  api: Window['api']['sharedArtifacts'] = window.api.sharedArtifacts,
): SharedArtifactsClient {
  return {
    get: (artifactId) => unwrap(() => api.get(artifactId)),
    list: (params) => unwrap(() => api.list(params)),
    updateAudience: (input) => unwrap(() => api.updateAudience(input)),
    setPublic: (input) => unwrap(() => api.setPublic(input)),
    unshare: (input) => unwrap(() => api.unshare(input)),
    takedown: (input) => unwrap(() => api.takedown(input)),
    create: (input) => unwrap(() => api.create(input)),
    revise: (input) => unwrap(() => api.revise(input)),
    findBySource: (source) => unwrap(() => api.findBySource(source)),
    pageTitle: (source) => unwrap(() => api.pageTitle(source)),
    findSource: (artifactId) => unwrap(() => api.findSource(artifactId)),
    // A tile's poster (CAN-8231). The read can't be cancelled across IPC,
    // so an abort settles this call at once and drops main's answer.
    readPoster: (artifactId, signal) =>
      new Promise((resolve, reject) => {
        const cancelled = (): void =>
          reject(new SharedArtifactsClientError({ kind: 'cancelled' }));
        if (signal.aborted) {
          cancelled();
          return;
        }
        signal.addEventListener('abort', cancelled, { once: true });
        unwrap(() => api.readPoster(artifactId))
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', cancelled));
      }),
    report: () =>
      Promise.reject(
        new SharedArtifactsClientError({ kind: 'capability_unavailable' }),
      ),
    readContent: () =>
      Promise.reject(
        new SharedArtifactsClientError({ kind: 'capability_unavailable' }),
      ),
  };
}
