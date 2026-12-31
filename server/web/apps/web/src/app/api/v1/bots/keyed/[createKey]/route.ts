import { v1Route } from '@/lib/observability/api-route';
import { fenceKeyedSharedBot } from '@/lib/bots/bot-service';
import { botApiRoute } from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ createKey: string }>;
}

export const DELETE = v1Route(
  'bots/keyed/[createKey]',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { createKey } = await params;
      await fenceKeyedSharedBot(user, createKey);
      return new Response(null, { status: 204 });
    }),
);
