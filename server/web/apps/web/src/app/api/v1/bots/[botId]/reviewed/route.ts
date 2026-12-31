import { v1Route } from '@/lib/observability/api-route';
import { updateSharedBot } from '@/lib/bots/bot-service';
import {
  botApiRoute,
  botReaderVersion,
  readBotRequestBody,
} from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ botId: string }>;
}

export const PUT = v1Route(
  'bots/[botId]/reviewed',
  async (request: Request, { params }: Context) =>
    botApiRoute(request, 'write', async (user) => {
      const { botId } = await params;
      return Response.json(
        await updateSharedBot(
          user,
          botId,
          await readBotRequestBody(request),
          botReaderVersion(request),
          'standard',
          'required',
        ),
      );
    }),
);
