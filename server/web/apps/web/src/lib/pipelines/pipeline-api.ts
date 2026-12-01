import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import { canMutatePipeline } from '@/lib/canopy-api-auth';
import { toOrganizationApiItem } from '@/lib/canopy-entities';
import type {
  ApiPipelineTriggerType,
  PipelineApiDetail,
  PipelineApiItem,
  PipelineExecutionScope,
  PipelineOwnerApi,
  PipelineShareScope,
  PipelinePackageSummary,
  SharedPipelinePublicShareInfo,
} from '@canopy/protocol/pipelines';
import {
  PIPELINE_EXECUTION_SCOPES,
  pipelineSharePath,
} from '@canopy/protocol/pipelines';
import { parsePipelineMetadata } from './pipeline-parser';
import { hashRawPipeline } from './pipeline-revisions';
import { toPipelinePackageSummary } from './pipeline-package-summary';

export type {
  ApiPipelineTriggerType,
  PipelineApiCreateRequest,
  PipelineApiDetail,
  PipelineApiItem,
  PipelineApiListQuery,
  PipelineApiListResponse,
  PipelineApiUpdateRequest,
  PipelineApiWriteRequest,
  PipelineOwnerApi,
  PipelineShareScope,
} from '@canopy/protocol/pipelines';

/**
 * A pipeline row as list reads load it: without `rawPipeline` when the row has
 * stored derived fields, which keeps a page from loading every row's YAML.
 */
export interface PipelineSummaryRecord {
  id: number;
  externalId: string;
  rawPipeline?: string;
  /** Parsed from `rawPipeline` at save time; empty on older rows. */
  scopes?: string[];
  /** SHA-256 of `rawPipeline`, set at save time; null on older rows. */
  contentHash?: string | null;
  name: string;
  description: string;
  icon: string;
  version: string;
  triggerTypes: string[];
  createdByUserId: number;
  createdAt: Date;
  updatedAt: Date;
  createdByUser: {
    externalId: string;
    name: string;
  };
  ownerType?: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId?: number | null;
  ownerOrganizationTeamId?: number | null;
  ownerOrganizationId?: number | null;
  ownerUser?: {
    externalId: string;
    name: string;
  } | null;
  ownerOrganizationTeam?: {
    externalId: string;
    name: string;
    // Internal owning-org id, used to key org-scoped member profile overrides
    // for a team-owned pipeline. Loaded via the `organization` include.
    organizationId: number;
    createdAt: Date;
    updatedAt: Date;
    organization: {
      externalId: string;
      name: string;
      createdAt: Date;
      updatedAt: Date;
    };
  } | null;
  ownerOrganization?: {
    // Internal org id, used to key org-scoped member profile overrides.
    id: number;
    externalId: string;
    name: string;
  } | null;
  publicShare?: {
    externalId: string;
    pinnedContentHash: string;
    createdAt: Date;
    updatedAt: Date;
    packageLink?: {
      package: { digest: string; manifest: unknown };
    } | null;
  } | null;
  packageLink?: {
    packageId?: number;
    package: { digest: string; manifest: unknown };
  } | null;
}

export interface PipelineWithCreatorRecord extends PipelineSummaryRecord {
  rawPipeline: string;
}

interface PipelineDerivedFields {
  scopes: PipelineExecutionScope[];
  contentHash: string;
}

function isPipelineExecutionScope(
  value: string,
): value is PipelineExecutionScope {
  return PIPELINE_EXECUTION_SCOPES.some((scope) => scope === value);
}

function storedPipelineDerivedFields(
  pipeline: PipelineSummaryRecord,
): PipelineDerivedFields | null {
  // Empty means "not stored": `parseExecutionScopes` never returns an empty
  // list (no `scope` key defaults to `directory`), so a saved row always has
  // at least one.
  const storedScopes = pipeline.scopes ?? [];
  if (!pipeline.contentHash || storedScopes.length === 0) return null;
  const scopes = storedScopes.filter(isPipelineExecutionScope);
  if (scopes.length !== storedScopes.length) return null;
  return { scopes, contentHash: pipeline.contentHash };
}

/**
 * Whether a row can be projected without its YAML. Rows last saved before
 * the derived columns existed need `rawPipeline` loaded; they predate the
 * 10 MiB limit, so each is at most 1 MiB.
 */
export function hasStoredPipelineDerivedFields(
  pipeline: PipelineSummaryRecord,
): boolean {
  return storedPipelineDerivedFields(pipeline) !== null;
}

/** Derived values to store alongside `rawPipeline` on every save. */
export function pipelineDerivedFieldsForSave(parsed: {
  rawPipeline: string;
  scopes: PipelineExecutionScope[];
}): PipelineDerivedFields {
  return {
    scopes: parsed.scopes,
    contentHash: hashRawPipeline(parsed.rawPipeline),
  };
}

function pipelineDerivedFields(
  pipeline: PipelineSummaryRecord,
): PipelineDerivedFields {
  const stored = storedPipelineDerivedFields(pipeline);
  if (stored) return stored;
  if (pipeline.rawPipeline === undefined) {
    throw new Error(
      'Pipeline row has neither stored derived fields nor its raw pipeline',
    );
  }
  return {
    scopes: derivePipelineScopes(pipeline.rawPipeline),
    contentHash: hashRawPipeline(pipeline.rawPipeline),
  };
}

