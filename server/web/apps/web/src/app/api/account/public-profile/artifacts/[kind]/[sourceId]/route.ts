import { accountRoute } from '@/lib/observability/api-route';
import {
  previewProfileArtifact,
  publishProfileArtifact,
  revokeSkillArtifactShare,
  unpublishProfileArtifact,
} from '@/lib/profile/profile-artifact-service';
import { serializeProfileArtifactError } from '@/lib/profile/profile-artifact-errors';
import { getCurrentSessionUser } from '@/app/api/account/api-keys/_lib';

interface RouteContext {
  params: Promise<{ kind: string; sourceId: string }>;
}

export const GET = accountRoute(
  'public-profile/artifacts/[kind]/[sourceId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { kind, sourceId } = await context.params;
    try {
      const preview = await previewProfileArtifact(
        authResult.user.id,
        kind,
        sourceId,
      );
      return Response.json({ preview });
    } catch (error) {
      const serialized = serializeProfileArtifactError(error);
      if (serialized) {
        return serialized;
      }
      throw error;
    }
  },
);

export const POST = accountRoute(
  'public-profile/artifacts/[kind]/[sourceId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { kind, sourceId } = await context.params;
    try {
      const artifact = await publishProfileArtifact(
        authResult.user.id,
        kind,
        sourceId,
      );
      return Response.json({ artifact }, { status: 201 });
    } catch (error) {
      const serialized = serializeProfileArtifactError(error);
      if (serialized) {
        return serialized;
      }
      throw error;
    }
  },
);

export const DELETE = accountRoute(
  'public-profile/artifacts/[kind]/[sourceId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { kind, sourceId } = await context.params;
    // `?share=revoke` is the distinct destructive "kill the share link" action
    // (skills only). The default DELETE only removes the profile listing.
    const revokeShare =
      new URL(request.url).searchParams.get('share') === 'revoke';
    try {
      if (revokeShare) {
        await revokeSkillArtifactShare(authResult.user.id, sourceId);
      } else {
        await unpublishProfileArtifact(authResult.user.id, kind, sourceId);
      }
      return new Response(null, { status: 204 });
    } catch (error) {
      const serialized = serializeProfileArtifactError(error);
      if (serialized) {
        return serialized;
      }
      throw error;
    }
  },
);
