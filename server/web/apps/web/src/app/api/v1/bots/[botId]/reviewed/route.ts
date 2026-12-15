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

/**
 * The reviewed update (CAN-9525 rule R4): `PUT /api/v1/bots/<botId>`, but
 * the reviewed content hash, revision and public link are required and
 * compared under the row lock, except for a content-only update that is
 * already saved, which returns the stored Bot (CAN-9583). A desktop sends
 * its guarded updates only here, so a server without this route answers 404
 * and writes nothing.
 */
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
