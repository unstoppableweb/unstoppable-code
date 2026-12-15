import { v1Route } from '@/lib/observability/api-route';
import {
  deleteSharedBot,
  getSharedBot,
  updateSharedBot,
} from '@/lib/bots/bot-service';
import {
  botApiRoute,
  botReaderVersion,
  readBotRequestBody,
} from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ botId: string }>;
}

export const GET = v1Route(
  'bots/[botId]',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'read', async (user) => {
      const { botId } = await params;
      return Response.json(
        await getSharedBot(user, botId, botReaderVersion(request)),
      );
    }),
);

export const PUT = v1Route(
  'bots/[botId]',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { botId } = await params;
      return Response.json(
        await updateSharedBot(
          user,
          botId,
          await readBotRequestBody(request),
          botReaderVersion(request),
        ),
      );
    }),
);

export const DELETE = v1Route(
  'bots/[botId]',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { botId } = await params;
      await deleteSharedBot(user, botId);
      return new Response(null, { status: 204 });
    }),
);
