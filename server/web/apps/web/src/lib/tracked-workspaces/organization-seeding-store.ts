import { prisma } from '@/lib/prisma';
import type {
  Prisma,
  TrackedWorkspaceRepositoryProvider,
  TrackedWorkspaceSource,
} from '../../../generated/client';
import { TrackedWorkspaceServiceError } from './errors';
import { CANONICAL_GITHUB_REPOSITORY_ID } from './github-repository-id';

/**
 * Storage for GitHub App seeding of organization projects (CAN-3410, slice of
 * CAN-3387): the seeded marker on a definition and the organization's list of
 * repositories an administrator hid from seeding.
 *
 * These are storage primitives. They take the internal organization and
 * definition ids and perform no membership or role checks: callers (the
 * seeding job, the admin hide/unhide routes) authorize first. Every function
 * accepts an optional transaction client so a caller can compose it into its
 * own SERIALIZABLE write.
 */

type Client = Prisma.TransactionClient;

const PROVIDER_REPO_ID_MAX_LENGTH = 64;
const DISPLAY_NAME_MAX_LENGTH = 255;

function invalid(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(400, message, 'invalid_request');
}

// ---------------------------------------------------------------------------
// Seeded marker
// ---------------------------------------------------------------------------

/** True for a definition created automatically from the GitHub App. */
export function isSeededProject(project: {
  source: TrackedWorkspaceSource;
  purpose: 'PROJECT' | 'DEFAULT_CHATS';
}): boolean {
  return project.source === 'SEEDED' && project.purpose === 'PROJECT';
}

/**
 * The source of an organization project, or null when the id names no
 * organization-owned definition (a Personal definition is never seeded).
 */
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

/**
 * Mark an organization project as seeded. The marker is metadata, so neither
 * `revision` nor `authorizationVersion` changes. Returns false when the id
 * names no organization-owned definition. A seeder may instead set
 * `source: 'SEEDED'` directly in the create data.
 */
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

// ---------------------------------------------------------------------------
// Admin-hidden repositories
// ---------------------------------------------------------------------------

export interface HiddenRepositoryKey {
  organizationId: number;
  /** The provider's immutable id, as `TrackedWorkspaceRepository.providerRepoId` stores it. */
  providerRepoId: string;
  /** Defaults to GITHUB, the only provider seeding reads. */
  provider?: TrackedWorkspaceRepositoryProvider;
}

export interface HideRepositoryInput extends HiddenRepositoryKey {
  /** The administrator who hid it; null for a system action. */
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
  /** Null for a system action or once the hiding administrator's account is deleted. */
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

/**
 * Hide a repository from seeding for one organization. Idempotent: hiding an
 * already hidden repository keeps the first record (its actor, time, and
 * display names) and reports `created: false`, so a refresh never rewrites it.
 */
export async function hideOrganizationRepository(
  input: HideRepositoryInput,
  client: Client = prisma,
): Promise<{ repository: HiddenOrganizationRepository; created: boolean }> {
  const key = normalizeKey(input);
  const ownerLogin = normalizeDisplayName(input.ownerLogin, 'Owner');
  const repoName = normalizeDisplayName(input.repoName, 'Repository name');
  // ON CONFLICT DO NOTHING: a concurrent hide of the same repository is a
  // no-op rather than a unique-violation error.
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

/** Unhide a repository. Returns false when it was not hidden. */
export async function unhideOrganizationRepository(
  key: HiddenRepositoryKey,
  client: Client = prisma,
): Promise<boolean> {
  const { count } = await client.trackedWorkspaceHiddenRepository.deleteMany({
    where: normalizeKey(key),
  });
  return count > 0;
}

/** Whether an administrator hid this repository from the organization's seeding. */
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

/** The hidden record for one repository, or null when it is not hidden. */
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

/** Every repository the organization's administrators hid, oldest first. */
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

/** The hidden provider ids for one provider, for filtering a seeding pass. */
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
