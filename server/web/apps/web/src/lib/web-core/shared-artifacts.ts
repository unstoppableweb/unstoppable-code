import 'server-only';
import { z } from 'zod';
import {
  CORE_SHARED_ARTIFACT_INSTRUCTIONS as I,
  CORE_SHARED_ARTIFACT_QUERIES as Q,
  SHARED_ARTIFACT_ERROR_CODE_KINDS,
  SHARED_ARTIFACT_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import { isSharedArtifactsEnabledFor } from '@/lib/feature-flags/shared-artifacts';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import {
  loadSharedArtifactViewer,
  type SharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';
import { sharedArtifactReportUserLimiter } from '@/lib/shared-artifacts/rate-limit';
import {
  getSharedArtifact,
  listSharedArtifacts,
  readSharedArtifactDto,
} from '@/lib/shared-artifacts/reads';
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

/**
 * `core.sharedArtifact.*` (CAN-8016, docs/shared-artifacts.md), thin over
 * the shared artifact service. Browser and desktop-key sessions only, behind
 * `canopy-shared-artifacts`; `stage`, `commit`, `republish` and `grant.*`
 * need a desktop key (D4). Every call reloads the caller's memberships and
 * reauthorizes; no access is `not_found`.
 */

const C = SHARED_ARTIFACT_ERROR_CODES;

function sessionAllowed(session: WebCoreSession, writer: boolean): boolean {
  const kind = session.auth.kind;
  return (
    (kind === 'desktop-key' || (!writer && kind === 'browser')) &&
    !session.user.isAnonymous &&
    session.user.status === 'ACTIVE'
  );
}

async function isAvailable(
  session: WebCoreSession,
  writer: boolean,
): Promise<boolean> {
  if (!sessionAllowed(session, writer)) return false;
  try {
    return await isSharedArtifactsEnabledFor(session.user);
  } catch {
    return false;
  }
}

const availableReader = (session: WebCoreSession) =>
  isAvailable(session, false);
const availableWriter = (session: WebCoreSession) => isAvailable(session, true);

function unavailable(): WebCoreError {
  return refuse('capability_unavailable', 'Shared artifacts are unavailable.');
}

/** The acting caller, loaded fresh; the availability gate is rechecked here. */
async function actorFor(
  session: WebCoreSession,
  writer: boolean,
): Promise<SharedArtifactActor> {
  if (!(await isAvailable(session, writer))) throw unavailable();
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

function mapError(error: unknown, keyed: boolean): unknown {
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
      case 'code': {
        const code = C[failure.code];
        return refuse(SHARED_ARTIFACT_ERROR_CODE_KINDS[code], error.message, {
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
    throw mapError(error, keyed);
  }
}

/**
 * An artifact write stores only the artifact id as its keyed outcome and
 * rebuilds the DTO for the caller on every answer, a replay included, so a
 * caller who has since lost access gets `not_found`, not a stale DTO.
 */
const ARTIFACT_REF = z.strictObject({ artifactId: z.uuid() });

async function answerArtifact(
  actor: SharedArtifactActor,
  ref: ArtifactRef,
): Promise<{ artifact: Awaited<ReturnType<typeof readSharedArtifactDto>> }> {
  return {
    artifact: await guarded(true, () =>
      readSharedArtifactDto(actor.viewer, ref.artifactId),
    ),
  };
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
const UNSHARE = I['core.sharedArtifact.unshare'];
const REPORT = I['core.sharedArtifact.report'];
const TAKEDOWN = I['core.sharedArtifact.takedown'];
const GRANT_CREATE = I['core.sharedArtifact.grant.create'];
const GRANT_REVOKE = I['core.sharedArtifact.grant.revoke'];

export const WEB_CORE_SHARED_ARTIFACT_OPERATIONS = {
  'core.sharedArtifact.get': defineWebCoreOperation(
    'core.sharedArtifact.get',
    GET,
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return guarded(false, () =>
        getSharedArtifact(actor.viewer, params.artifactId),
      );
    },
    availableReader,
  ),
  'core.sharedArtifact.list': defineWebCoreOperation(
    'core.sharedArtifact.list',
    LIST,
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return guarded(false, () => listSharedArtifacts(actor.viewer, params));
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
      // A holder, not a `let`: the notice is set inside the callback. It is
      // reset on every run, so a retried transaction never keeps a notice
      // from a failed attempt, and a replay never runs the callback at all.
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
      // After the commit, before the DTO rebuild, so a `not_found` on the
      // answer cannot swallow the email.
      if (shared.notice !== null) notifySharedArtifactShared(shared.notice);
      return answerArtifact(actor, ref);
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
      return answerArtifact(actor, ref);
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
      // A holder, not a `let`: the notice is set inside the callback. It is
      // reset on every run, so a retried transaction never keeps a notice
      // from a failed attempt, and a replay never runs the callback at all.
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
      // After the commit, before the DTO rebuild, so a `not_found` on the
      // answer cannot swallow the email.
      if (shared.notice !== null) notifySharedArtifactShared(shared.notice);
      return answerArtifact(actor, ref);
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
      return answerArtifact(actor, ref);
    },
    availableReader,
  ),
  'core.sharedArtifact.unshare': defineWebCoreOperation(
    'core.sharedArtifact.unshare',
    { ...UNSHARE, params: UNSHARE.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      return keyed(
        session,
        'core.sharedArtifact.unshare',
        UNSHARE.result,
        params,
        (tx) => unshareSharedArtifact(tx, actor, params),
      );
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
          // Inside the keyed run, so a replay returns its stored outcome
          // without spending the limit.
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
  // The moderate grant protects nothing alone (P1): the service authorizes
  // every call against the platform role and the governing organization.
  'core.sharedArtifact.takedown': defineWebCoreOperation(
    'core.sharedArtifact.takedown',
    { ...TAKEDOWN, params: TAKEDOWN.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      const actor = await actorFor(session, false);
      const ref = await keyed(
        session,
        'core.sharedArtifact.takedown',
        ARTIFACT_REF,
        params,
        (tx) => takedownSharedArtifact(tx, actor, params),
      );
      return answerArtifact(actor, ref);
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
};
