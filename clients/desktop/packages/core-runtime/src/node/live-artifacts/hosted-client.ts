import {
  AnySharedArtifactResultSchema,
  CanopyErrorPayloadSchema,
  LIVE_ARTIFACT_ERROR_CODES,
  LiveArtifactConnectorTokenParamsSchema,
  LiveArtifactConnectorTokenResultSchema,
  LiveArtifactCreateParamsSchema,
  LiveArtifactCreateResultSchema,
  LiveArtifactRepointParamsSchema,
  LiveArtifactResultSchema,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactGetParamsSchema,
  SharedArtifactRenameParamsSchema,
  SharedArtifactSetPublicParamsSchema,
  SharedArtifactUnshareParamsSchema,
  SharedArtifactUnshareResultSchema,
  SharedArtifactUpdateAudienceParamsSchema,
  type AnySharedArtifact,
  type CanopyErrorKind,
  type LiveArtifact,
  type LiveArtifactConnector,
  type LiveArtifactConnectorTokenParams,
  type LiveArtifactCreateParams,
  type LiveArtifactCreateResult,
  type LiveArtifactRepointParams,
  type SharedArtifactRenameParams,
  type SharedArtifactSetPublicParams,
  type SharedArtifactUnshareParams,
  type SharedArtifactUnshareResult,
  type SharedArtifactUpdateAudienceParams,
} from '@canopy/protocol/canopy-core';
import { isRecord } from '../type-guards';

export const LIVE_ARTIFACT_OPERATIONS_PATH =
  '/api/v1/shared-artifacts/operations';

type SharedCode =
  (typeof SHARED_ARTIFACT_ERROR_CODES)[keyof typeof SHARED_ARTIFACT_ERROR_CODES];
type LiveCode =
  (typeof LIVE_ARTIFACT_ERROR_CODES)[keyof typeof LIVE_ARTIFACT_ERROR_CODES];

const SHARED_CODES: ReadonlySet<string> = new Set(
  Object.values(SHARED_ARTIFACT_ERROR_CODES),
);
const LIVE_CODES: ReadonlySet<string> = new Set(
  Object.values(LIVE_ARTIFACT_ERROR_CODES),
);

function isSharedCode(value: unknown): value is SharedCode {
  return typeof value === 'string' && SHARED_CODES.has(value);
}

function isLiveCode(value: unknown): value is LiveCode {
  return typeof value === 'string' && LIVE_CODES.has(value);
}

export class LiveArtifactHostedError extends Error {
  public readonly kind: CanopyErrorKind;
  public readonly code: SharedCode | undefined;
  public readonly liveCode: LiveCode | undefined;

  public constructor(failure: {
    readonly kind: CanopyErrorKind;
    readonly code?: SharedCode;
    readonly liveCode?: LiveCode;
  }) {
    super(`Live artifact request failed (${failure.kind}).`);
    this.name = 'LiveArtifactHostedError';
    this.kind = failure.kind;
    this.code = failure.code;
    this.liveCode = failure.liveCode;
  }
}

export type LiveArtifactHostedPost = (
  body: string,
) => Promise<{ readonly status: number; readonly body: unknown }>;

export interface LiveArtifactHostedClient {
  liveCreate(
    params: LiveArtifactCreateParams,
  ): Promise<LiveArtifactCreateResult>;
  liveRepoint(params: LiveArtifactRepointParams): Promise<LiveArtifact>;
  liveConnectorToken(
    params: LiveArtifactConnectorTokenParams,
  ): Promise<LiveArtifactConnector>;
  liveGet(artifactId: string): Promise<LiveArtifact>;
  liveUpdateAudience(
    params: Omit<SharedArtifactUpdateAudienceParams, 'includeLive'>,
  ): Promise<LiveArtifact>;
  liveSetPublic(
    params: Omit<SharedArtifactSetPublicParams, 'includeLive'>,
  ): Promise<LiveArtifact>;
  rename(params: SharedArtifactRenameParams): Promise<AnySharedArtifact>;
  unshare(
    params: SharedArtifactUnshareParams,
  ): Promise<SharedArtifactUnshareResult>;
}

