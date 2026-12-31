import 'server-only';
import { z } from 'zod';
import { SharedArtifactListParamsSchema } from '@canopy/protocol/canopy-core';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { requirePhoneSessionUser } from '@/lib/device-relay/phone-session';
import { isMobileArtifactsEnabledFor } from '@/lib/feature-flags/mobile-artifacts';
import type { SharedArtifactViewer } from '@/lib/shared-resources/shared-artifact-auth';
import { isUuid } from '@/lib/uuid';
import { WebCoreError } from '@/lib/web-core/operations';
import { mapSharedArtifactError } from '@/lib/web-core/shared-artifacts';
import {
  listSharedArtifacts,
  readAnySharedArtifactForPage,
  resolveSharedArtifactReadViewer,
} from './reads';
import {
  handleSharedArtifactContent,
  handleSharedArtifactPoster,
} from './routes';

export const MOBILE_ARTIFACTS_UNAVAILABLE_CODE = 'mobile_artifacts_unavailable';

const NO_STORE = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const PhoneListParamsSchema = z.object({
  view: SharedArtifactListParamsSchema.shape.view.extract([
    'mine',
    'sharedWithMe',
  ]),
  cursor: SharedArtifactListParamsSchema.shape.cursor,
  limit: z
    .string()
    .regex(/^\d{1,4}$/)
    .transform(Number)
    .pipe(SharedArtifactListParamsSchema.shape.limit.unwrap())
    .optional(),
});

function answer(
  status: number,
  body: unknown,
  extra: Readonly<Record<string, string>> = {},
): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...extra } });
}

const notFound = () => answer(404, { error: 'Artifact not found.' });

function failureResponse(error: unknown): Response | null {
  const mapped = mapSharedArtifactError(error, false);
  if (!(mapped instanceof WebCoreError)) return null;
  switch (mapped.payload.kind) {
    case 'invalid_argument':
      return answer(400, { error: mapped.payload.message });
    case 'not_found':
      return notFound();
    case 'unavailable':
      return answer(
        503,
        { error: 'Artifacts are temporarily unavailable.' },
        { 'retry-after': '5' },
      );
    default:
      return null;
  }
}

async function withPhoneUser(
  request: Request,
  run: (user: CurrentAccountUser) => Promise<Response>,
): Promise<Response> {
  try {
    const user = await requirePhoneSessionUser(request);
    if (!(user instanceof Response)) return await run(user);
    user.headers.set('cache-control', 'no-store');
    return user;
  } catch (error) {
    const response = failureResponse(error);
    if (response === null) throw error;
    return response;
  }
}

function withEnabledPhoneUser(
  request: Request,
  run: (user: CurrentAccountUser) => Promise<Response>,
): Promise<Response> {
  return withPhoneUser(request, async (user) =>
    (await isMobileArtifactsEnabledFor(user))
      ? run(user)
      : answer(404, {
          error: 'Artifacts are not available in the app yet.',
          code: MOBILE_ARTIFACTS_UNAVAILABLE_CODE,
        }),
  );
}

function withPhoneViewer(
  request: Request,
  run: (viewer: SharedArtifactViewer) => Promise<Response>,
): Promise<Response> {
  return withEnabledPhoneUser(request, async (user) => {
    const viewer = await resolveSharedArtifactReadViewer(user);
    return viewer === null
      ? answer(401, { error: 'Unauthorized' })
      : run(viewer);
  });
}

export function handlePhoneArtifactsAvailability(
  request: Request,
): Promise<Response> {
  return withPhoneUser(request, async (user) =>
    answer(200, { enabled: await isMobileArtifactsEnabledFor(user) }),
  );
}

export function handlePhoneArtifactList(request: Request): Promise<Response> {
  return withPhoneViewer(request, async (viewer) => {
    const params = PhoneListParamsSchema.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!params.success)
      return answer(400, { error: 'The list request is not valid.' });
    return answer(
      200,
      await listSharedArtifacts(viewer, { ...params.data, includeLive: true }),
    );
  });
}

export function handlePhoneArtifact(
  request: Request,
  artifactId: string,
): Promise<Response> {
  return withPhoneViewer(request, async (viewer) => {
    if (!isUuid(artifactId)) return notFound();
    const artifact = await readAnySharedArtifactForPage(
      viewer,
      artifactId.toLowerCase(),
    );
    return artifact === null ? notFound() : answer(200, artifact);
  });
}

export function handlePhoneArtifactContent(
  request: Request,
  artifactId: string,
): Promise<Response> {
  return withEnabledPhoneUser(request, (user) =>
    handleSharedArtifactContent(request, artifactId, async () => user),
  );
}

export function handlePhoneArtifactPoster(
  request: Request,
  artifactId: string,
): Promise<Response> {
  return withEnabledPhoneUser(request, (user) =>
    handleSharedArtifactPoster(request, artifactId, async () => user),
  );
}
