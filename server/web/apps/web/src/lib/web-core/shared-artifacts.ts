import 'server-only';
import { after } from 'next/server';
import { z } from 'zod';
import {
  CORE_LIVE_ARTIFACT_INSTRUCTIONS as L,
  CORE_SHARED_ARTIFACT_INSTRUCTIONS as I,
  CORE_SHARED_ARTIFACT_QUERIES as Q,
  LIVE_ARTIFACT_ERROR_CODE_KINDS,
  LIVE_ARTIFACT_ERROR_CODES,
  SHARED_ARTIFACT_ERROR_CODE_KINDS,
  SHARED_ARTIFACT_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import {
  loadSharedArtifactViewer,
  type SharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';
import {
  liveArtifactViewerCodeArtifactLimiter,
  liveArtifactViewerCodeUserLimiter,
  sharedArtifactReportUserLimiter,
} from '@/lib/shared-artifacts/rate-limit';
import {
  isLiveArtifactsEnabledFor,
  isLiveArtifactsEnabledForUserId,
} from '@/lib/feature-flags/live-artifacts';
import { isSharedArtifactRenameEnabledFor } from '@/lib/feature-flags/shared-artifact-rename';
import {
  authorizeLiveArtifactViewerCode,
  countLiveArtifactView,
  createLiveArtifact,
  issueLiveArtifactConnectorToken,
  mintLiveArtifactViewerCode,
  repointLiveArtifact,
} from '@/lib/shared-artifacts/live';
import {
  liveArtifactServingConfig,
  type LiveArtifactServingConfig,
} from '@/lib/shared-artifacts/live-config';
import { revokeLiveArtifactsOnGateway } from '@/lib/shared-artifacts/live-gateway';
import {
  getSharedArtifact,
  listSharedArtifacts,
  readSharedArtifactDto,
  type SharedArtifactReadOptions,
} from '@/lib/shared-artifacts/reads';
import {
  addSharedArtifactPeople,
  listSharedArtifactPeople,
  removeSharedArtifactPerson,
} from '@/lib/shared-artifacts/people';
import {
  SharedArtifactError,
  type SharedArtifactActor,
} from '@/lib/shared-artifacts/service-core';
import {
  notifySharedArtifactShared,
  type SharedArtifactShareNotice,
} from '@/lib/shared-artifacts/share-notify-service';
import {
  commitSharedArtifact,
  createSharedArtifactGrant,
  reportSharedArtifact,
  republishSharedArtifact,
  revokeSharedArtifactGrant,
  renameSharedArtifact,
  setSharedArtifactPublic,
  stageSharedArtifact,
  stageSharedArtifactPoster,
  takedownSharedArtifact,
  unshareSharedArtifact,
  updateSharedArtifactAudience,
  type ArtifactRef,
} from '@/lib/shared-artifacts/writes';
import type { WebCoreSession } from './connections';
import { withTransactionalIdempotency } from './idempotency';
import {
  defineWebCoreOperation,
  refuse,
  WEB_CORE_KEYED_META,
  WebCoreError,
} from './operations';

const C = SHARED_ARTIFACT_ERROR_CODES;

function isAvailable(session: WebCoreSession, writer: boolean): boolean {
  const kind = session.auth.kind;
  return (
    (kind === 'desktop-key' || (!writer && kind === 'browser')) &&
    !session.user.isAnonymous &&
    session.user.status === 'ACTIVE'
  );
}

const availableReader = (session: WebCoreSession) =>
  isAvailable(session, false);
const availableWriter = (session: WebCoreSession) => isAvailable(session, true);

function unavailable(): WebCoreError {
  return refuse('capability_unavailable', 'Shared artifacts are unavailable.');
}

async function actorFor(
  session: WebCoreSession,
  writer: boolean,
): Promise<SharedArtifactActor> {
  if (!isAvailable(session, writer)) throw unavailable();
  const viewer: SharedArtifactViewer | null = await loadSharedArtifactViewer(
    session.user.id,
  );
  if (viewer === null) throw unavailable();
  return {
    viewer,
    surface: session.auth.kind === 'desktop-key' ? 'API' : 'WEB',
  };
}

function isSerializationFailure(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2034') return true;
  const meta = JSON.stringify(error.meta ?? {});
  return meta.includes('40001') || meta.includes('40P01');
}

export function mapSharedArtifactError(
  error: unknown,
  keyed: boolean,
): unknown {
  if (error instanceof WebCoreError) return error;
  const retry = keyed
    ? ({ kind: 'same_idempotency_key' } as const)
    : ({ kind: 'same_request' } as const);
  if (error instanceof SharedArtifactError) {
    const failure = error.failure;
    switch (failure.kind) {
      case 'not_found':
        return refuse('not_found', 'Artifact not found.');
      case 'invalid_argument':
        return refuse('invalid_argument', failure.message);
      case 'resource_exhausted':
        return refuse('resource_exhausted', failure.message);
      case 'conflict':
        return refuse('unavailable', 'The artifact changed; try again.', {
          code: C.storageUnavailable,
          retry,
          cause: error,
        });
      case 'unavailable':
        return refuse('unavailable', failure.message, {
          code: C.storageUnavailable,
          retry,
          cause: error,
        });
      case 'code': {
        const code = C[failure.code];
        return refuse(SHARED_ARTIFACT_ERROR_CODE_KINDS[code], error.message, {
          code,
        });
      }
      case 'live': {
        const code = LIVE_ARTIFACT_ERROR_CODES[failure.code];
        return refuse(LIVE_ARTIFACT_ERROR_CODE_KINDS[code], error.message, {
          code,
        });
      }
    }
  }
  if (
    classifyDatabaseRequestError(error) !== undefined ||
    isSerializationFailure(error)
  ) {
    return refuse(
      'unavailable',
      'Shared artifacts are temporarily unavailable.',
      {
        code: C.storageUnavailable,
        retry,
        cause: error,
      },
    );
  }
  return error;
}

async function guarded<T>(keyed: boolean, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapSharedArtifactError(error, keyed);
  }
}

const ARTIFACT_REF = z.strictObject({ artifactId: z.uuid() });

function readOptions(
  session: WebCoreSession,
  includeLive: boolean | undefined,
) {
  return {
    includeLive: includeLive === true,
    desktop: session.auth.kind === 'desktop-key',
  };
}

async function answerArtifact(
  session: WebCoreSession,
  actor: SharedArtifactActor,
  ref: ArtifactRef,
  includeLive?: boolean,
  options: Pick<SharedArtifactReadOptions, 'keepInvitePending'> = {},
): Promise<{ artifact: Awaited<ReturnType<typeof readSharedArtifactDto>> }> {
  return {
    artifact: await guarded(true, () =>
      readSharedArtifactDto(actor.viewer, ref.artifactId, {
        ...readOptions(session, includeLive),
        ...options,
      }),
    ),
  };
}

async function answerStaticArtifact(
  session: WebCoreSession,
  actor: SharedArtifactActor,
  ref: ArtifactRef,
) {
  const { artifact } = await answerArtifact(session, actor, ref);
  if (artifact.kind === 'live') throw unavailable();
  return { artifact };
}

async function liveServingFor(
  session: WebCoreSession,
): Promise<LiveArtifactServingConfig> {
  const config = liveArtifactServingConfig();
  if (config === null || !(await isLiveArtifactsEnabledFor(session.user)))
    throw liveDisabled();
  return config;
}

function liveDisabled(): WebCoreError {
  return refuse('failed_precondition', 'Live artifacts are unavailable.', {
    code: LIVE_ARTIFACT_ERROR_CODES.disabled,
  });
}

function revokeAfterCommit(
  revoked: { artifactId: string | null },
  reason: 'unshared' | 'takenDown',
): void {
  const artifactId = revoked.artifactId;
  if (artifactId === null) return;
  const revokedAt = new Date();
  const task = () =>
    revokeLiveArtifactsOnGateway([artifactId], reason, revokedAt);
  try {
    after(task);
  } catch {
    void task();
  }
}

type Keyed = { readonly _meta: { readonly idempotencyKey: string } };

function keyed<Params extends Keyed, Result>(
  session: WebCoreSession,
  name: string,
  result: z.ZodType<Result>,
  params: Params,
  run: (tx: Prisma.TransactionClient) => Promise<Result>,
): Promise<Result> {
  return guarded(true, () =>
    withTransactionalIdempotency(
      session,
      { name, result },
      params._meta.idempotencyKey,
      params,
      run,
    ),
  );
}

const GET = Q['core.sharedArtifact.get'];
const LIST = Q['core.sharedArtifact.list'];
const STAGE = I['core.sharedArtifact.stage'];
const STAGE_POSTER = I['core.sharedArtifact.stagePoster'];
const COMMIT = I['core.sharedArtifact.commit'];
const REPUBLISH = I['core.sharedArtifact.republish'];
const UPDATE_AUDIENCE = I['core.sharedArtifact.updateAudience'];
const SET_PUBLIC = I['core.sharedArtifact.setPublic'];
const RENAME = I['core.sharedArtifact.rename'];
const UNSHARE = I['core.sharedArtifact.unshare'];
const REPORT = I['core.sharedArtifact.report'];
const TAKEDOWN = I['core.sharedArtifact.takedown'];
const GRANT_CREATE = I['core.sharedArtifact.grant.create'];
const GRANT_REVOKE = I['core.sharedArtifact.grant.revoke'];
const LIVE_CREATE = L['core.sharedArtifact.live.create'];
const LIVE_REPOINT = L['core.sharedArtifact.live.repoint'];
const LIVE_CONNECTOR_TOKEN = L['core.sharedArtifact.live.connectorToken'];
const LIVE_VIEWER_CODE = L['core.sharedArtifact.live.viewerCode'];
const VIEWER_LIST = Q['core.sharedArtifact.viewer.list'];
const VIEWER_ADD = I['core.sharedArtifact.viewer.add'];
const VIEWER_REMOVE = I['core.sharedArtifact.viewer.remove'];

const LIVE_CREATE_REF = z.strictObject({
  artifactId: z.uuid(),
  created: z.boolean(),
});

const availableBrowserReader = (session: WebCoreSession) =>
  session.auth.kind === 'browser' && availableReader(session);

export const WEB_CORE_SHARED_ARTIFACT_OPERATIONS = {
  'core.sharedArtifact.get': defineWebCoreOperation(
    'core.sharedArtifact.get',
    GET,
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return guarded(false, () =>
        getSharedArtifact(
          actor.viewer,
          params.artifactId,
          readOptions(session, params.includeLive),
        ),
      );
    },
    availableReader,
  ),
  'core.sharedArtifact.list': defineWebCoreOperation(
    'core.sharedArtifact.list',
    LIST,
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return guarded(false, () =>
        listSharedArtifacts(actor.viewer, params, {
          desktop: session.auth.kind === 'desktop-key',
        }),
      );
    },
    availableReader,
  ),
  'core.sharedArtifact.stage': defineWebCoreOperation(
    'core.sharedArtifact.stage',
    { ...STAGE, params: STAGE.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      return keyed(
        session,
        'core.sharedArtifact.stage',
        STAGE.result,
        params,
        (tx) => stageSharedArtifact(tx, actor, params),
      );
    },
    availableWriter,
  ),
  'core.sharedArtifact.stagePoster': defineWebCoreOperation(
    'core.sharedArtifact.stagePoster',
    {
      ...STAGE_POSTER,
      params: STAGE_POSTER.params.extend(WEB_CORE_KEYED_META),
    },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      return keyed(
        session,
        'core.sharedArtifact.stagePoster',
        STAGE_POSTER.result,
        params,
        (tx) => stageSharedArtifactPoster(tx, actor, params),
      );
    },
    availableWriter,
  ),
  'core.sharedArtifact.commit': defineWebCoreOperation(
    'core.sharedArtifact.commit',
    { ...COMMIT, params: COMMIT.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      const shared: { notice: SharedArtifactShareNotice | null } = {
        notice: null,
      };
      const ref = await keyed(
        session,
        'core.sharedArtifact.commit',
        ARTIFACT_REF,
        params,
        (tx) => {
          shared.notice = null;
          return commitSharedArtifact(tx, actor, params, {
            onShared: (notice) => {
              shared.notice = notice;
            },
          });
        },
      );
      if (shared.notice !== null) notifySharedArtifactShared(shared.notice);
      return answerStaticArtifact(session, actor, ref);
    },
    availableWriter,
  ),
  'core.sharedArtifact.republish': defineWebCoreOperation(
    'core.sharedArtifact.republish',
    { ...REPUBLISH, params: REPUBLISH.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      const ref = await keyed(
        session,
        'core.sharedArtifact.republish',
        ARTIFACT_REF,
        params,
        (tx) => republishSharedArtifact(tx, actor, params),
      );
      return answerStaticArtifact(session, actor, ref);
    },
    availableWriter,
  ),
  'core.sharedArtifact.updateAudience': defineWebCoreOperation(
    'core.sharedArtifact.updateAudience',
    {
      ...UPDATE_AUDIENCE,
      params: UPDATE_AUDIENCE.params.extend(WEB_CORE_KEYED_META),
    },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      const shared: { notice: SharedArtifactShareNotice | null } = {
        notice: null,
      };
      const ref = await keyed(
        session,
        'core.sharedArtifact.updateAudience',
        ARTIFACT_REF,
        params,
        (tx) => {
          shared.notice = null;
          return updateSharedArtifactAudience(tx, actor, params, {
            onShared: (notice) => {
              shared.notice = notice;
            },
          });
        },
      );
      if (shared.notice !== null) notifySharedArtifactShared(shared.notice);
      return answerArtifact(session, actor, ref, params.includeLive);
    },
    availableReader,
  ),
  'core.sharedArtifact.setPublic': defineWebCoreOperation(
    'core.sharedArtifact.setPublic',
    { ...SET_PUBLIC, params: SET_PUBLIC.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      const ref = await keyed(
        session,
        'core.sharedArtifact.setPublic',
        ARTIFACT_REF,
        params,
        (tx) => setSharedArtifactPublic(tx, actor, params),
      );
      return answerArtifact(session, actor, ref, params.includeLive);
    },
    availableReader,
  ),
  'core.sharedArtifact.rename': defineWebCoreOperation(
    'core.sharedArtifact.rename',
    { ...RENAME, params: RENAME.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      if (!(await isSharedArtifactRenameEnabledFor(session.user)))
        throw refuse(
          'capability_unavailable',
          'Renaming artifacts is unavailable.',
        );
      const ref = await keyed(
        session,
        'core.sharedArtifact.rename',
        ARTIFACT_REF,
        params,
        (tx) => renameSharedArtifact(tx, actor, params),
      );
      return answerArtifact(session, actor, ref, true, {
        keepInvitePending: true,
      });
    },
    availableReader,
  ),
  'core.sharedArtifact.unshare': defineWebCoreOperation(
    'core.sharedArtifact.unshare',
    { ...UNSHARE, params: UNSHARE.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      const revoked: { artifactId: string | null } = { artifactId: null };
      const result = await keyed(
        session,
        'core.sharedArtifact.unshare',
        UNSHARE.result,
        params,
        (tx) => {
          revoked.artifactId = null;
          return unshareSharedArtifact(tx, actor, params, {
            onLiveRevoked: (artifactId) => {
              revoked.artifactId = artifactId;
            },
          });
        },
      );
      revokeAfterCommit(revoked, 'unshared');
      return result;
    },
    availableReader,
  ),
  'core.sharedArtifact.report': defineWebCoreOperation(
    'core.sharedArtifact.report',
    { ...REPORT, params: REPORT.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return keyed(
        session,
        'core.sharedArtifact.report',
        REPORT.result,
        params,
        async (tx) => {
          if (
            !sharedArtifactReportUserLimiter.consume(
              `user:${actor.viewer.userId}`,
            ).ok
          )
            throw refuse(
              'resource_exhausted',
              'Too many reports. Try again later.',
            );
          return {
            report: await reportSharedArtifact(tx, actor.viewer, {
              artifactId: params.artifactId,
              reason: params.reason,
              ...(params.detail === undefined ? {} : { detail: params.detail }),
            }),
          };
        },
      );
    },
    availableReader,
  ),
  'core.sharedArtifact.takedown': defineWebCoreOperation(
    'core.sharedArtifact.takedown',
    { ...TAKEDOWN, params: TAKEDOWN.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      const revoked: { artifactId: string | null } = { artifactId: null };
      const ref = await keyed(
        session,
        'core.sharedArtifact.takedown',
        ARTIFACT_REF,
        params,
        (tx) => {
          revoked.artifactId = null;
          return takedownSharedArtifact(tx, actor, params, {
            onLiveRevoked: (artifactId) => {
              revoked.artifactId = artifactId;
            },
          });
        },
      );
      revokeAfterCommit(revoked, 'takenDown');
      return answerArtifact(session, actor, ref, params.includeLive);
    },
    availableReader,
  ),
  'core.sharedArtifact.grant.create': defineWebCoreOperation(
    'core.sharedArtifact.grant.create',
    {
      ...GRANT_CREATE,
      params: GRANT_CREATE.params.extend(WEB_CORE_KEYED_META),
    },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      return keyed(
        session,
        'core.sharedArtifact.grant.create',
        GRANT_CREATE.result,
        params,
        async (tx) => ({
          grant: await createSharedArtifactGrant(tx, actor, params),
        }),
      );
    },
    availableWriter,
  ),
  'core.sharedArtifact.grant.revoke': defineWebCoreOperation(
    'core.sharedArtifact.grant.revoke',
    {
      ...GRANT_REVOKE,
      params: GRANT_REVOKE.params.extend(WEB_CORE_KEYED_META),
    },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      return keyed(
        session,
        'core.sharedArtifact.grant.revoke',
        GRANT_REVOKE.result,
        params,
        async (tx) => ({
          grant: await revokeSharedArtifactGrant(tx, actor, params),
        }),
      );
    },
    availableWriter,
  ),
  'core.sharedArtifact.live.create': defineWebCoreOperation(
    'core.sharedArtifact.live.create',
    { ...LIVE_CREATE, params: LIVE_CREATE.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      await guarded(true, () => liveServingFor(session));
      const shared: { notice: SharedArtifactShareNotice | null } = {
        notice: null,
      };
      const ref = await keyed(
        session,
        'core.sharedArtifact.live.create',
        LIVE_CREATE_REF,
        params,
        (tx) => {
          shared.notice = null;
          return createLiveArtifact(tx, actor, params, {
            onShared: (notice) => {
              shared.notice = notice;
            },
          });
        },
      );
      if (shared.notice !== null) notifySharedArtifactShared(shared.notice);
      const { artifact } = await answerArtifact(session, actor, ref, true);
      if (artifact.kind !== 'live') throw unavailable();
      return { artifact, created: ref.created };
    },
    availableWriter,
  ),
  'core.sharedArtifact.live.repoint': defineWebCoreOperation(
    'core.sharedArtifact.live.repoint',
    {
      ...LIVE_REPOINT,
      params: LIVE_REPOINT.params.extend(WEB_CORE_KEYED_META),
    },
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      await guarded(true, () => liveServingFor(session));
      const ref = await keyed(
        session,
        'core.sharedArtifact.live.repoint',
        ARTIFACT_REF,
        params,
        (tx) => repointLiveArtifact(tx, actor, params),
      );
      const { artifact } = await answerArtifact(session, actor, ref, true);
      if (artifact.kind !== 'live') throw unavailable();
      return { artifact };
    },
    availableWriter,
  ),
  'core.sharedArtifact.live.connectorToken': defineWebCoreOperation(
    'core.sharedArtifact.live.connectorToken',
    LIVE_CONNECTOR_TOKEN,
    async ({ session, params }) => {
      const actor = await actorFor(session, true);
      return guarded(false, async () => {
        const config = await liveServingFor(session);
        return {
          connector: await issueLiveArtifactConnectorToken(
            actor.viewer,
            params,
            config,
          ),
        };
      });
    },
    availableWriter,
  ),
  'core.sharedArtifact.live.viewerCode': defineWebCoreOperation(
    'core.sharedArtifact.live.viewerCode',
    LIVE_VIEWER_CODE,
    async ({ session, params }) => {
      if (!availableBrowserReader(session)) throw unavailable();
      const actor = await actorFor(session, false);
      return guarded(false, async () => {
        if (
          !liveArtifactViewerCodeUserLimiter.consume(
            `user:${actor.viewer.userId}`,
          ).ok
        )
          throw refuse(
            'resource_exhausted',
            'Too many requests. Try again later.',
          );
        const config = liveArtifactServingConfig();
        if (config === null) throw liveDisabled();
        const grant = await authorizeLiveArtifactViewerCode(
          actor.viewer,
          params.artifactId.toLowerCase(),
        );
        if (!(await isLiveArtifactsEnabledForUserId(grant.hostUserId)))
          throw liveDisabled();
        if (
          !liveArtifactViewerCodeArtifactLimiter.consume(
            `artifact:${grant.artifactId}`,
          ).ok
        )
          throw refuse(
            'resource_exhausted',
            'Too many requests. Try again later.',
          );
        const result = await mintLiveArtifactViewerCode(
          grant,
          actor.viewer,
          config,
        );
        countLiveArtifactView(grant, actor.viewer, null);
        return result;
      });
    },
    availableBrowserReader,
  ),
  'core.sharedArtifact.viewer.list': defineWebCoreOperation(
    'core.sharedArtifact.viewer.list',
    VIEWER_LIST,
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return guarded(false, () =>
        listSharedArtifactPeople(actor.viewer, params.artifactId),
      );
    },
    availableReader,
  ),
  'core.sharedArtifact.viewer.add': defineWebCoreOperation(
    'core.sharedArtifact.viewer.add',
    VIEWER_ADD,
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return guarded(false, () => addSharedArtifactPeople(actor, params));
    },
    availableReader,
  ),
  'core.sharedArtifact.viewer.remove': defineWebCoreOperation(
    'core.sharedArtifact.viewer.remove',
    VIEWER_REMOVE,
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return guarded(false, () => removeSharedArtifactPerson(actor, params));
    },
    availableReader,
  ),
};
