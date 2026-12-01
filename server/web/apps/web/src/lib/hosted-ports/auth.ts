/**
 * Auth ports (CAN-7961): what `lib/web-signin/config.ts` and `lib/auth.ts`
 * take from `src/hosted/registry.auth.ts` or its public twin. Synchronous,
 * because Better Auth builds its provider and plugin lists synchronously.
 * Types only, naming no hosted type.
 */
import type { GenericOAuthConfig } from 'better-auth/plugins';

export type AuthPorts = {
  /**
   * The generic-OAuth providers of the `legacy-ud` sign-in mode; empty when
   * the legacy provider's settings are absent. May throw on a bad setting;
   * the caller fails closed.
   */
  legacyWebSignInProviders: () => GenericOAuthConfig[];
};
