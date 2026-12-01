import { signInMobileEmail } from '@/lib/mobile/email-sign-in-service';
import { mobileRoute } from '@/lib/observability/api-route';

export const POST = mobileRoute(
  'email-auth/sign-in',
  async (request: Request): Promise<Response> => signInMobileEmail(request),
);
