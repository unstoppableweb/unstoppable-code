import { createAuthClient } from 'better-auth/react';
import {
  anonymousClient,
  emailOTPClient,
  twoFactorClient,
} from 'better-auth/client/plugins';
import { TWO_FACTOR_PAGE } from '@/lib/account-api-contracts';
import { backendApiBase } from '@/lib/backend-api/base';
import { LOCAL_BACKEND_API_BASE } from '@/lib/backend-api/config';

/**
 * Split-deployment override for the Better Auth client's base URL.
 *
 * Verified against the installed `better-auth@1.7.15` rather than the docs,
 * because this is the one place a wrong assumption locks every user out:
 * `getClientConfig()` calls `getBaseURL(options.baseURL, options.basePath)`,
 * and `withPath()` returns `url` **unchanged whenever it already has a path**.
 * So passing `baseURL: 'https://api.<env>/agent'` plus `basePath: '/agent/auth'`
 * would silently drop the `basePath` and resolve to `/agent/sign-in/email`.
 * The only correct form is a single absolute URL that already ends in `/auth`.
 *
 * When prefixing is off we pass nothing at all, so resolution stays byte-for-
 * byte today's behavior: `window.location.origin` + the `/api/auth` default.
 * (`withPath()` would throw `BetterAuthError` on the relative `/api/auth`.)
 */
const backendBase = backendApiBase();
const authBaseURL =
  backendBase === LOCAL_BACKEND_API_BASE ? undefined : `${backendBase}/auth`;

/**
 * Browser Better Auth client (Frontend plan — Phase A).
 *
 * The `twoFactorClient` and `anonymousClient` plugins MUST be imported from
 * `better-auth/client/plugins` (the browser barrel), NOT the server
 * `better-auth/plugins` barrel: the server barrel can pull server-only modules
 * into the client bundle. Both barrels re-export these, so the wrong path still
 * type-checks — hence the explicit import path here.
 *
 * The server-side `genericOAuth` providers (Unstoppable Domains and OIDC web
 * sign-in) are Better Auth social providers since 1.7, so browsers reach them
 * through `authClient.signIn.social` / `authClient.linkSocial`.
 *
 * `anonymousClient` is the browser counterpart to the server-side `anonymous`
 * plugin; it is what makes `authClient.signIn.anonymous()` exist and what
 * refreshes the session signal after a guest mint. Minting stays gated
 * server-side behind `canopy-web-browser-guests`, so shipping the client method
 * does not enable guests on its own.
 *
 * `emailOTPClient` exposes `authClient.emailOtp.verifyEmail`,
 * `requestPasswordReset` and `resetPassword` for the `/login` email steps.
 * The server denies every other email-OTP endpoint and gates these behind
 * `canopy-web-email-password-auth`.
 *
 * `twoFactorPage` causes a full-page reload when a credential sign-in needs a
 * second factor: Better Auth navigates the browser to `/two-factor` on a
 * `twoFactorRedirect: true` response. Because component state does not survive
 * that reload, the login page stashes the post-login `callbackURL` in
 * `sessionStorage` before sign-in (see `@/lib/auth-redirect`).
 */
export const authClient = createAuthClient({
  ...(authBaseURL ? { baseURL: authBaseURL } : {}),
  plugins: [
    twoFactorClient({
      twoFactorPage: TWO_FACTOR_PAGE,
    }),
    anonymousClient(),
    emailOTPClient(),
  ],
});
