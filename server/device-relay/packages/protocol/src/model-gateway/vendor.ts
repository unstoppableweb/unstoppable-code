export const ORG_GATEWAY_VENDOR_PREFIX = 'org-gateway:';

export function orgGatewayVendor(organizationId: string): string {
  return `${ORG_GATEWAY_VENDOR_PREFIX}${organizationId}`;
}

export function isOrgGatewayVendor(vendor: string | undefined): boolean {
  return vendor?.startsWith(ORG_GATEWAY_VENDOR_PREFIX) === true;
}
