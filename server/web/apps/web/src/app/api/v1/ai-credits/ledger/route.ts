import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getUserLedgerPage } from '@/lib/billing/ledger-history-service';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'ai-credits/ledger',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const cursor =
      new URL(request.url).searchParams.get('cursor')?.trim() || undefined;

    const ledger = await getUserLedgerPage(
      { userId: authResult.user.id },
      authResult.user.email,
      { cursor },
    );
    return Response.json(ledger);
  },
);
