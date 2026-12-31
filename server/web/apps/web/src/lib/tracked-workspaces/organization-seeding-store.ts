import { prisma } from '@/lib/prisma';
import type {
  Prisma,
  TrackedWorkspaceRepositoryProvider,
  TrackedWorkspaceSource,
} from '../../../generated/client';
import { TrackedWorkspaceServiceError } from './errors';
import { CANONICAL_GITHUB_REPOSITORY_ID } from './github-repository-id';

type Client = Prisma.TransactionClient;

const PROVIDER_REPO_ID_MAX_LENGTH = 64;
const DISPLAY_NAME_MAX_LENGTH = 255;

function invalid(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(400, message, 'invalid_request');
}

export function isSeededProject(project: {
  source: TrackedWorkspaceSource;
  purpose: 'PROJECT' | 'DEFAULT_CHATS';
}): boolean {
  return project.source === 'SEEDED' && project.purpose === 'PROJECT';
}

export async function getOrganizationProjectSource(
  trackedWorkspaceId: number,
  client: Client = prisma,
): Promise<TrackedWorkspaceSource | null> {
  const row = await client.trackedWorkspace.findFirst({
    where: { id: trackedWorkspaceId, ownerType: 'ORGANIZATION' },
    select: { source: true },
  });
  return row?.source ?? null;
}

export async function markOrganizationProjectSeeded(
  trackedWorkspaceId: number,
  client: Client = prisma,
): Promise<boolean> {
  const { count } = await client.trackedWorkspace.updateMany({
    where: { id: trackedWorkspaceId, ownerType: 'ORGANIZATION' },
    data: { source: 'SEEDED' },
  });
  return count > 0;
}

export interface HiddenRepositoryKey {
  organizationId: number;
  providerRepoId: string;
  provider?: TrackedWorkspaceRepositoryProvider;
}

export interface HideRepositoryInput extends HiddenRepositoryKey {
  hiddenByUserId: number | null;
  ownerLogin?: string | null;
  repoName?: string | null;
}

export interface HiddenOrganizationRepository {
  externalId: string;
  provider: TrackedWorkspaceRepositoryProvider;
  providerRepoId: string;
  ownerLogin: string | null;
  repoName: string | null;
  hiddenByUserId: number | null;
  hiddenAt: Date;
}

const HIDDEN_SELECT = {
  externalId: true,
  provider: true,
  providerRepoId: true,
  ownerLogin: true,
  repoName: true,
  hiddenByUserId: true,
  createdAt: true,
} satisfies Prisma.TrackedWorkspaceHiddenRepositorySelect;

type HiddenRow = Prisma.TrackedWorkspaceHiddenRepositoryGetPayload<{
  select: typeof HIDDEN_SELECT;
}>;

function toHiddenRepository(row: HiddenRow): HiddenOrganizationRepository {
  return {
    externalId: row.externalId,
    provider: row.provider,
    providerRepoId: row.providerRepoId,
    ownerLogin: row.ownerLogin,
    repoName: row.repoName,
    hiddenByUserId: row.hiddenByUserId,
    hiddenAt: row.createdAt,
  };
}

interface NormalizedKey {
  organizationId: number;
  provider: TrackedWorkspaceRepositoryProvider;
  providerRepoId: string;
}

function normalizeKey(key: HiddenRepositoryKey): NormalizedKey {
  const provider = key.provider ?? 'GITHUB';
  const providerRepoId = key.providerRepoId.trim();
  const valid =
    provider === 'GITHUB'
      ? CANONICAL_GITHUB_REPOSITORY_ID.test(providerRepoId)
      : providerRepoId.length > 0 &&
        providerRepoId.length <= PROVIDER_REPO_ID_MAX_LENGTH;
  if (!valid) {
    throw invalid('Repository id is not a valid provider repository id');
  }
  return { organizationId: key.organizationId, provider, providerRepoId };
}

function normalizeDisplayName(
  value: string | null | undefined,
  field: string,
): string | null {
  const trimmed = value?.trim() ?? '';
  if (trimmed.length > DISPLAY_NAME_MAX_LENGTH) {
    throw invalid(
      `${field} must be at most ${DISPLAY_NAME_MAX_LENGTH} characters`,
    );
  }
  return trimmed.length === 0 ? null : trimmed;
}

function uniqueWhere(
  key: NormalizedKey,
): Prisma.TrackedWorkspaceHiddenRepositoryWhereUniqueInput {
  return { organizationId_provider_providerRepoId: key };
}

export async function hideOrganizationRepository(
  input: HideRepositoryInput,
  client: Client = prisma,
): Promise<{ repository: HiddenOrganizationRepository; created: boolean }> {
  const key = normalizeKey(input);
  const ownerLogin = normalizeDisplayName(input.ownerLogin, 'Owner');
  const repoName = normalizeDisplayName(input.repoName, 'Repository name');
  const { count } = await client.trackedWorkspaceHiddenRepository.createMany({
    data: [
      {
        ...key,
        ownerLogin,
        repoName,
        hiddenByUserId: input.hiddenByUserId,
      },
    ],
    skipDuplicates: true,
  });
  const row = await client.trackedWorkspaceHiddenRepository.findUniqueOrThrow({
    where: uniqueWhere(key),
    select: HIDDEN_SELECT,
  });
  return { repository: toHiddenRepository(row), created: count > 0 };
}

export async function unhideOrganizationRepository(
  key: HiddenRepositoryKey,
  client: Client = prisma,
): Promise<boolean> {
  const { count } = await client.trackedWorkspaceHiddenRepository.deleteMany({
    where: normalizeKey(key),
  });
  return count > 0;
}

export async function isOrganizationRepositoryHidden(
  key: HiddenRepositoryKey,
  client: Client = prisma,
): Promise<boolean> {
  const row = await client.trackedWorkspaceHiddenRepository.findUnique({
    where: uniqueWhere(normalizeKey(key)),
    select: { id: true },
  });
  return row !== null;
}

export async function getHiddenOrganizationRepository(
  key: HiddenRepositoryKey,
  client: Client = prisma,
): Promise<HiddenOrganizationRepository | null> {
  const row = await client.trackedWorkspaceHiddenRepository.findUnique({
    where: uniqueWhere(normalizeKey(key)),
    select: HIDDEN_SELECT,
  });
  return row === null ? null : toHiddenRepository(row);
}

export async function listHiddenOrganizationRepositories(
  organizationId: number,
  client: Client = prisma,
): Promise<HiddenOrganizationRepository[]> {
  const rows = await client.trackedWorkspaceHiddenRepository.findMany({
    where: { organizationId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: HIDDEN_SELECT,
  });
  return rows.map(toHiddenRepository);
}

export async function loadHiddenRepositoryIds(
  organizationId: number,
  provider: TrackedWorkspaceRepositoryProvider = 'GITHUB',
  client: Client = prisma,
): Promise<Set<string>> {
  const rows = await client.trackedWorkspaceHiddenRepository.findMany({
    where: { organizationId, provider },
    select: { providerRepoId: true },
  });
  return new Set(rows.map((row) => row.providerRepoId));
}
