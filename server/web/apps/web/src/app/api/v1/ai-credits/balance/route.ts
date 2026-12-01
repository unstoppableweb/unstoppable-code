import { v1Route } from '@/lib/observability/api-route';
import {
  getCurrentCanopyApiUser,
  organizationMemberships,
} from '@/lib/canopy-api-auth';
import { getAiCreditsBalance } from '@/lib/billing/ai-credits-balance';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol';
import { verifyWorkOwner } from '@/lib/work-owner/verified-work-owner';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'ai-credits/balance',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const owner = verifyWorkOwner(
      {
        kind: 'claim',
        header: request.headers.get(AI_CREDITS_WORK_OWNER_HEADER),
      },
      organizationMemberships(authResult.user),
    );
    const organization =
      owner.status === 'verified' && owner.owner.kind === 'organization'
        ? await (
            await import('@/lib/prisma')
          ).prisma.organization.findUnique({
            where: { id: owner.owner.id },
            select: { id: true, externalId: true, name: true },
          })
        : null;
    const balance = await getAiCreditsBalance(
      authResult.user,
      organization ?? undefined,
    );
    return Response.json(balance);
  },
);
