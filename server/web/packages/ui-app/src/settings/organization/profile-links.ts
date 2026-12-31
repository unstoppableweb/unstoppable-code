export function memberProfileHref(
  orgId: string,
  userExternalId: string,
): string {
  return `/organization/${encodeURIComponent(orgId)}/members/${encodeURIComponent(
    userExternalId,
  )}`;
}
