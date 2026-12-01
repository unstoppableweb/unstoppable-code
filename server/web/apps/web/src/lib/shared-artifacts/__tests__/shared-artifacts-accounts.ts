import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { fakeStore } from './fake-store';

/** The golden's session user for a seeded account, as the session loader builds it. */
export function accountUser(id: number): CurrentAccountUser | null {
  const user = fakeStore.t.user.find((u) => u.id === id);
  if (!user) return null;
  const memberships = fakeStore.t.organizationUser.filter(
    (m) => m.userId === id,
  );
  return {
    id: user.id,
    externalId: user.externalId,
    name: user.name,
    email: user.email,
    emailVerified: true,
    image: null,
    role: user.role,
    status: user.status,
    twoFactorEnabled: false,
    isAnonymous: user.isAnonymous,
    inviteLimit: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    organizationExternalIds: memberships.map(
      (m) =>
        fakeStore.t.organization.find((o) => o.id === m.organizationId)
          ?.externalId ?? '',
    ),
    organizationTeamExternalIds: [],
  };
}
