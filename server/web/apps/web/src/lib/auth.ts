import { deferCredentialSignup } from './auth/signup-completion';
import { hashPasswordWithPolicy } from './auth/password-policy';
import { credentialTwoFactorPlugin } from './auth/two-factor-plugin';
import {
  betterAuth,
  type BetterAuthOptions,
  type BetterAuthPlugin,
} from 'better-auth';
import { queueAfterTransactionHook } from '@better-auth/core/context';
import { createAuthMiddleware, getOAuthState } from 'better-auth/api';
import { logAuthApiError, recordAuthEndpointPath } from './auth/api-error-log';
import { signupAttributionPlugin } from './auth/signup-attribution-plugin';
import { desktopSignInCallbackBindingPlugin } from './desktop-auth/callback-binding-plugin';
import {
  guardedAuthAdapter,
  validatePendingCredentialOAuthLink,
} from './auth-account-link-guard';
import {
  emailAuthOtpPlugin,
  emailAuthPolicyPlugin,
  emailVerificationCookieGuardPlugin,
} from './auth/email-auth-policy-plugin';
import { notifyExistingAccount } from './auth/email-otp-delivery';
import { resolveOAuthLinkEmail } from './auth/email-identity';
import { anonymous, bearer } from 'better-auth/plugins';
import { mapAppleProfileToUser } from './apple-email-verification-guard';
import { authBaseURLConfig, authTrustedOrigins } from './auth-origins';
import { CLIENT_IP_HEADER } from './client-ip';
import {
  BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS,
  betterAuthUsesSecureCookies,
} from './better-auth-cookie-names';
import {
  backendApiAuthBasePath,
  backendApiAuthBaseUrl,
  backendApiGatewayHosts,
  configuredBackendApiAuth,
  isBackendApiGatewayIngress,
} from './backend-api/config';
import { brandSessionScopeMirrorPlugin } from './backend-api/brand-session-scope-mirror';
import { signOutCookieScopesPlugin } from './backend-api/sign-out-cookie-scopes';
import {
  rejectServiceAccountAccountLink,
  rejectServiceAccountSessionCreate,
} from './auth-session-create-hook';
import { handleAnonymousAccountLink } from './auth-anonymous-link-hook';
import { applyUserCreateDefaults } from './auth-user-create-hook';
import { captureGithubVerifiedEmails } from './github-verified-email-capture';
import { GUEST_EMAIL_DOMAIN } from './guest-user-constants';
import { getOAuthTokenStorageMode } from './oauth-token-storage-mode';
import {
  plaintextOAuthTokenWrite,
  setOAuthTokenContextResolver,
  type OAuthTokenContext,
} from './oauth-token-encryption';
import { verifyPassword } from './password-hashing';
import { prisma } from './prisma';
import { handleSignupAccountCreated } from './signup-account-created-hook';
import {
  accountLinkingTrustedProviders,
  buildSocialProviders,
} from './auth/social-providers';
import { createWebSignInOAuthPlugin } from './web-signin/plugin';
import { claimPendingLiveShareInvitesBestEffort } from './live-share/live-share-service';

// `auth.$context` is typed for this exact configuration, which is not
// assignable to Better Auth's base `AuthContext` (`OAuthTokenContext`). Plugin
// `init` receives the same live context typed as the base, so it is captured
// here for the token-context resolver registered after `auth` below. Every
// instance carries this plugin, so only the one `auth` selects (identified by
// its base path) is captured.
let oauthTokenContext: OAuthTokenContext | null = null;
const oauthTokenContextCapture = {
  id: 'canopy-oauth-token-context',
  init: (context: OAuthTokenContext): void => {
    if (context.options.basePath === backendApiAuthBasePath()) {
      oauthTokenContext = context;
    }
  },
} satisfies BetterAuthPlugin;

const oauthTokenStorageMode = getOAuthTokenStorageMode();

