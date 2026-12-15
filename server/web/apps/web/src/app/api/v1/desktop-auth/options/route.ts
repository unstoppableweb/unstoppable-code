import { resolveDesktopSignInOptions } from '@/lib/desktop-auth/sign-in-options';
import { v1Route } from '@/lib/observability/api-route';
import { noStoreJson } from '../_lib';

// The in-app desktop account screen's methods (CAN-10018). Its presence is the
// capability signal: desktops that get no version-1 answer keep the legacy
// browser login.
export const GET = v1Route(
  'desktop-auth/options',
  async (request: Request): Promise<Response> =>
    noStoreJson(await resolveDesktopSignInOptions(request)),
);
