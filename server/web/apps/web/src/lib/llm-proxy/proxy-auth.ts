import type { User, UserApiKey } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

type ProxyAuthKey = Pick<
  UserApiKey,
  | 'id'
  | 'source'
  | 'tokenHash'
  | 'scope'
  | 'expiresAt'
  | 'lastUsedAt'
  | 'coreSessionId'
  | 'sessionSpentCredits'
  | 'sessionCeilingCredits'
> & {
  user: Pick<
    User,
    | 'id'
    | 'externalId'
    | 'name'
    | 'email'
    | 'image'
    | 'role'
    | 'status'
    | 'isAnonymous'
    | 'isServiceAccount'
  > & {
    organizationUsers: {
      organizationId: number;
      organization: { externalId: string; personalOwnerUserId?: number | null };
    }[];
    organizationTeamUsers: {
      organizationTeamId: number;
      organizationTeam: {
        id: number;
        organizationId: number;
        externalId: string;
      };
    }[];
  };
};

export async function loadProxyAuthKey(
  tokenHash: string,
): Promise<ProxyAuthKey | null> {
  const rows = await prisma.$queryRaw<ProxyAuthKey[]>`
    SELECT k.id, k.source, k.token_hash AS "tokenHash", k.scope,
      k.expires_at AS "expiresAt", k.last_used_at AS "lastUsedAt",
      k.core_session_id AS "coreSessionId",
      k.session_spent_credits AS "sessionSpentCredits",
      k.session_ceiling_credits AS "sessionCeilingCredits",
      jsonb_build_object(
        'id', u.id, 'externalId', u.external_id, 'name', u.name,
        'email', u.email, 'image', u.image, 'role', u.role, 'status', u.status,
        'isAnonymous', u.is_anonymous, 'isServiceAccount', u.is_service_account,
        'organizationUsers', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'organizationId', m.organization_id,
            'organization', jsonb_build_object('externalId', o.external_id, 'personalOwnerUserId', o.personal_owner_user_id)
          ) ORDER BY m.organization_id)
          FROM organization_users m JOIN organizations o ON o.id = m.organization_id
          WHERE m.user_id = u.id AND o.deleted_at IS NULL
        ), '[]'::jsonb),
        'organizationTeamUsers', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'organizationTeamId', m.organization_team_id,
            'organizationTeam', jsonb_build_object(
              'id', t.id, 'organizationId', t.organization_id, 'externalId', t.external_id
            )
          ))
          FROM organization_team_users m JOIN organization_teams t ON t.id = m.organization_team_id
          WHERE m.user_id = u.id
        ), '[]'::jsonb)
      ) AS "user"
    FROM user_api_keys k JOIN users u ON u.id = k.user_id
    WHERE k.token_hash = ${tokenHash}
  `;
  return rows[0] ?? null;
}
