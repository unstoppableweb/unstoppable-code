const ROLE_LABELS: Readonly<Record<string, string>> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  MEMBER: 'Member',
};

export function resolveRoleLabel(role: string | null): string | null {
  if (role === null) return null;
  return ROLE_LABELS[role.toUpperCase()] ?? null;
}
