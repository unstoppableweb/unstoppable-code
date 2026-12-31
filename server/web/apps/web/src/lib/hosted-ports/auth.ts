import type { GenericOAuthConfig } from 'better-auth/plugins';

export type AuthPorts = {
  legacyWebSignInProviders: () => GenericOAuthConfig[];
};
