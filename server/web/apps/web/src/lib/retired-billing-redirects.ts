import {
  BETTER_AUTH_SECURE_SESSION_COOKIE,
  BETTER_AUTH_SESSION_COOKIE,
} from './better-auth-session-cookies';

export const RETIRED_BILLING_PATHS: readonly string[] = [
  '/pricing',
  '/subscribe',
  '/checkout',
];

export const RETIRED_BILLING_SIGNED_IN_DESTINATION = '/account/billing';

export const RETIRED_BILLING_SIGNED_OUT_DESTINATION = '/';

const SESSION_COOKIES: readonly string[] = [
  BETTER_AUTH_SESSION_COOKIE,
  BETTER_AUTH_SECURE_SESSION_COOKIE,
];

interface CookieCondition {
  type: 'cookie';
  key: string;
}

export interface RetiredBillingRedirect {
  source: string;
  destination: string;
  permanent: false;
  has?: CookieCondition[];
}

export function retiredBillingRedirects(): RetiredBillingRedirect[] {
  return RETIRED_BILLING_PATHS.flatMap((path): RetiredBillingRedirect[] => {
    const source = `${path}/:path*`;
    return [
      ...SESSION_COOKIES.map((key): RetiredBillingRedirect => ({
        source,
        has: [{ type: 'cookie', key }],
        destination: RETIRED_BILLING_SIGNED_IN_DESTINATION,
        permanent: false,
      })),
      {
        source,
        destination: RETIRED_BILLING_SIGNED_OUT_DESTINATION,
        permanent: false,
      },
    ];
  });
}
