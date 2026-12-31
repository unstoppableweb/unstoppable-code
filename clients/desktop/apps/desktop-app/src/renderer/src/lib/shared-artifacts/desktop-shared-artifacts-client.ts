import {
  SharedArtifactsClientError,
  type LiveArtifactRefusal,
  type LiveArtifactsClient,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import type { SharedArtifactIpcResult } from '@canopy/desktop-shared/types';
import {
  isSharedArtifactSiteRefusalReason,
  normalizeSharedArtifactSitePagePath,
} from '@canopy/protocol/shared-artifacts';

async function unwrap<T>(
  call: () => Promise<SharedArtifactIpcResult<T>>,
): Promise<T> {
  let result: SharedArtifactIpcResult<T>;
  try {
    result = await call();
  } catch {
    throw new SharedArtifactsClientError({ kind: 'unavailable' });
  }
  if (result.ok) return result.value;
  const live = liveRefusal(result.live);
  if (live !== undefined)
    throw new SharedArtifactsClientError({ kind: result.kind, live });
  if (result.code === undefined)
    throw new SharedArtifactsClientError({ kind: result.kind });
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

const LIVE_REFUSALS: Readonly<Record<LiveArtifactRefusal, true>> = {
  disabled: true,
  tooMany: true,
  notConnected: true,
  notListening: true,
  appListener: true,
  portInUse: true,
  ownershipUnavailable: true,
};

const LIVE_REFUSAL_LIST = Object.keys(LIVE_REFUSALS);

function isLiveRefusal(value: unknown): value is LiveArtifactRefusal {
  return typeof value === 'string' && LIVE_REFUSAL_LIST.includes(value);
}

function liveRefusal(value: unknown): LiveArtifactRefusal | undefined {
  return isLiveRefusal(value) ? value : undefined;
}

function createDesktopLiveArtifactsClient(
  api: Window['api']['sharedArtifacts'],
): LiveArtifactsClient {
  return {
    get: async (artifactId) =>
      (await unwrap(() => api.liveGet(artifactId))).artifact,
    list: async (params) => {
      try {
        return await unwrap(() => api.liveList(params));
      } catch (error) {
        if (
          error instanceof SharedArtifactsClientError &&
          error.kind === 'invalid_argument' &&
          error.code === undefined &&
          error.live === undefined
        ) {
          const staticParams = { ...params };
          delete staticParams.includeLive;
          return unwrap(() => api.list(staticParams));
        }
        throw error;
      }
    },
    updateAudience: (input) => unwrap(() => api.liveUpdateAudience(input)),
    setPublic: (input) => unwrap(() => api.liveSetPublic(input)),
    takedown: (input) => unwrap(() => api.liveTakedown(input)),
    share: (input) => unwrap(() => api.liveShare(input)),
    servedIn: (workspace) => unwrap(() => api.liveServed(workspace)),
  };
}

export function createDesktopSharedArtifactsClient(
  api: Window['api']['sharedArtifacts'] = window.api.sharedArtifacts,
): SharedArtifactsClient {
  return {
    get: (artifactId) => unwrap(() => api.get(artifactId)),
    list: (params) => unwrap(() => api.list(params)),
    updateAudience: (input) => unwrap(() => api.updateAudience(input)),
    setPublic: (input) => unwrap(() => api.setPublic(input)),
    rename: (input) => unwrap(() => api.rename(input)),
    unshare: (input) => unwrap(() => api.unshare(input)),
    takedown: (input) => unwrap(() => api.takedown(input)),
    create: (input) => unwrap(() => api.create(input)),
    revise: (input) => unwrap(() => api.revise(input)),
    findBySource: (source) => unwrap(() => api.findBySource(source)),
    pageTitle: (source) => unwrap(() => api.pageTitle(source)),
    findSource: (artifactId) => unwrap(() => api.findSource(artifactId)),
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
    live: createDesktopLiveArtifactsClient(api),
    people: {
      list: (artifactId) => unwrap(() => api.peopleList(artifactId)),
      add: (input) => unwrap(() => api.peopleAdd(input)),
      remove: (input) => unwrap(() => api.peopleRemove(input)),
    },
  };
}