// Options shared by every instance. Router path, base URL, trusted origins and
// cookie domain are fixed per instance at construction, so each ingress needs
// its own instance; see `createAuth`.
const sharedAuthOptions = {
  database: guardedAuthAdapter,
  // Better Auth logs recipient addresses on credential failures/duplicates.
  // Operational auth events are emitted by our redacted service loggers.
  logger: { disabled: true },
  hooks: {
    before: createAuthMiddleware(async (ctx) => recordAuthEndpointPath(ctx)),
  },
  onAPIError: { onError: logAuthApiError },
  emailVerification: {
    sendOnSignUp: true,
    sendOnSignIn: true,
    autoSignInAfterVerification: false,
  },
  // Only configured providers register (CAN-7959); the provider bodies live
  // in `auth/social-providers.ts`.
  socialProviders: buildSocialProviders(process.env, {
    resolveOAuthLinkEmail: (email) => resolveOAuthLinkEmail(prisma, email),
    mapAppleProfileToUser,
    oauthTokenStorageMode,
  }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    autoSignIn: true,
    requireEmailVerification: true,
    revokeSessionsOnPasswordReset: true,
    onExistingUserSignUp: async ({ user }): Promise<void> => {
      // A refused synchronous send flags the request; see email-otp-delivery.ts.
      await queueAfterTransactionHook(async () => {
        await notifyExistingAccount(user.email);
      });
    },
    password: {
      hash: hashPasswordWithPolicy,
      verify: verifyPassword,
    },
  },
  account: {
    // Never reinterpret existing plaintext tokens merely by deploying code.
    // Encrypted reads require the per-environment migration preflight first.
    encryptOAuthTokens: oauthTokenStorageMode !== 'legacy',
    storeStateStrategy: 'database',
    accountLinking: {
      enabled: true,
      // Implicit linking is intentionally left on: when a returning user signs
      // in with an OAuth provider (google/github) whose email is verified and
      // matches an existing user, Better Auth links that provider to the
      // existing account instead of failing with `account_not_linked`.
      // Disabling it stranded users who first signed up via a different trusted
      // provider, since there is no explicit account-linking UI to recover.
      //
      // Security notes for future auditors:
      // - Google/github always surface a verified email in their OAuth
      //   response; `credential` is listed for completeness but does not flow
      //   through this OAuth implicit-linking path, so it is not a "verified
      //   email" provider here.
      // - Implicit linking always resolves the existing user by an exact
      //   incoming-email match (`findOAuthUser`), so `allowDifferentEmails`
      //   below does NOT enable different-email implicit linking — it only
      //   relaxes the explicit, already-authenticated `account.link` API.
      //   That match runs on the mapped email: the Google, Apple, OIDC and UD
      //   mappers first resolve a `gmail.com`/`googlemail.com` dot or plus
      //   alias to an existing row's stored address (`resolveOAuthLinkEmail`);
      //   GitHub keeps the provider address.
      // - Pending local credentials may link only after validateUserInfo
      //   confirms verified same-email provider proof; other unverified
      //   local accounts remain blocked by that gate.
      // - Pending credential users lose their password, sessions, and
      //   authentication challenges in the same transaction as trusted OAuth
      //   account creation; see guardedAuthAdapter.
      // - Apple is intentionally NOT listed in `trustedProviders`. Better
      //   Auth's implicit-linking check (`handleOAuthUserInfo` in
      //   `better-auth/oauth2/link-account.ts`) rejects an incoming identity
      //   when `!isTrustedProvider && !userInfo.emailVerified`
      //   — i.e. being "trusted" and having a verified email are ORed, not
      //   ANDed, so listing a provider as trusted bypasses the per-sign-in
      //   `emailVerified` check entirely rather than requiring it. Apple can
      //   return `email_verified` as the *string* `"false"` for Work/School
      //   managed accounts, and `@better-auth/core`'s Apple provider does
      //   correctly coerce that string to boolean `false` (not a bug we need
      //   to guard against) — but adding `'apple'` here would still let such
      //   an unverified sign-in implicitly link into an existing verified
      //   (e.g. google/github) account by email match alone, since being
      //   "trusted" skips checking that per-sign-in boolean at all. That is
      //   an account-takeover-by-linking vector, so `'apple'` stays out.
      //   Note this only closes the Apple-links-INTO-existing-account
      //   direction. The complementary direction — an unverified Apple sign-in
      //   *creating* a new account that a later trusted-provider sign-in then
      //   implicitly links into — is not gated here (user creation never
      //   checks `emailVerified`); that is closed by the `mapProfileToUser`
      //   guard on the Apple provider (`auth/social-providers.ts`).
      //   Leaving it out costs nothing: a genuinely verified Apple email
      //   (`email_verified` `true`/`"true"`) already satisfies the OR by
      //   itself and links normally without needing to be in this list.
      //   Apple's private-relay addresses are a separate, self-limiting
      //   concern — a relay address only matches an existing user if that
      //   same relay address was already linked to them.
      allowDifferentEmails: true,
      requireLocalEmailVerified: false,
      trustedProviders: accountLinkingTrustedProviders(process.env),
    },
  },
  databaseHooks: {
    account: {
      create: {
        before: async (account, context) => {
          // The service-account guard runs before any token storage work.
          if ((await rejectServiceAccountAccountLink(account)) === false) {
            return false;
          }
          return plaintextOAuthTokenWrite(account, context);
        },
        after: async (account, context): Promise<void> => {
          await captureGithubVerifiedEmails(account, context);
          let signupState: unknown = null;
          try {
            signupState = (await getOAuthState()) ?? undefined;
          } catch {
            // Internal adapter writes can run without a request state. A failed
            // state read must not fail account creation or select later cookies.
          }
          const user = await prisma.user.findUnique({
            where: { id: Number(account.userId) },
            select: { emailVerified: true },
          });
          if (account.providerId === 'credential' && !user?.emailVerified) {
            await deferCredentialSignup(
              Number(account.userId),
              context?.headers,
            );
            return;
          }
          await handleSignupAccountCreated(account, signupState);
          // Live share invites to an address this account has verified.
          await claimPendingLiveShareInvitesBestEffort(account.userId);
        },
      },
      update: {
        before: async (account, context) =>
          plaintextOAuthTokenWrite(account, context),
        after: async (account, context): Promise<void> => {
          await captureGithubVerifiedEmails(account, context);
        },
      },
    },
    session: {
      create: {
        before: async (session) => rejectServiceAccountSessionCreate(session),
      },
    },
    user: {
      create: {
        before: async (user, context) => applyUserCreateDefaults(user, context),
      },
    },
  },
  user: {
    validateUserInfo: validatePendingCredentialOAuthLink,
    additionalFields: {
      role: {
        type: 'string',
        defaultValue: 'DEVELOPER',
        input: false,
      },
      status: {
        type: 'string',
        defaultValue: 'PENDING',
        input: false,
      },
      isAnonymous: {
        type: 'boolean',
        defaultValue: false,
        input: false,
      },
      isServiceAccount: {
        type: 'boolean',
        defaultValue: false,
        input: false,
      },
    },
  },
  session: {
    // Shared with the proxy's session move, which resets cookie lifetimes.
    expiresIn: BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS,
    cookieCache: {
      enabled: true,
      maxAge: 300,
    },
  },
  advanced: {
    // Pinned so both instances use identical cookie names in every NODE_ENV;
    // matches Better Auth's own default for the brand-host instance. The
    // proxy and the 2FA gate read only this family of names.
    useSecureCookies: betterAuthUsesSecureCookies(),
    database: {
      generateId: 'serial',
    },
    // Better Auth 1.6's dynamic-baseURL default: a forwarded host (still
    // restricted to `allowedHosts`) picks the auth origin behind internal-Host
    // proxies such as the local HTTPS tunnel. 1.7 turned it off by default.
    trustedProxyHeaders: true,
    // The proxy sets CLIENT_IP_HEADER to the path-aware resolved client IP
    // and discards inbound copies. If the chain is unresolvable it is absent
    // (the proxy logs a rate-limited count). Better Auth then accepts only a
    // single-value x-forwarded-for; otherwise such requests share one
    // per-path bucket rather than skipping rate limiting.
    ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER, 'x-forwarded-for'] },
  },
  plugins: [
    signupAttributionPlugin,
    desktopSignInCallbackBindingPlugin,
    emailAuthOtpPlugin(),
    credentialTwoFactorPlugin(),
    // Enables `Authorization: Bearer <token>` auth alongside cookie sessions,
    // and returns the token via a `set-auth-token` response header on sign-in.
    // Required for the Flutter mobile client (apps/mobile), which stores the
    // token in the device keychain rather than relying on httpOnly cookies.
    //
    // Design notes for auditors:
    // - A bearer (mobile) token is a full user session, honored on any
    //   authenticated route exactly like a web cookie session. There is
    //   intentionally no per-client audience/scope on sessions today: issuance
    //   is protected by PKCE + a browser nonce + a single-use exchange code
    //   (lib/mobile/oauth-service.ts), and sensitive actions stay behind the 2FA
    //   gate, which rejects session-unbound (trusted) proofs on the bearer path
    //   (lib/account/auth-gate-service.ts). Scoping mobile tokens away from
    //   surfaces such as desktop authorization is a possible future hardening.
    // - `requireSignature` is intentionally unset so the raw keychain token
    //   authenticates directly; that value only ever travels over the single-use
    //   PKCE-bound exchange response, never in a deep-link URL.
    bearer(),
    // Browser and mobile guest sessions (REG-2784, CAN-2872). Minting is gated
    // in the catch-all route (`app/api/auth/[...all]/route.ts`) behind
    // `canopy-web-browser-guests`, and in `lib/mobile/guest-session-service.ts`
    // behind that flag plus `canopy-web-mobile-guests`, each with the shared
    // guest rate limiter, so registering the plugin here does not by itself
    // open an anonymous write path.
    anonymous({
      // Same synthetic domain the desktop `csk_` mint uses, so marketing-sync
      // and signup-feed suppression keep working for browser guests. The plugin
      // generates `temp-<id>@<domain>`.
      emailDomainName: GUEST_EMAIL_DOMAIN,
      // `mergeGuestIntoUser` is the SOLE owner of guest deletion: it claims the
      // guest ACTIVE -> INACTIVE, re-owns its rows, and then either deletes it
      // or tombstones it when financial rows / an untransferred CloudAccount
      // make deletion unsafe. The plugin's own post-link delete would race that
      // decision and destroy a guest the merge deliberately kept, so it is
      // turned off rather than merely made redundant.
      disableDeleteAnonymousUser: true,
      // Credential 2FA upgrades retain an exact-challenge pending guest merge
      // in emailAuthPolicyPlugin; OAuth continues using this normal merge hook.
      onLinkAccount: async ({ anonymousUser, newUser }) =>
        handleAnonymousAccountLink({
          anonymousUserId: anonymousUser.user.id,
          newUserId: newUser.user.id,
        }),
    }),
    // Register exactly one generic-OAuth web provider for the selected sign-in
    // mode. Incomplete legacy UD configuration stays inert; explicitly selected
    // OIDC configuration is validated and fails closed. Provider-specific
    // UserInfo resolvers supply the verified-email identity boundary.
    createWebSignInOAuthPlugin(),
    oauthTokenContextCapture,
    signOutCookieScopesPlugin(),
    emailAuthPolicyPlugin(),
    brandSessionScopeMirrorPlugin(),
    // Must run after the mirror, including mirrored/chunked cache cookies.
    emailVerificationCookieGuardPlugin(),
  ],
} satisfies BetterAuthOptions;

