import { v1Route } from '@/lib/observability/api-route';
import { createSharedBot, listSharedBots } from '@/lib/bots/bot-service';
import {
  botApiRoute,
  botReaderVersion,
  readBotRequestBody,
} from '@/lib/bots/bot-route';

export const GET = v1Route('bots', async (request: Request) =>
  botApiRoute(request, 'read', async (user) =>
    Response.json(
      await listSharedBots(user, new URL(request.url).searchParams),
    ),
  ),
);

export const POST = v1Route('bots', async (request: Request) =>
  botApiRoute(request, 'write', async (user) =>
    Response.json(
      await createSharedBot(
        user,
        await readBotRequestBody(request),
        botReaderVersion(request),
      ),
      { status: 201 },
    ),
  ),
);
