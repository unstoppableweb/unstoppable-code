import { v1Route } from '@/lib/observability/api-route';
import { createKeyedSharedBot } from '@/lib/bots/bot-service';
import {
  botApiRoute,
  botReaderVersion,
  readBotRequestBody,
} from '@/lib/bots/bot-route';

/**
 * CAN-9525 rule Q: the desktop's create, idempotent on the caller and its
 * `createKey`: 201 for a new shared Bot, 200 with the Bot an earlier create
 * under the same key made.
 */
export const POST = v1Route('bots/keyed', async (request: Request) =>
  botApiRoute(request, 'write', async (user) => {
    const { bot, created } = await createKeyedSharedBot(
      user,
      await readBotRequestBody(request),
      botReaderVersion(request),
    );
    return Response.json(bot, { status: created ? 201 : 200 });
  }),
);
