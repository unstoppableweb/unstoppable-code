import { mobileSignInOptions } from '@/lib/mobile/sign-in-options';
import { mobileRoute } from '@/lib/observability/api-route';

/**
 * The mobile sign-in probe: whether email sign-in is on, the providers this
 * server offers, and whether sign-up is closed (CAN-8123). Unauthenticated;
 * it reveals nothing the web login page doesn't already show.
 */
export const GET = mobileRoute(
  'email-auth',
  async (): Promise<Response> =>
    Response.json(await mobileSignInOptions(), {
      headers: { 'Cache-Control': 'private, no-store' },
    }),
);
