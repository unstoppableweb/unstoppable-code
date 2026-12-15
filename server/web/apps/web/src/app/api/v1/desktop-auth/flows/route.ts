import {
  createDesktopAuthFlow,
  DesktopAuthFlowError,
} from '@/lib/desktop-auth/flow-service';
import { v1Route } from '@/lib/observability/api-route';
import { noStoreJson, readJsonObject } from '../_lib';

// Desktop main registers an in-app provider sign-in attempt (CAN-10018).
export const POST = v1Route(
  'desktop-auth/flows',
  async (request: Request): Promise<Response> => {
    const body = await readJsonObject(request);
    if (!body) return noStoreJson({ error: 'invalid_request' }, 400);
    try {
      return noStoreJson(
        await createDesktopAuthFlow(request, {
          provider: body.provider,
          state: body.state,
          codeChallenge: body.codeChallenge,
          codeChallengeMethod: body.codeChallengeMethod,
          redirectUri: body.redirectUri,
          clientName: body.clientName,
          clientDeviceId: body.clientDeviceId,
          clientVersion: body.clientVersion,
          clientHostname: body.clientHostname,
          guestLinkTicket: body.guestLinkTicket,
        }),
      );
    } catch (error) {
      if (error instanceof DesktopAuthFlowError) {
        return noStoreJson({ error: error.code }, error.status);
      }
      throw error;
    }
  },
);
