import { lockOrganizationRecommendations } from '@/lib/capability-setup/recommendation-lock';
import { requireNonPersonalOrganization } from '@/lib/teams/personal-organization';
import type { OrgProjectPurpose } from '@canopy/protocol/org-projects';
import type {
  Prisma,
  TrackedWorkspacePurpose,
  TrackedWorkspaceSource,
  TrackedWorkspaceVisibility,
} from '../../../generated/client';

type Client = Prisma.TransactionClient;

function toDatabasePurpose(
  purpose: OrgProjectPurpose,
): TrackedWorkspacePurpose {
  return purpose === 'default-chats' ? 'DEFAULT_CHATS' : 'PROJECT';
}

export async function createOrgCoworkDefinition(
  tx: Client,
  input: {
    organizationId: number;
    name: string;
    purpose: OrgProjectPurpose;
    createdByUserId: number;
    source: TrackedWorkspaceSource;
    visibility: TrackedWorkspaceVisibility;
    privateMemory?: boolean;
  },
): Promise<{ id: number; externalId: string }> {
  await requireNonPersonalOrganization(input.organizationId, tx);
  if (input.visibility === 'ORGANIZATION' && input.purpose === 'project') {
    await lockOrganizationRecommendations(tx, input.organizationId, 'shared');
  }
  return tx.trackedWorkspace.create({
    data: {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: input.organizationId,
      createdByUserId: input.createdByUserId,
      name: input.name,
      kind: 'COWORK',
      location: 'LOCAL',
      topology: 'SINGLE_REPO',
      layout: 'TREE',
      source: input.source,
      visibility: input.visibility,
      privateMemory: input.privateMemory ?? false,
      purpose: toDatabasePurpose(input.purpose),
    },
    select: { id: true, externalId: true },
  });
}

export async function createMemberCodeDefinition(
  tx: Client,
  input: {
    organizationId: number;
    name: string;
    createdByUserId: number;
    source: TrackedWorkspaceSource;
    visibility: TrackedWorkspaceVisibility;
    privateMemory?: boolean;
    repository: {
      providerRepoId: string | null;
      owner: string;
      name: string;
      defaultBranch: string | null;
      verified: boolean;
    } | null;
  },
): Promise<{ id: number; externalId: string }> {
  await requireNonPersonalOrganization(input.organizationId, tx);
  if (input.visibility === 'ORGANIZATION') {
    await lockOrganizationRecommendations(tx, input.organizationId, 'shared');
  }
  return tx.trackedWorkspace.create({
    data: {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: input.organizationId,
      createdByUserId: input.createdByUserId,
      name: input.name,
      kind: 'CODE',
      location: 'LOCAL',
      topology: 'SINGLE_REPO',
      layout: 'TREE',
      source: input.source,
      visibility: input.visibility,
      privateMemory: input.privateMemory ?? false,
      purpose: 'PROJECT',
      ...(input.repository
        ? {
            repositories: {
              create: {
                provider: 'GITHUB',
                host: 'github.com',
                ownerLogin: input.repository.owner,
                repoName: input.repository.name,
                providerRepoId: input.repository.providerRepoId,
                defaultBranch: input.repository.defaultBranch,
                ordinal: 0,
                verificationState: input.repository.verified
                  ? 'VERIFIED'
                  : 'UNVERIFIED',
                verifiedAt: input.repository.verified ? new Date() : null,
              },
            },
          }
        : {}),
    },
    select: { id: true, externalId: true },
  });
}
