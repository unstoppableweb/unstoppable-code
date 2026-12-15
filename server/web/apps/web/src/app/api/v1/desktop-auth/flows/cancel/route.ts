import {
  cancelDesktopAuthFlow,
  DesktopAuthFlowError,
} from '@/lib/desktop-auth/flow-service';
import { v1Route } from '@/lib/observability/api-route';
import { noStoreJson, readJsonObject } from '../../_lib';

// The creating desktop abandons its attempt or a waiting second factor;
// proven by the PKCE verifier.
export const POST = v1Route(
  'desktop-auth/flows/cancel',
  async (request: Request): Promise<Response> => {
    const body = await readJsonObject(request);
    if (!body) return noStoreJson({ error: 'invalid_request' }, 400);
    try {
      await cancelDesktopAuthFlow(request, {
        flowId: body.flowId,
        challenge: body.challenge,
        codeVerifier: body.codeVerifier,
      });
      return noStoreJson({ result: 'ok' });
    } catch (error) {
      if (error instanceof DesktopAuthFlowError) {
        return noStoreJson({ error: error.code }, error.status);
      }
      throw error;
    }
  },
);