interface AuthInstanceMode {
  baseURL: BetterAuthOptions['baseURL'];
  basePath: string;
  trustedOrigins: string[];
  cookieDomain?: string;
}

function createAuth(mode: AuthInstanceMode) {
  return betterAuth({
    ...sharedAuthOptions,
    baseURL: mode.baseURL,
    basePath: mode.basePath,
    trustedOrigins: mode.trustedOrigins,
    advanced: {
      ...sharedAuthOptions.advanced,
      ...(mode.cookieDomain
        ? {
            crossSubDomainCookies: { enabled: true, domain: mode.cookieDomain },
          }
        : {}),
    },
  });
}

// Brand-host `/api/auth` ingress: dynamic brand base URL, host-only cookies.
export const apiAuth = createAuth({
  baseURL: authBaseURLConfig(),
  basePath: '/api/auth',
  trustedOrigins: authTrustedOrigins(),
});
// API-gateway `/agent/auth` ingress: the prefix base URL and origin, with
// parent-domain cookies. Built only once gateway hosts are configured or the
// switch is on, so a configured-but-unused prefix adds no instance. Both
// instances share cookie names and the secret, so each reads the other's
// sessions.
const gateway = configuredBackendApiAuth();
export const agentAuth =
  gateway && (backendApiGatewayHosts().length > 0 || backendApiAuthBaseUrl())
    ? createAuth({
        baseURL: gateway.baseURL,
        basePath: gateway.basePath,
        trustedOrigins: authTrustedOrigins(gateway.origin),
        cookieDomain: gateway.cookieDomain,
      })
    : null;
