import { v1Route } from '@/lib/observability/api-route';
import {
  parsePublishPublicShareBody,
  publishBotPublicShare,
} from '@/lib/bots/bot-service';
import { botApiRoute, readBotRequestBody } from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ botId: string }>;
}

/**
 * The reviewed public-link publish (CAN-9525 rule R4): `POST
 * /api/v1/bots/<botId>/public-share`, but the reviewed content hash,
 * revision and public link are required and compared under the row lock.
 * A desktop publishes only here, so a server without this route answers
 * 404 and publishes nothing.
 */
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
