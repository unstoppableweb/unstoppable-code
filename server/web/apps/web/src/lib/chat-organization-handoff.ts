import { CHAT_PAGE } from '@/lib/account-api-contracts';

export const ORGANIZATION_HANDOFF_PARAM = 'organization';

export function chatOrganizationHandoffPath(
  organizationId: string | null,
): string {
  if (organizationId === null || organizationId === '') return CHAT_PAGE;
  const params = new URLSearchParams({
    [ORGANIZATION_HANDOFF_PARAM]: organizationId,
  });
  return `${CHAT_PAGE}?${params.toString()}`;
}

export interface ConsumedOrganizationHandoffParam {
  readonly organizationId: string | null;
  readonly cleanedUrl: string;
}

export function consumeOrganizationHandoffParam(
  href: string,
): ConsumedOrganizationHandoffParam | null {
  const url = new URL(href, 'http://localhost');
  if (!url.searchParams.has(ORGANIZATION_HANDOFF_PARAM)) return null;
  const values = url.searchParams.getAll(ORGANIZATION_HANDOFF_PARAM);
  const [value] = values;
  const organizationId =
    values.length === 1 && value !== undefined && value !== '' ? value : null;
  url.searchParams.delete(ORGANIZATION_HANDOFF_PARAM);
  return {
    organizationId,
    cleanedUrl: `${url.pathname}${url.search}${url.hash}`,
  };
}
