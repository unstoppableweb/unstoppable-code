export function oauthStateVerificationIdentifier(state: string): string {
  return `auth-state:${state}`;
}
