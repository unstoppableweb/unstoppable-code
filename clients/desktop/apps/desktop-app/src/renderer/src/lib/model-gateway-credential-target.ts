export function modelGatewayCredentialTarget(
  organizationId: string,
  gatewayId?: string,
): string {
  return `settings-model-gateway-credential-${organizationId}${gatewayId ? `-${gatewayId}` : ''}`;
}
