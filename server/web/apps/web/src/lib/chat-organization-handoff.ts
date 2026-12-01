/**
 * The `organization` query parameter on `/chat`: how a server redirect (the
 * invite accept route) hands the chat page an organization to preselect in
 * the workspace switcher.
 *
 * Browser-safe and pure, so the route that emits it and the page that
 * consumes it share one definition. The value is a handoff, never trusted
 * state: it selects an organization only when the viewer's own membership
 * list contains it, and grants nothing otherwise. The page removes it once it
 * has acted on it, leaving every other parameter in place.
 */

import { CHAT_PAGE } from '@/lib/account-api-contracts';

export const ORGANIZATION_HANDOFF_PARAM = 'organization';

/**
 * `/chat`, carrying `organizationId` as the handoff when there is one. A
 * missing or empty id yields the bare chat page.
 */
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
  /** The organization to select, or `null` when the value names none. */
  readonly organizationId: string | null;
  /**
   * The same-origin, relative address to replace the current one with: the
   * pathname, query and hash with only this parameter removed.
   */
  readonly cleanedUrl: string;
}

/**
 * Reads and removes the handoff parameter from `href`; `null` when it carries
 * none. Exactly one non-empty value selects an organization: an empty or
 * repeated value is consumed and selects nothing. The value is not format
 * checked, because the membership match on the page is the authority.
 */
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
