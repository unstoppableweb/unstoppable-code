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
import { claimPendingSharedArtifactInvitesBestEffort } from './shared-artifacts/people';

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

const sharedAuthOptions = {
  database: guardedAuthAdapter,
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
    encryptOAuthTokens: oauthTokenStorageMode !== 'legacy',
    storeStateStrategy: 'database',
    accountLinking: {
      enabled: true,
      allowDifferentEmails: true,
      requireLocalEmailVerified: false,
      trustedProviders: accountLinkingTrustedProviders(process.env),
    },
  },
  databaseHooks: {
    account: {
      create: {
        before: async (account, context) => {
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
          } catch {}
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
          await claimPendingLiveShareInvitesBestEffort(account.userId);
          await claimPendingSharedArtifactInvitesBestEffort(account.userId);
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
    expiresIn: BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS,
    cookieCache: {
      enabled: true,
      maxAge: 300,
    },
  },
  advanced: {
    useSecureCookies: betterAuthUsesSecureCookies(),
    database: {
      generateId: 'serial',
    },
    trustedProxyHeaders: true,
    ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER, 'x-forwarded-for'] },
  },
  plugins: [
    signupAttributionPlugin,
    desktopSignInCallbackBindingPlugin,
    emailAuthOtpPlugin(),
    credentialTwoFactorPlugin(),
    bearer(),
    anonymous({
      emailDomainName: GUEST_EMAIL_DOMAIN,
      disableDeleteAnonymousUser: true,
      onLinkAccount: async ({ anonymousUser, newUser }) =>
        handleAnonymousAccountLink({
          anonymousUserId: anonymousUser.user.id,
          newUserId: newUser.user.id,
        }),
    }),
    createWebSignInOAuthPlugin(),
    oauthTokenContextCapture,
    signOutCookieScopesPlugin(),
    emailAuthPolicyPlugin(),
    brandSessionScopeMirrorPlugin(),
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

export const apiAuth = createAuth({
  baseURL: authBaseURLConfig(),
  basePath: '/api/auth',
  trustedOrigins: authTrustedOrigins(),
});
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
export const auth = agentAuth && backendApiAuthBaseUrl() ? agentAuth : apiAuth;

export function authForRequest(headers: Headers): typeof auth {
  return agentAuth && isBackendApiGatewayIngress(headers) ? agentAuth : auth;
}

setOAuthTokenContextResolver(async () => {
  await auth.$context;
  if (!oauthTokenContext) {
    throw new Error('OAuth token context was not captured');
  }
  return oauthTokenContext;
});
