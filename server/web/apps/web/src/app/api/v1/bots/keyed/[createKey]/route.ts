import { v1Route } from '@/lib/observability/api-route';
import { fenceKeyedSharedBot } from '@/lib/bots/bot-service';
import { botApiRoute } from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ createKey: string }>;
}

/**
 * CAN-9525 rule Q′: Stop sharing for a keyed create whose outcome the
 * desktop doesn't know. Claims the key as stopped when it is unclaimed and
 * deletes the shared Bot it made, if any; a keyed create with this key
 * after it never creates a share. Idempotent: 204 each time.
 */
export const DELETE = v1Route(
  'bots/keyed/[createKey]',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { createKey } = await params;
      await fenceKeyedSharedBot(user, createKey);
      return new Response(null, { status: 204 });
    }),
);
