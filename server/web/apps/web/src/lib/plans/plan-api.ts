import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  canMutateSharedResource,
  type SharedResourceOwnerRecord,
} from '@/lib/shared-resources/shared-resource-auth';
import type {
  PlanCommentAnchor,
  PlanCommentAuthorKind,
  PlanDiagramArtifacts,
  PlanShareScope,
  SharedPlanDetail,
  SharedPlanOwner,
  SharedPlanRepositoryRef,
  SharedPlanSummary,
  WirePlanComment,
  WirePlanCommentThread,
} from '@canopy/protocol/plans';
import { isPlanDiagramArtifacts } from '@canopy/protocol/plans';
import type { Prisma } from '../../../generated/client';
import {
  MAX_COMMENTS_PER_THREAD_READ,
  MAX_COMMENT_THREADS,
} from './plan-comment-limits';

export type {
  PlanShareScope,
  SharedPlanCreateRequest,
  SharedPlanDetail,
  SharedPlanRepositoryRef,
  SharedPlanSummary,
  SharedPlanUpdateRequest,
} from '@canopy/protocol/plans';

export const SHARED_PLAN_INCLUDE = {
  createdByUser: {
    select: {
      externalId: true,
      name: true,
      email: true,
    },
  },
  ownerUser: {
    select: {
      externalId: true,
      name: true,
    },
  },
  ownerOrganizationTeam: {
    select: {
      externalId: true,
      name: true,
      organizationId: true,
      organization: {
        select: {
          externalId: true,
          name: true,
        },
      },
    },
  },
  ownerOrganization: {
    select: {
      externalId: true,
      name: true,
    },
  },
  commentThreads: {
    orderBy: { createdAt: 'asc' },
    // Bound reads to the protocol caps so accumulated threads past 999 comments
    // still page cleanly without loading an unbounded number of rows.
    take: MAX_COMMENT_THREADS,
    include: {
      comments: {
        orderBy: { createdAt: 'asc' },
        take: MAX_COMMENTS_PER_THREAD_READ,
        include: {
          authorUser: {
            select: {
              externalId: true,
              name: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.SharedPlanInclude;

export type SharedPlanRecord = Prisma.SharedPlanGetPayload<{
  include: typeof SHARED_PLAN_INCLUDE;
}> &
  SharedResourceOwnerRecord;

export function toSharedPlanShareScope(
  plan: Pick<SharedPlanRecord, 'ownerType'>,
): PlanShareScope {
  switch (plan.ownerType ?? 'USER') {
    case 'USER':
      return 'private';
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
  }
}

export function toSharedPlanOwnerApi(
  plan: Pick<
    SharedPlanRecord,
    | 'ownerType'
    | 'ownerUser'
    | 'createdByUser'
    | 'ownerOrganizationTeam'
    | 'ownerOrganization'
  >,
): SharedPlanOwner {
  switch (plan.ownerType ?? 'USER') {
    case 'USER': {
      const ownerUser = plan.ownerUser ?? plan.createdByUser;
      return {
        type: 'user',
        id: ownerUser.externalId,
        name: ownerUser.name,
      };
    }
    case 'TEAM':
      if (!plan.ownerOrganizationTeam) {
        throw new Error('Team-owned shared plan is missing owner team');
      }
      if (!plan.ownerOrganizationTeam.organization) {
        throw new Error('Team-owned plan is missing owner organization');
      }
      return {
        type: 'team',
        id: plan.ownerOrganizationTeam.externalId,
        name: plan.ownerOrganizationTeam.name,
        organization: {
          id: plan.ownerOrganizationTeam.organization.externalId,
          name: plan.ownerOrganizationTeam.organization.name,
        },
      };
    case 'ORGANIZATION':
      if (!plan.ownerOrganization) {
        throw new Error(
          'Organization-owned shared plan is missing owner organization',
        );
      }
      return {
        type: 'organization',
        id: plan.ownerOrganization.externalId,
        name: plan.ownerOrganization.name,
      };
  }
}

function isJsonRecord(
  value: Prisma.JsonValue,
): value is { [key: string]: Prisma.JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNullableString(
  record: { [key: string]: Prisma.JsonValue },
  fieldName: string,
): string | null {
  const value = record[fieldName];
  return typeof value === 'string' ? value : null;
}

function readRepository(
  value: Prisma.JsonValue,
): SharedPlanRepositoryRef | null {
  if (!isJsonRecord(value)) {
    return null;
  }
  const repoId = value.repoId;
  const repoName = value.repoName;
  if (typeof repoId !== 'string' || typeof repoName !== 'string') {
    return null;
  }
  return {
    repoId,
    repoName,
    remoteUrl: readNullableString(value, 'remoteUrl'),
    branch: readNullableString(value, 'branch'),
    commitSha: readNullableString(value, 'commitSha'),
    defaultBranch: readNullableString(value, 'defaultBranch'),
  };
}

function readRepositories(value: Prisma.JsonValue): SharedPlanRepositoryRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const repositories: SharedPlanRepositoryRef[] = [];
  for (const item of value) {
    const repository = readRepository(item);
    if (repository) {
      repositories.push(repository);
    }
  }
  return repositories;
}

function readDiagrams(
  value: Prisma.JsonValue | null,
): PlanDiagramArtifacts | undefined {
  return isPlanDiagramArtifacts(value) ? value : undefined;
}

type CommentThreadRecord = SharedPlanRecord['commentThreads'][number];
type CommentRecord = CommentThreadRecord['comments'][number];

function readCommentAnchor(value: Prisma.JsonValue): PlanCommentAnchor {
  if (!isJsonRecord(value)) {
    return { quote: '', unanchored: true };
  }
  const anchor: PlanCommentAnchor = {
    quote: typeof value.quote === 'string' ? value.quote : '',
  };
  if (typeof value.renderedText === 'string') {
    anchor.renderedText = value.renderedText;
  }
  if (typeof value.lineStart === 'number') {
    anchor.lineStart = value.lineStart;
  }
  if (typeof value.lineEnd === 'number') {
    anchor.lineEnd = value.lineEnd;
  }
  if (typeof value.planNodeId === 'string') {
    anchor.planNodeId = value.planNodeId;
  }
  if (
    Array.isArray(value.headingPath) &&
    value.headingPath.every((entry) => typeof entry === 'string')
  ) {
    anchor.headingPath = value.headingPath;
  }
  if (typeof value.unanchored === 'boolean') {
    anchor.unanchored = value.unanchored;
  }
  if (value.source === 'document' || value.source === 'diagram') {
    anchor.source = value.source;
  }
  if (
    value.diagramKind === 'sequence' ||
    value.diagramKind === 'logicDiff' ||
    value.diagramKind === 'dataModelDiff'
  ) {
    anchor.diagramKind = value.diagramKind;
  }
  return anchor;
}

function toWireCommentAuthorKind(
  kind: CommentRecord['authorKind'],
): PlanCommentAuthorKind {
  switch (kind) {
    case 'USER':
      return 'user';
    case 'AGENT':
      return 'agent';
    case 'REMOTE':
      return 'remote';
  }
}

function toWirePlanComment(comment: CommentRecord): WirePlanComment {
  const author = toWireCommentAuthorKind(comment.authorKind);
  const base: WirePlanComment = {
    id: comment.clientCommentId,
    author,
    body: comment.body,
    createdAt: comment.createdAt.toISOString(),
  };
  if (author === 'remote') {
    return {
      ...base,
      remoteAuthor: {
        userId: comment.authorUser?.externalId ?? '',
        displayName: comment.authorUser?.name ?? null,
      },
    };
  }
  return base;
}

function toWirePlanCommentThread(
  thread: CommentThreadRecord,
): WirePlanCommentThread {
  return {
    id: thread.clientThreadId,
    status: thread.status === 'RESOLVED' ? 'resolved' : 'open',
    createdAt: thread.createdAt.toISOString(),
    anchor: readCommentAnchor(thread.anchor),
    anchorState: thread.anchorState === 'OUTDATED' ? 'outdated' : 'matched',
    comments: thread.comments.map(toWirePlanComment),
  };
}

export function toSharedPlanCommentThreads(
  plan: SharedPlanRecord,
): WirePlanCommentThread[] {
  // `commentThreads` is always present via SHARED_PLAN_INCLUDE, but tolerate a
  // partial/legacy record that omits the relation.
  return (plan.commentThreads ?? []).map(toWirePlanCommentThread);
}

export function toSharedPlanSummary(
  plan: SharedPlanRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): SharedPlanSummary {
  return {
    id: plan.externalId,
    title: plan.title,
    contentHash: plan.contentHash,
    diagramsHash: plan.diagramsHash ?? '',
    snapshotHash: plan.snapshotHash,
    localRevisionNumber: plan.localRevisionNumber,
    remoteRevisionNumber: plan.remoteRevisionNumber,
    repositories: readRepositories(plan.repositories),
    shareScope: toSharedPlanShareScope(plan),
    owner: toSharedPlanOwnerApi(plan),
    createdBy: {
      id: plan.createdByUser.externalId,
      name: plan.createdByUser.name,
      email: plan.createdByUser.email ?? null,
    },
    createdAt: plan.createdAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
    canUpdate: canMutateSharedResource(currentUser, plan, accessMode),
    canDelete: canMutateSharedResource(currentUser, plan, accessMode),
  };
}

export function toSharedPlanDetail(
  plan: SharedPlanRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): SharedPlanDetail {
  return {
    ...toSharedPlanSummary(plan, currentUser, accessMode),
    content: plan.content,
    ...(plan.diagrams ? { diagrams: readDiagrams(plan.diagrams) } : {}),
    commentThreads: toSharedPlanCommentThreads(plan),
  };
}
