import { v1Route } from '@/lib/observability/api-route';
import {
  parsePublishPublicShareBody,
  publishBotPublicShare,
} from '@/lib/bots/bot-service';
import { botApiRoute, readBotRequestBody } from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ botId: string }>;
}

export const POST = v1Route(
  'bots/[botId]/public-share/reviewed',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { botId } = await params;
      const expected = parsePublishPublicShareBody(
        await readBotRequestBody(request),
        'required',
      );
      return Response.json(
        await publishBotPublicShare(user, botId, 'standard', expected),
      );
    }),
);
