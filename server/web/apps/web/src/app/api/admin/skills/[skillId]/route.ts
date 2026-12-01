import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';
import {
  deleteSharedSkill,
  getSharedSkill,
  serializeSkillError,
  updateSharedSkill,
} from '@/lib/skills/skill-service';

interface RouteContext {
  params: Promise<{ skillId: string }>;
}

export const GET = adminRoute(
  'skills/[skillId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { skillId } = await context.params;

    try {
      return Response.json(await getSharedSkill(user, skillId, 'admin'));
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PUT = adminRoute(
  'skills/[skillId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { skillId } = await context.params;

    try {
      return Response.json(
        await updateSharedSkill(user, skillId, await request.text(), 'admin'),
      );
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const DELETE = adminRoute(
  'skills/[skillId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { skillId } = await context.params;

    try {
      await deleteSharedSkill(user, skillId, 'admin');
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) return response;
      throw error;
    }
  },
);
