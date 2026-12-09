import { v1Route } from '@/lib/observability/api-route';
import {
  parsePublishPublicShareBody,
  publishBotPublicShare,
  revokeBotPublicShare,
} from '@/lib/bots/bot-service';
import { botApiRoute, readBotRequestBody } from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ botId: string }>;
}

export const POST = v1Route(
  'bots/[botId]/public-share',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { botId } = await params;
      const expected = parsePublishPublicShareBody(
        await readBotRequestBody(request),
      );
      return Response.json(
        await publishBotPublicShare(user, botId, 'standard', expected),
      );
    }),
);

export const DELETE = v1Route(
  'bots/[botId]/public-share',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { botId } = await params;
      await revokeBotPublicShare(user, botId);
      return new Response(null, { status: 204 });
    }),
);
