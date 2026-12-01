import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';
import {
  listSharedSkills,
  serializeSkillError,
} from '@/lib/skills/skill-service';

export const GET = adminRoute(
  'skills',
  async (request: Request): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;

    try {
      return Response.json(
        await listSharedSkills(
          user,
          new URL(request.url).searchParams,
          'admin',
        ),
      );
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) return response;
      throw error;
    }
  },
);
