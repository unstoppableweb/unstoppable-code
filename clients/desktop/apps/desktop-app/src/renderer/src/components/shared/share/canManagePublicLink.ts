export function canManagePublicLink(
  detail: { canUpdate?: boolean; canDelete?: boolean } | null | undefined,
): boolean {
  if (!detail) return true;
  return detail.canUpdate !== false || detail.canDelete !== false;
}
