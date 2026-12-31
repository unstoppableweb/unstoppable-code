import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  PIPELINE_DEFINITION_TRIGGER_TYPES,
  type PipelineDefinition,
  type PipelineDefinitionGetParams,
} from '@canopy/protocol/canopy-core';
import {
  isPipelinePackageDigest,
  parseSharedPipelineLocalId,
} from '@canopy/protocol/pipelines';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  getTriggerTypes,
  normalizePipeline,
  parsePipelineText,
  type Pipeline,
} from '@canopy/pipeline-interop';
import { normalizePipelineScopes } from '@canopy/pipeline-interop/scope';
import { curatedPipelineVisibility } from '@/lib/curated-pipelines/catalog-service';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { refuse } from '@/lib/web-core/operations';
import {
  decideDefinitionOwner,
  runOwnerContext,
  type CloudRunAccount,
} from '@/lib/web-core/cloud-run-owner-policy';

const CLOUD_SERVER_ID = 'canopy-cloud';
const CURATED_PREFIX = 'curated:';

export interface CloudRunDefinitionRow {
  readonly rawPipeline: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly owner: ResourceOwner;
  readonly readable: boolean;
  readonly packageDigest: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CloudRunDefinitionSources {
  shared(
    remoteId: string,
    account: CloudRunAccount,
  ): Promise<CloudRunDefinitionRow | null>;
  curated(brandId: string, key: string): Promise<CloudRunDefinitionRow | null>;
}

export interface CloudRunDefinitionRead {
  readonly definition: PipelineDefinition;
  readonly packageDigest: string | null;
}

export interface CloudRunDefinitionReader {
  readonly account: CloudRunAccount;
  readonly brandId: string;
}

export type CloudRunDefinitionGet = (
  params: PipelineDefinitionGetParams & { readonly owner: string },
  reader: CloudRunDefinitionReader,
) => Promise<CloudRunDefinitionRead>;

const NOT_FOUND = (): Error =>
  refuse('not_found', 'This workflow was not found.', {
    code: 'core.pipeline.definitionNotFound',
  });

const NormalizedSchema = z.record(z.string(), z.unknown());

function analyze(
  raw: string,
): Pick<
  PipelineDefinition,
  'normalized' | 'diagnostics' | 'triggerTypes' | 'executionScopes'
> {
  let pipeline: Pipeline;
  try {
    pipeline = parsePipelineText(raw);
  } catch (error) {
    return {
      normalized: null,
      triggerTypes: [],
      executionScopes: [],
      diagnostics: [
        {
          severity: 'error',
          code: 'core.pipeline.parseFailed',
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
  const triggerTypes = getTriggerTypes(pipeline.on).flatMap((type) =>
    PIPELINE_DEFINITION_TRIGGER_TYPES.filter((known) => known === type),
  );
  try {
    return {
      normalized: NormalizedSchema.parse(
        JSON.parse(JSON.stringify(normalizePipeline(pipeline))),
      ),
      triggerTypes,
      executionScopes: normalizePipelineScopes(pipeline.scope, 'scope'),
      diagnostics: [],
    };
  } catch (error) {
    return {
      normalized: null,
      triggerTypes,
      executionScopes: [],
      diagnostics: [
        {
          severity: 'error',
          code: 'core.pipeline.definitionInvalid',
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

export function documentExecutionScopes(
  raw: string,
): PipelineDefinition['executionScopes'] {
  return analyze(raw).executionScopes;
}

export function analyzeCloudRunDefinitionDocument(
  raw: string,
): Pick<
  PipelineDefinition,
  'normalized' | 'diagnostics' | 'triggerTypes' | 'executionScopes'
> {
  return analyze(raw);
}

export function definitionOwnerField(owner: ResourceOwner): string | null {
  switch (owner.type) {
    case 'system':
      return null;
    case 'user':
      return 'personal';
    case 'team':
      return `org:${owner.organization.id.toLowerCase()}`;
    case 'organization':
      return `org:${owner.id.toLowerCase()}`;
  }
}

export const PROJECT_DEFINITION_PREFIX = 'project--';

export function projectDefinitionPath(definitionId: string): string | null {
  if (!definitionId.startsWith(PROJECT_DEFINITION_PREFIX)) return null;
  const path = definitionId.slice(PROJECT_DEFINITION_PREFIX.length);
  if (
    path.length === 0 ||
    path.length > 512 ||
    !/\.ya?ml$/i.test(path) ||
    path.includes('\\') ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(path)
  )
    return null;
  return path
    .split('/')
    .some((segment) => segment === '' || segment === '.' || segment === '..')
    ? null
    : path;
}

export function projectRunDefinition(
  definitionId: string,
  document: string,
  owner: string,
  readAt: Date,
): PipelineDefinition {
  const name = definitionId
    .slice(PROJECT_DEFINITION_PREFIX.length)
    .split('/')
    .at(-1);
  return {
    definitionId,
    scope: {},
    source: 'project',
    owner,
    name: name ?? definitionId,
    description: '',
    icon: '',
    enabled: true,
    readonly: true,
    format: /^\s*[[{]/.test(document) ? 'json' : 'yaml',
    revision: 0,
    checksum: `sha256:${createHash('sha256').update(document, 'utf8').digest('hex')}`,
    document,
    createdAt: readAt.toISOString(),
    updatedAt: readAt.toISOString(),
    ...analyze(document),
  };
}

function toDefinition(
  definitionId: string,
  source: 'shared' | 'curated',
  row: CloudRunDefinitionRow,
): PipelineDefinition {
  return {
    definitionId,
    scope: {},
    source,
    owner: definitionOwnerField(row.owner),
    name: row.name,
    description: row.description,
    icon: row.icon,
    enabled: true,
    readonly: true,
    format: /^\s*[[{]/.test(row.rawPipeline) ? 'json' : 'yaml',
    revision: 0,
    checksum: `sha256:${createHash('sha256').update(row.rawPipeline, 'utf8').digest('hex')}`,
    document: row.rawPipeline,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...analyze(row.rawPipeline),
  };
}

async function readSource(
  read: () => Promise<CloudRunDefinitionRow | null>,
): Promise<CloudRunDefinitionRow | null> {
  try {
    return await read();
  } catch (error) {
    throw refuse('unavailable', "Couldn't check access to this workflow.", {
      code: 'core.pipeline.sourceUnavailable',
      retry: { kind: 'same_request', delayMs: 1_000 },
      cause: error,
    });
  }
}

async function readDefinitionRow(
  sources: CloudRunDefinitionSources,
  definitionId: string,
  { account, brandId }: CloudRunDefinitionReader,
): Promise<{
  readonly source: 'shared' | 'curated';
  readonly row: CloudRunDefinitionRow;
}> {
  const shared = parseSharedPipelineLocalId(definitionId);
  let source: 'shared' | 'curated';
  let row: CloudRunDefinitionRow | null;
  if (shared !== null) {
    if (shared.serverId !== CLOUD_SERVER_ID) throw NOT_FOUND();
    source = 'shared';
    row = await readSource(() => sources.shared(shared.remoteId, account));
  } else if (definitionId.startsWith(CURATED_PREFIX)) {
    source = 'curated';
    row = await readSource(() =>
      sources.curated(brandId, definitionId.slice(CURATED_PREFIX.length)),
    );
  } else {
    throw refuse(
      'capability_unavailable',
      'Cloud runs can only use shared and curated workflows for now.',
      { code: 'core.pipeline.sourceUnavailable' },
    );
  }
  if (row === null || !row.readable) throw NOT_FOUND();
  return { source, row };
}

export function createCloudDefinitionRead(
  sources: CloudRunDefinitionSources,
): (
  definitionId: string,
  reader: CloudRunDefinitionReader,
) => Promise<PipelineDefinition> {
  return async (definitionId, reader) => {
    const { source, row } = await readDefinitionRow(
      sources,
      definitionId,
      reader,
    );
    return toDefinition(definitionId, source, row);
  };
}

export function createCloudRunDefinitionGet(
  sources: CloudRunDefinitionSources,
): CloudRunDefinitionGet {
  return async (params, reader) => {
    const runOwner = runOwnerContext(params.owner);
    if (runOwner === null)
      throw refuse('invalid_argument', 'The run owner is not valid.');
    const { definitionId } = params;
    const { account } = reader;
    const { source, row } = await readDefinitionRow(
      sources,
      definitionId,
      reader,
    );
    const decision = decideDefinitionOwner(row.owner, runOwner, account);
    if (!decision.allow)
      throw refuse(
        'permission_denied',
        decision.reason === 'unknown-provenance'
          ? "Couldn't confirm where this workflow came from, so it didn't run."
          : "This workflow can't run for this owner.",
        {
          code: 'core.pipeline.contextMismatch',
          details: { reason: decision.reason },
        },
      );
    if (
      row.packageDigest !== null &&
      !isPipelinePackageDigest(row.packageDigest)
    )
      throw refuse('internal', "This workflow's package can't be pinned.", {
        code: 'core.pipeline.definitionInvalid',
      });
    return {
      definition: toDefinition(definitionId, source, row),
      packageDigest: row.packageDigest,
    };
  };
}

const PACKAGE_SELECT = {
  select: { package: { select: { digest: true } } },
} as const;

export const PRISMA_CLOUD_RUN_DEFINITION_SOURCES: CloudRunDefinitionSources = {
  async shared(remoteId, account) {
    if (!isUuid(remoteId)) return null;
    const row = await prisma.pipeline.findUnique({
      where: { externalId: remoteId },
      select: {
        rawPipeline: true,
        name: true,
        description: true,
        icon: true,
        createdAt: true,
        updatedAt: true,
        ownerType: true,
        ownerUser: { select: { externalId: true, name: true } },
        createdByUser: { select: { externalId: true, name: true } },
        ownerOrganizationTeam: {
          select: {
            externalId: true,
            name: true,
            organization: { select: { externalId: true, name: true } },
          },
        },
        ownerOrganization: { select: { externalId: true, name: true } },
        packageLink: PACKAGE_SELECT,
      },
    });
    if (row === null) return null;
    let owner: ResourceOwner;
    let readable: boolean;
    switch (row.ownerType) {
      case 'USER': {
        const user = row.ownerUser ?? row.createdByUser;
        owner = { type: 'user', id: user.externalId, name: user.name };
        readable = user.externalId === account.userExternalId;
        break;
      }
      case 'TEAM': {
        const team = row.ownerOrganizationTeam;
        if (team === null) return null;
        owner = {
          type: 'team',
          id: team.externalId,
          name: team.name,
          organization: {
            id: team.organization.externalId,
            name: team.organization.name,
          },
        };
        readable = account.organizationTeamExternalIds.includes(
          team.externalId,
        );
        break;
      }
      case 'ORGANIZATION': {
        const organization = row.ownerOrganization;
        if (organization === null) return null;
        owner = {
          type: 'organization',
          id: organization.externalId,
          name: organization.name,
        };
        readable = account.organizationExternalIds.includes(
          organization.externalId,
        );
        break;
      }
    }
    return {
      rawPipeline: row.rawPipeline,
      name: row.name,
      description: row.description,
      icon: row.icon,
      owner,
      readable,
      packageDigest: row.packageLink?.package.digest ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },
  async curated(brandId, key) {
    if (!isCuratedCatalogKey(key)) return null;
    const row = await prisma.curatedPipeline.findFirst({
      where: { key, ...curatedPipelineVisibility(brandId) },
      select: {
        rawPipeline: true,
        name: true,
        shortDescription: true,
        icon: true,
        createdAt: true,
        updatedAt: true,
        packageLink: PACKAGE_SELECT,
      },
    });
    if (row === null) return null;
    return {
      rawPipeline: row.rawPipeline,
      name: row.name,
      description: row.shortDescription,
      icon: row.icon,
      owner: { type: 'system' },
      readable: true,
      packageDigest: row.packageLink?.package.digest ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },
};
