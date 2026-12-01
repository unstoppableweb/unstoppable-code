import { z } from 'zod';
import { isCanonicalUuid } from '@/lib/uuid';
import { defineTool } from '../../define-tool';
import type { organizationOwnerFilter } from '../../organization-target';
import {
  toolError,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';

const pathKindSchema = z.enum(['skills', 'runs', 'plans', 'pipelines']);
const canonicalUuidSchema = z.string().uuid().refine(isCanonicalUuid, {
  message: 'Expected a canonical lowercase UUID.',
});

const artifactItemSchema = z.strictObject({
  kind: pathKindSchema,
  id: z.string().uuid(),
  title: z.string(),
  updatedAt: z.string(),
  published: z.boolean(),
  publishedAt: z.string().nullable(),
  publishedStale: z.boolean(),
  shareUrl: z.url().optional(),
});

const listInput = z.strictObject({
  view: z.enum(['publishable', 'published']).optional(),
  kind: pathKindSchema.optional(),
  q: z.string().optional(),
  limit: z.number().int().min(1).max(20).optional(),
  cursor: canonicalUuidSchema.optional(),
});

const listOutput = z.strictObject({
  items: z.array(artifactItemSchema).max(20),
  nextCursor: z.string().uuid().nullable(),
});

const setInput = z.strictObject({
  kind: pathKindSchema,
  id: canonicalUuidSchema,
  published: z.boolean(),
});

const setOutput = z.strictObject({
  kind: pathKindSchema,
  id: z.string().uuid(),
  published: z.boolean(),
});

type ArtifactPathKind = z.infer<typeof pathKindSchema>;
type ArtifactSetInput = z.infer<typeof setInput>;
type ReplayState = {
  owned: boolean;
  title: string | null;
  publicationExists: boolean;
  publishedByCaller: boolean;
  currentSnapshot: unknown;
  pinnedSnapshot: unknown;
};

function safeDisplayName(name: string): string {
  return [
    ...name
      .normalize('NFKC')
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ]
    .slice(0, 200)
    .join('');
}

async function mapServiceError(error: unknown): Promise<ToolError> {
  const { ProfileArtifactServiceError } =
    await import('@/lib/profile/profile-artifact-errors');
  if (!(error instanceof ProfileArtifactServiceError)) {
    return toolError('internal_error', 'The profile artifact call failed.');
  }
  const { sharedSkillSecretRefusal } = await import('../library/write-common');
  const refusal = sharedSkillSecretRefusal(error);
  if (refusal) return refusal;
  if (error.status === 400) {
    return toolError(
      'invalid_argument',
      'The profile artifact arguments are invalid.',
    );
  }
  if (error.status === 404) {
    return toolError('not_found', 'The profile artifact was not found.');
  }
  if (error.status === 409) {
    return toolError(
      'conflict',
      'The profile artifact could not be published in its current state.',
    );
  }
  return toolError('internal_error', 'The profile artifact call failed.');
}

const OWNER_SELECT = {
  ownerType: true,
  ownerOrganization: { select: { externalId: true } },
  ownerOrganizationTeam: {
    select: { organization: { select: { externalId: true } } },
  },
} as const;

type ArtifactOwnerRow = {
  ownerType: string;
  ownerOrganization: { externalId: string } | null;
  ownerOrganizationTeam: { organization: { externalId: string } } | null;
};

type ArtifactOwner =
  | { userOwned: true }
  | { userOwned: false; organizationId: string | null };

function artifactOwner(row: ArtifactOwnerRow): ArtifactOwner {
  if (row.ownerType === 'ORGANIZATION') {
    return {
      userOwned: false,
      organizationId: row.ownerOrganization?.externalId ?? null,
    };
  }
  if (row.ownerType === 'TEAM') {
    return {
      userOwned: false,
      organizationId:
        row.ownerOrganizationTeam?.organization.externalId ?? null,
    };
  }
  return { userOwned: true };
}

/** Loaded lazily, as prisma is: importing it loads the database client. */
async function ownerFilter(
  context: ServerAuthorizedToolContext,
  access: 'read' | 'write',
): Promise<ReturnType<typeof organizationOwnerFilter>> {
  const target = await import('../../organization-target');
  return target.organizationOwnerFilter(context, access);
}

/**
 * Authorship alone lets the profile service publish an artifact, so an
 * organization-owned one is also held to this connection's organization
 * inclusions and that organization's external-agent policy.
 */
async function artifactReachable(
  owner: ArtifactOwner,
  filter: ReturnType<typeof organizationOwnerFilter>,
): Promise<boolean> {
  if (owner.userOwned) return true;
  return (
    owner.organizationId !== null &&
    (await filter(owner.organizationId)) !== null
  );
}

async function resolveOwnedArtifact(
  context: ServerAuthorizedToolContext,
  kind: ArtifactPathKind,
  id: string,
): Promise<{ title: string; owner: ArtifactOwner } | null> {
  const { prisma } = await import('@/lib/prisma');
  const where = { externalId: id, createdByUserId: context.user.id };
  if (kind === 'skills') {
    const source = await prisma.customSkill.findFirst({
      where,
      select: { name: true, ...OWNER_SELECT },
    });
    return source && { title: source.name, owner: artifactOwner(source) };
  }
  if (kind === 'runs') {
    const source = await prisma.sharedRun.findFirst({
      where,
      select: { title: true, ...OWNER_SELECT },
    });
    return source && { title: source.title, owner: artifactOwner(source) };
  }
  if (kind === 'plans') {
    const source = await prisma.sharedPlan.findFirst({
      where,
      select: { title: true, ...OWNER_SELECT },
    });
    return source && { title: source.title, owner: artifactOwner(source) };
  }
  const source = await prisma.pipeline.findFirst({
    where,
    select: { name: true, ...OWNER_SELECT },
  });
  return source && { title: source.name, owner: artifactOwner(source) };
}

/** The owners of listed artifacts, keyed by kind and id; missing rows are left out. */
async function listedArtifactOwners(
  userId: number,
  items: readonly { kind: ArtifactPathKind; id: string }[],
): Promise<Map<string, ArtifactOwner>> {
  const { prisma } = await import('@/lib/prisma');
  const idsOf = (kind: ArtifactPathKind): string[] =>
    items.filter((item) => item.kind === kind).map((item) => item.id);
  const select = { externalId: true, ...OWNER_SELECT };
  const query = (kind: ArtifactPathKind) => ({
    where: { externalId: { in: idsOf(kind) }, createdByUserId: userId },
    select,
  });
  const [skills, runs, plans, pipelines] = await Promise.all([
    idsOf('skills').length > 0
      ? prisma.customSkill.findMany(query('skills'))
      : [],
    idsOf('runs').length > 0 ? prisma.sharedRun.findMany(query('runs')) : [],
    idsOf('plans').length > 0 ? prisma.sharedPlan.findMany(query('plans')) : [],
    idsOf('pipelines').length > 0
      ? prisma.pipeline.findMany(query('pipelines'))
      : [],
  ]);
  const owners = new Map<string, ArtifactOwner>();
  for (const [kind, rows] of [
    ['skills', skills],
    ['runs', runs],
    ['plans', plans],
    ['pipelines', pipelines],
  ] as const) {
    for (const row of rows) {
      owners.set(`${kind}:${row.externalId}`, artifactOwner(row));
    }
  }
  return owners;
}

async function prepareArtifactSet(
  input: ArtifactSetInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  try {
    const artifact = await resolveOwnedArtifact(context, input.kind, input.id);
    if (
      artifact === null ||
      !(await artifactReachable(
        artifact.owner,
        await ownerFilter(context, 'write'),
      ))
    ) {
      return {
        ok: false,
        error: toolError('not_found', 'The profile artifact was not found.'),
      };
    }
    const safeTitle = safeDisplayName(artifact.title);
    return {
      ok: true,
      resolvedTargets: [
        {
          resourceKind: 'artifact',
          displayName: safeTitle || 'profile artifact',
        },
      ],
    };
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The profile artifact could not be prepared.',
      ),
    };
  }
}

