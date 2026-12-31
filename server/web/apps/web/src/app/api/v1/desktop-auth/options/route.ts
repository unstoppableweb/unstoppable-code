import { resolveDesktopSignInOptions } from '@/lib/desktop-auth/sign-in-options';
import { v1Route } from '@/lib/observability/api-route';
import { noStoreJson } from '../_lib';

export const GET = v1Route(
  'desktop-auth/options',
  async (request: Request): Promise<Response> =>
    noStoreJson(await resolveDesktopSignInOptions(request)),
);