function packageSummary(
  link: PipelineSummaryRecord['packageLink'],
): PipelinePackageSummary | undefined {
  return toPipelinePackageSummary(link);
}

function toPipelinePublicShareInfo(
  pipeline: PipelineSummaryRecord,
  contentHash: string,
): SharedPipelinePublicShareInfo | null {
  if (!pipeline.publicShare) {
    return null;
  }
  return {
    externalId: pipeline.publicShare.externalId,
    pinnedContentHash: pipeline.publicShare.pinnedContentHash,
    upToDate: pipeline.publicShare.pinnedContentHash === contentHash,
    sharePath: pipelineSharePath(pipeline.externalId),
    createdAt: pipeline.publicShare.createdAt.toISOString(),
    updatedAt: pipeline.publicShare.updatedAt.toISOString(),
    distributionMode: pipeline.publicShare.packageLink
      ? 'package'
      : 'definition_only',
    ...(packageSummary(pipeline.publicShare.packageLink)
      ? { package: packageSummary(pipeline.publicShare.packageLink) }
      : {}),
  };
}

/**
 * A stored trigger as the API names it, or `undefined` for a value this
 * build doesn't know, which readers skip rather than failing the row.
 */
function toApiTriggerType(value: string): ApiPipelineTriggerType | undefined {
  switch (value) {
    case 'DISPATCH':
      return 'dispatch';
    case 'PLAN_READY':
      return 'plan_ready';
    case 'TASK_READY':
      return 'task_ready';
    case 'WORKFLOW':
      return 'workflow';
    default:
      return undefined;
  }
}

function toApiTriggerTypes(
  values: readonly string[],
): ApiPipelineTriggerType[] {
  return values.flatMap((value) => toApiTriggerType(value) ?? []);
}

function derivePipelineScopes(rawPipeline: string): PipelineExecutionScope[] {
  try {
    return parsePipelineMetadata(rawPipeline).scopes;
  } catch {
    return ['directory'];
  }
}

export function toPipelineApiItem(
  pipeline: PipelineSummaryRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): PipelineApiItem {
  const derived = pipelineDerivedFields(pipeline);
  return {
    id: pipeline.externalId,
    name: pipeline.name,
    description: pipeline.description,
    icon: pipeline.icon,
    version: pipeline.version,
    triggerTypes: toApiTriggerTypes(pipeline.triggerTypes),
    scopes: derived.scopes,
    createdBy: {
      id: pipeline.createdByUser.externalId,
      name: pipeline.createdByUser.name,
    },
    shareScope: toPipelineShareScope(pipeline),
    owner: toPipelineOwnerApi(pipeline),
    createdAt: pipeline.createdAt.toISOString(),
    updatedAt: pipeline.updatedAt.toISOString(),
    canUpdate: canMutatePipeline(currentUser, pipeline, accessMode),
    canDelete: canMutatePipeline(currentUser, pipeline, accessMode),
    publicShare: toPipelinePublicShareInfo(pipeline, derived.contentHash),
    distributionMode: pipeline.packageLink ? 'package' : 'definition_only',
    ...(packageSummary(pipeline.packageLink)
      ? { package: packageSummary(pipeline.packageLink) }
      : {}),
  };
}

export function toPipelineShareScope(
  pipeline: Pick<PipelineSummaryRecord, 'ownerType'>,
): PipelineShareScope {
  switch (pipeline.ownerType ?? 'USER') {
    case 'USER':
      return 'private';
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
  }
}

export function toPipelineOwnerApi(
  pipeline: PipelineSummaryRecord,
): PipelineOwnerApi {
  switch (pipeline.ownerType ?? 'USER') {
    case 'USER': {
      const ownerUser = pipeline.ownerUser ?? pipeline.createdByUser;
      return {
        type: 'user',
        id: ownerUser.externalId,
        name: ownerUser.name,
      };
    }
    case 'TEAM':
      if (!pipeline.ownerOrganizationTeam) {
        throw new Error('Team-owned pipeline is missing owner team');
      }
      if (!pipeline.ownerOrganizationTeam.organization) {
        throw new Error('Team-owned pipeline is missing owner organization');
      }
      return {
        type: 'team',
        id: pipeline.ownerOrganizationTeam.externalId,
        name: pipeline.ownerOrganizationTeam.name,
        organization: toOrganizationApiItem(
          pipeline.ownerOrganizationTeam.organization,
        ),
      };
    case 'ORGANIZATION':
      if (!pipeline.ownerOrganization) {
        throw new Error(
          'Organization-owned pipeline is missing owner organization',
        );
      }
      return {
        type: 'organization',
        id: pipeline.ownerOrganization.externalId,
        name: pipeline.ownerOrganization.name,
      };
  }
}

export function toPipelineApiDetail(
  pipeline: PipelineWithCreatorRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): PipelineApiDetail {
  return {
    ...toPipelineApiItem(pipeline, currentUser, accessMode),
    rawPipeline: pipeline.rawPipeline,
    contentHash: hashRawPipeline(pipeline.rawPipeline),
  };
}