// The env switch still selects the default instance for server-side callers.
export const auth = agentAuth && backendApiAuthBaseUrl() ? agentAuth : apiAuth;

/**
 * The instance serving this request, for server calls that set cookies
 * (`asResponse` / `returnHeaders`): gateway ingress gets parent-domain cookies
 * from `agentAuth`, everything else `auth`. URL builders that emit
 * pre-registered callbacks outside a request (mobile OAuth, MCP, GitHub
 * install) deliberately stay on the env-driven `auth`.
 *
 * Non-gateway requests get `auth`, not `apiAuth`, on purpose: the
 * `[...all]` route dispatches them to `auth`, which is `agentAuth` while the
 * env switch is on. Returning `apiAuth` here would issue cookies from a
 * different instance (host-only, other base path) than the one that signed
 * the user in, so the two would disagree about the same request.
 */
export function authForRequest(headers: Headers): typeof auth {
  return agentAuth && isBackendApiGatewayIngress(headers) ? agentAuth : auth;
}

// Token hooks use the endpoint context Better Auth passes them. Writes made
// outside an endpoint (null hook context) fall back to this instance's context.
setOAuthTokenContextResolver(async () => {
  // Awaiting initialization guarantees the capture plugin's `init` has run.
  await auth.$context;
  if (!oauthTokenContext) {
    throw new Error('OAuth token context was not captured');
  }
  return oauthTokenContext;
});
