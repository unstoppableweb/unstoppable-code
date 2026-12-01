/**
 * Verification-row identifier Better Auth 1.7 uses for database-backed OAuth
 * state (its unexported `getAuthStateVerificationIdentifier`). The OIDC
 * integration test reads real Better Auth rows through this helper.
 */
export function oauthStateVerificationIdentifier(state: string): string {
  return `auth-state:${state}`;
}
