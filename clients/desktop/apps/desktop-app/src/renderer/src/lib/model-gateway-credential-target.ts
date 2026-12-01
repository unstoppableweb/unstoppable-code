/**
 * The `data-testid` of one AI gateway's key row on Settings, Providers, which
 * is also the `openSettings` scroll target of every "add your key" repair.
 * Each gateway has its own: the page lists your own gateway and one for each
 * organization, connected ones first, so a shared id would land on whichever
 * row comes first and a key would be pasted for the wrong gateway.
 */
export function modelGatewayCredentialTarget(organizationId: string): string {
  return `settings-model-gateway-credential-${organizationId}`;
}