function failureOf(status: number, body: unknown): LiveArtifactHostedError {
  const parsed = CanopyErrorPayloadSchema.safeParse(
    isRecord(body) ? body.error : undefined,
  );
  if (parsed.success) {
    const { kind, code } = parsed.data;
    if (isLiveCode(code))
      return new LiveArtifactHostedError({ kind, liveCode: code });
    return new LiveArtifactHostedError(
      isSharedCode(code) ? { kind, code } : { kind },
    );
  }
  if (status === 401)
    return new LiveArtifactHostedError({ kind: 'unauthenticated' });
  if (status === 429)
    return new LiveArtifactHostedError({ kind: 'resource_exhausted' });
  return new LiveArtifactHostedError({ kind: 'unavailable' });
}

interface Schema<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: unknown };
}

export function createLiveArtifactHostedClient(
  post: LiveArtifactHostedPost,
): LiveArtifactHostedClient {
  async function call<P, R>(
    method: string,
    paramsSchema: Schema<P>,
    resultSchema: Schema<R>,
    params: unknown,
  ): Promise<R> {
    const valid = paramsSchema.safeParse(params);
    if (!valid.success)
      throw new LiveArtifactHostedError({ kind: 'invalid_argument' });
    let answer: Awaited<ReturnType<LiveArtifactHostedPost>>;
    try {
      answer = await post(JSON.stringify({ method, params: valid.data }));
    } catch (error) {
      throw error instanceof LiveArtifactHostedError
        ? error
        : new LiveArtifactHostedError({ kind: 'unavailable' });
    }
    if (answer.status !== 200) throw failureOf(answer.status, answer.body);
    const result = resultSchema.safeParse(
      isRecord(answer.body) ? answer.body.result : undefined,
    );
    if (!result.success)
      throw new LiveArtifactHostedError({ kind: 'unavailable' });
    return result.data;
  }

  return {
    liveCreate: (params) =>
      call(
        'core.sharedArtifact.live.create',
        LiveArtifactCreateParamsSchema,
        LiveArtifactCreateResultSchema,
        params,
      ),
    liveRepoint: async (params) =>
      (
        await call(
          'core.sharedArtifact.live.repoint',
          LiveArtifactRepointParamsSchema,
          LiveArtifactResultSchema,
          params,
        )
      ).artifact,
    liveConnectorToken: async (params) =>
      (
        await call(
          'core.sharedArtifact.live.connectorToken',
          LiveArtifactConnectorTokenParamsSchema,
          LiveArtifactConnectorTokenResultSchema,
          params,
        )
      ).connector,
    liveGet: async (artifactId) =>
      (
        await call(
          'core.sharedArtifact.get',
          SharedArtifactGetParamsSchema,
          LiveArtifactResultSchema,
          { artifactId, includeLive: true },
        )
      ).artifact,
    liveUpdateAudience: async (params) =>
      (
        await call(
          'core.sharedArtifact.updateAudience',
          SharedArtifactUpdateAudienceParamsSchema,
          LiveArtifactResultSchema,
          { ...params, includeLive: true },
        )
      ).artifact,
    liveSetPublic: async (params) =>
      (
        await call(
          'core.sharedArtifact.setPublic',
          SharedArtifactSetPublicParamsSchema,
          LiveArtifactResultSchema,
          { ...params, includeLive: true },
        )
      ).artifact,
    rename: async (params) =>
      (
        await call(
          'core.sharedArtifact.rename',
          SharedArtifactRenameParamsSchema,
          AnySharedArtifactResultSchema,
          params,
        )
      ).artifact,
    unshare: (params) =>
      call(
        'core.sharedArtifact.unshare',
        SharedArtifactUnshareParamsSchema,
        SharedArtifactUnshareResultSchema,
        params,
      ),
  };
}
