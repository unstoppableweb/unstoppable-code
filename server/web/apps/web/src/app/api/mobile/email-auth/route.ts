import { mobileSignInOptions } from '@/lib/mobile/sign-in-options';
import { mobileRoute } from '@/lib/observability/api-route';

export const GET = mobileRoute('email-auth', async (): Promise<Response> =>
  Response.json(await mobileSignInOptions(), {
    headers: { 'Cache-Control': 'private, no-store' },
  }),
);
