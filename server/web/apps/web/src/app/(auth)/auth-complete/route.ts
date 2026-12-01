import { redirect } from 'next/navigation';
import { resolveAuthCompleteRedirect } from '@/lib/account/auth-complete-service';
import { publicRoute } from '@/lib/observability/api-route';

export const GET = publicRoute(
  '(auth)/auth-complete',
  async (request: Request): Promise<Response> => {
    redirect(await resolveAuthCompleteRedirect(request));
  },
);