function snapshotValue(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => snapshotValue(item)).join(',')}]`;
  }
  const entries = Object.entries(value).filter(
    ([, entry]) => entry !== undefined,
  );
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${snapshotValue(entry)}`)
    .join(',')}}`;
}

function snapshotsMatch(current: unknown, pinned: unknown): boolean {
  return snapshotValue(current) === snapshotValue(pinned);
}

async function readReplayState(
  userId: number,
  kind: ArtifactPathKind,
  id: string,
): Promise<ReplayState | null> {
  const { prisma } = await import('@/lib/prisma');

  if (kind === 'skills') {
    const source = await prisma.customSkill.findFirst({
      where: { externalId: id, createdByUserId: userId },
      select: {
        externalId: true,
        name: true,
        rawSkill: true,
        contentHash: true,
        description: true,
        publicShare: {
          select: {
            pinnedRawSkill: true,
            pinnedContentHash: true,
            pinnedName: true,
            pinnedDescription: true,
            pinnedDependencies: true,
            profilePublishedArtifact: {
              select: { userId: true },
            },
          },
        },
      },
    });
    if (source === null) return null;
    const publication = source.publicShare?.profilePublishedArtifact ?? null;
    if (publication === null || publication.userId !== userId) {
      return {
        owned: true,
        title: source.name,
        publicationExists: publication !== null,
        publishedByCaller: false,
        currentSnapshot: null,
        pinnedSnapshot: null,
      };
    }
    const { buildSkillSharePinData } =
      await import('@/lib/skills/skill-service');
    return {
      owned: true,
      title: source.name,
      publicationExists: true,
      publishedByCaller: true,
      currentSnapshot: buildSkillSharePinData(source),
      pinnedSnapshot: {
        pinnedRawSkill: source.publicShare?.pinnedRawSkill,
        pinnedContentHash: source.publicShare?.pinnedContentHash,
        pinnedName: source.publicShare?.pinnedName,
        pinnedDescription: source.publicShare?.pinnedDescription,
        pinnedDependencies: source.publicShare?.pinnedDependencies,
      },
    };
  }

  if (kind === 'runs') {
    const source = await prisma.sharedRun.findFirst({
      where: { externalId: id, createdByUserId: userId },
      select: {
        externalId: true,
        title: true,
        profilePublishedArtifact: {
          select: {
            userId: true,
            pinnedTitle: true,
            pinnedSummary: true,
            pinnedRunRollup: true,
          },
        },
      },
    });
    if (source === null) return null;
    const publication = source.profilePublishedArtifact;
    if (publication === null || publication.userId !== userId) {
      return {
        owned: true,
        title: source.title,
        publicationExists: publication !== null,
        publishedByCaller: false,
        currentSnapshot: null,
        pinnedSnapshot: null,
      };
    }
    const { previewProfileArtifact } =
      await import('@/lib/profile/profile-artifact-service');
    const detail = await previewProfileArtifact(userId, kind, id);
    if (detail.kind !== 'run') return null;
    return {
      owned: true,
      title: source.title,
      publicationExists: true,
      publishedByCaller: true,
      currentSnapshot: {
        kind: detail.kind,
        title: detail.title,
        summary: detail.summary,
        rollup: detail.rollup,
      },
      pinnedSnapshot: {
        kind: 'run',
        title: publication.pinnedTitle,
        summary: publication.pinnedSummary,
        rollup: publication.pinnedRunRollup,
      },
    };
  }

  if (kind === 'plans') {
    const source = await prisma.sharedPlan.findFirst({
      where: { externalId: id, createdByUserId: userId },
      select: {
        externalId: true,
        title: true,
        profilePublishedArtifact: {
          select: {
            userId: true,
            pinnedTitle: true,
            pinnedContent: true,
          },
        },
      },
    });
    if (source === null) return null;
    const publication = source.profilePublishedArtifact;
    if (publication === null || publication.userId !== userId) {
      return {
        owned: true,
        title: source.title,
        publicationExists: publication !== null,
        publishedByCaller: false,
        currentSnapshot: null,
        pinnedSnapshot: null,
      };
    }
    const { previewProfileArtifact } =
      await import('@/lib/profile/profile-artifact-service');
    const detail = await previewProfileArtifact(userId, kind, id);
    if (detail.kind !== 'plan') return null;
    return {
      owned: true,
      title: source.title,
      publicationExists: true,
      publishedByCaller: true,
      currentSnapshot: {
        kind: detail.kind,
        title: detail.title,
        content: detail.content,
      },
      pinnedSnapshot: {
        kind: 'plan',
        title: publication.pinnedTitle,
        content: publication.pinnedContent,
      },
    };
  }

  const source = await prisma.pipeline.findFirst({
    where: { externalId: id, createdByUserId: userId },
    select: {
      externalId: true,
      name: true,
      profilePublishedArtifact: {
        select: {
          userId: true,
          pinnedTitle: true,
          pinnedSummary: true,
          pinnedContent: true,
        },
      },
    },
  });
  if (source === null) return null;
  const publication = source.profilePublishedArtifact;
  if (publication === null || publication.userId !== userId) {
    return {
      owned: true,
      title: source.name,
      publicationExists: publication !== null,
      publishedByCaller: false,
      currentSnapshot: null,
      pinnedSnapshot: null,
    };
  }
  const { previewProfileArtifact } =
    await import('@/lib/profile/profile-artifact-service');
  const detail = await previewProfileArtifact(userId, kind, id);
  if (detail.kind !== 'pipeline') return null;
  return {
    owned: true,
    title: source.name,
    publicationExists: true,
    publishedByCaller: true,
    currentSnapshot: {
      kind: detail.kind,
      title: detail.title,
      description: detail.description,
      rawPipeline: detail.rawPipeline,
    },
    pinnedSnapshot: {
      kind: 'pipeline',
      title: publication.pinnedTitle,
      description: publication.pinnedSummary,
      rawPipeline: publication.pinnedContent,
    },
  };
}

async function reconcileArtifactSet(
  input: ArtifactSetInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  if (context.confirmation === undefined) return null;
  try {
    const state = await readReplayState(context.user.id, input.kind, input.id);
    if (state === null || !state.owned) return null;

    if (!input.published && !state.publicationExists) {
      return toolSuccessResult(
        { kind: input.kind, id: input.id, published: false },
        'The artifact is no longer listed on your public profile.',
      );
    }

    if (
      input.published &&
      state.publishedByCaller &&
      state.currentSnapshot !== null &&
      state.pinnedSnapshot !== null &&
      snapshotsMatch(state.currentSnapshot, state.pinnedSnapshot)
    ) {
      return toolSuccessResult(
        { kind: input.kind, id: input.id, published: true },
        'The artifact is published with its current source snapshot.',
      );
    }
    return null;
  } catch {
    // Reconciliation never repeats the mutation. An unavailable or ambiguous
    // snapshot remains unknown so the caller must not infer success.
    return null;
  }
}

export const accountPublicArtifactsList = defineTool({
  name: 'account_public_artifacts_list',
  server: 'account',
  title: 'List items you can publish on your profile',
  description:
    'Lists your authored profile artifacts in bounded cursor pages, with their current publication state. Published view contains only your own profile listings; kind and q match the account route search behavior. Artifacts owned by an organization this connection cannot reach are left out, so a page can hold fewer items than the limit.',
  group: 'account',
  access: 'read',
  requiredScope: 'account:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 20,
    maxLimit: 20,
    cursorType: 'UUID',
  },
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/artifacts.test.ts',
    testCase:
      'matches account artifact listing modes with bounded caller-owned pages',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: listInput,
  output: listOutput,
  run: async (input, context) => {
    try {
      const { listProfileArtifactPage } =
        await import('@/lib/profile/profile-artifact-service');
      const page = await listProfileArtifactPage(context.user.id, input);
      const owners = await listedArtifactOwners(context.user.id, page.items);
      const filter = await ownerFilter(context, 'read');
      const items: z.output<typeof artifactItemSchema>[] = [];
      for (const { sharePath, ...item } of page.items) {
        const owner = owners.get(`${item.kind}:${item.id}`);
        if (owner !== undefined && (await artifactReachable(owner, filter))) {
          items.push(
            sharePath === undefined
              ? item
              : { ...item, shareUrl: new URL(sharePath, context.origin).href },
          );
        }
      }
      return {
        ok: true,
        output: { ...page, items },
        text: `Found ${items.length} profile artifact${items.length === 1 ? '' : 's'} in this page.`,
      };
    } catch (error) {
      return { ok: false, error: await mapServiceError(error) };
    }
  },
});

export const accountPublicArtifactSet = defineTool({
  name: 'account_public_artifact_set',
  server: 'account',
  title: 'Publish or withdraw an item on your profile',
  description:
    'Publishes or withdraws one artifact you authored. Publishing exposes its pinned public snapshot on your profile; unpublishing removes only the profile listing and does not revoke a skill share link. An organization-owned artifact is available only when this connection includes its organization and that organization allows external agents.',
  group: 'account',
  access: 'write',
  requiredScope: 'account:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'sharing',
    action: 'Publish or withdraw {artifact} on your profile',
    effects: [
      'Publishing makes the current artifact snapshot appear on your public profile when that profile is enabled.',
      'Publishing an already-listed artifact replaces its pinned snapshot with the source’s current contents.',
      'Publishing a skill also creates or refreshes its separate public skill share link; withdrawing removes only the profile listing and does not revoke that link.',
    ],
    targetResolvers: [
      {
        argument: 'id',
        resourceKind: 'artifact',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: true,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: true,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  idempotency: 'none',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/artifacts.test.ts',
    testCase:
      'matches publish and withdraw behavior with ownership, confirmation, and fail-closed reconciliation',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: setInput,
  output: setOutput,
  prepare: prepareArtifactSet,
  reconcile: reconcileArtifactSet,
  run: async (input, context) => {
    try {
      // The run can come long after prepare, behind a confirmation, so check
      // the owner again here.
      const artifact = await resolveOwnedArtifact(
        context,
        input.kind,
        input.id,
      );
      if (
        artifact !== null &&
        !(await artifactReachable(
          artifact.owner,
          await ownerFilter(context, 'write'),
        ))
      ) {
        return {
          ok: false,
          error: toolError('not_found', 'The profile artifact was not found.'),
        };
      }
      const service = await import('@/lib/profile/profile-artifact-service');
      if (input.published) {
        await service.publishProfileArtifact(
          context.user.id,
          input.kind,
          input.id,
        );
      } else {
        await service.unpublishProfileArtifact(
          context.user.id,
          input.kind,
          input.id,
        );
      }
      return {
        ok: true,
        output: { kind: input.kind, id: input.id, published: input.published },
        text: input.published
          ? 'The artifact was published on your profile.'
          : 'The artifact was withdrawn from your profile.',
      };
    } catch (error) {
      return { ok: false, error: await mapServiceError(error) };
    }
  },
});
