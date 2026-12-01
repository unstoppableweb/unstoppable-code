// ---------------------------------------------------------------------------
// Pipeline definition reads on the web core (CAN-6341, plan CP-39):
// `core.pipeline.definition.list` and `core.pipeline.definition.get` for the
// workflows a cloud run can use, so the web Workflows page lists them and its
// Run dialog reads the inputs one declares.
//
// The web core serves the sources it stores: curated definitions
// (`curated:<key>`) in the brand's catalog and shared ones
// (`shared:canopy-cloud:<id>`) the account may read, which are the ones a
// cloud run may start (`cloud-run-definitions.ts`). Rows come curated first,
// then shared, as on desktop. Bundled, user, workspace and project
// definitions live with a desktop or a checkout, so a listing that asks for
// them names them in `unavailableSources`.
//
// A read with a run `owner` needs `core.pipeline.ownerRead`, which no web
// core caller holds; the cloud run service reads that way itself.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
  PIPELINE_DEFINITION_EXECUTION_SCOPES,
  PIPELINE_DEFINITION_LIST_DEFAULT_LIMIT,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_DEFINITION_SOURCES,
  PIPELINE_DEFINITION_TRIGGER_TYPES,
  type PipelineDefinitionGetParams,
  type PipelineDefinitionGetResult,
  type PipelineDefinitionListParams,
  type PipelineDefinitionListResult,
  type PipelineDefinitionSummary,
} from '@canopy/protocol/canopy-core';
import { buildSharedPipelineId } from '@canopy/protocol/pipelines';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import { curatedPipelineVisibility } from '@/lib/curated-pipelines/catalog-service';
import { prisma } from '@/lib/prisma';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import {
  createCloudDefinitionRead,
  definitionOwnerField,
  documentExecutionScopes,
  PRISMA_CLOUD_RUN_DEFINITION_SOURCES,
  type CloudRunDefinitionReader,
  type CloudRunDefinitionSources,
} from '@/lib/web-core/cloud-run-definitions';
import type { CloudRunAccount } from '@/lib/web-core/cloud-run-owner-policy';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
} from '@/lib/web-core/operations';

const CLOUD_SERVER_ID = 'canopy-cloud';

/** The sources this core reads, in listing order. */
const SERVED_SOURCES = ['curated', 'shared'] as const;
type ServedSource = (typeof SERVED_SOURCES)[number];

/** One stored workflow as a listing shows it; the document is not read. */
export interface CloudDefinitionListRow {
  /** The curated key, or the shared workflow's external id. */
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly owner: ResourceOwner;
  /** Lower-case trigger names, as the row stored them. */
  readonly triggerTypes: readonly string[];
  readonly scopes: readonly string[];
  /** The document's SHA-256 in hex when the row stored it. */
  readonly contentHash: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CloudDefinitionPageRequest {
  readonly query: string | undefined;
  readonly offset: number;
  readonly limit: number;
}

/** One page of a source, and whether it has more after it. */
export interface CloudDefinitionPage {
  readonly rows: readonly CloudDefinitionListRow[];
  readonly more: boolean;
}

/** Where a listing reads each source's rows, each in its own order. */
export interface CloudDefinitionListing {
  curated(
    brandId: string,
    request: CloudDefinitionPageRequest,
  ): Promise<CloudDefinitionPage>;
  shared(
    account: CloudRunAccount,
    request: CloudDefinitionPageRequest,
  ): Promise<CloudDefinitionPage>;
}

interface Cursor {
  readonly source: ServedSource;
  readonly offset: number;
}

const INVALID_CURSOR = (): Error =>
  refuse('invalid_argument', 'The list cursor is not valid.');

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(text: string): Cursor {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw INVALID_CURSOR();
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    !('source' in value) ||
    !('offset' in value)
  )
    throw INVALID_CURSOR();
  const { source, offset } = value;
  const served = SERVED_SOURCES.find((name) => name === source);
  if (
    served === undefined ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw INVALID_CURSOR();
  return { source: served, offset };
}

function definitionIdOf(source: ServedSource, key: string): string {
  return source === 'curated'
    ? `curated:${key}`
    : buildSharedPipelineId(CLOUD_SERVER_ID, key);
}

function toSummary(
  source: ServedSource,
  row: CloudDefinitionListRow,
): PipelineDefinitionSummary {
  return {
    definitionId: definitionIdOf(source, row.key),
    scope: {},
    source,
    owner: definitionOwnerField(row.owner),
    name: row.name,
    description: row.description,
    icon: row.icon,
    enabled: true,
    readonly: true,
    // A listing doesn't read the document; `get` reports its own format.
    format: 'yaml',
    revision: 0,
    checksum: row.contentHash === null ? null : `sha256:${row.contentHash}`,
    triggerTypes: PIPELINE_DEFINITION_TRIGGER_TYPES.filter((type) =>
      row.triggerTypes.includes(type),
    ),
    executionScopes: PIPELINE_DEFINITION_EXECUTION_SCOPES.filter((scope) =>
      row.scopes.includes(scope),
    ),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface PipelineDefinitionReads {
  list(
    params: PipelineDefinitionListParams,
    reader: CloudRunDefinitionReader,
  ): Promise<PipelineDefinitionListResult>;
  get(
    params: PipelineDefinitionGetParams,
    reader: CloudRunDefinitionReader,
  ): Promise<PipelineDefinitionGetResult>;
}

/**
 * The reads over `listing` and `sources`. A source that fails is named in
 * `unavailableSources` and the listing goes on with the next one, as on
 * desktop, so a catalog outage never hides the account's own workflows.
 */
export function createPipelineDefinitionReads(
  listing: CloudDefinitionListing,
  sources: CloudRunDefinitionSources,
): PipelineDefinitionReads {
  const read = createCloudDefinitionRead(sources);
  return {
    async list(params, { account, brandId }) {
      const requested = params.sources ?? PIPELINE_DEFINITION_SOURCES;
      const unavailable = new Set(
        requested.filter(
          (source) => !SERVED_SOURCES.some((served) => served === source),
        ),
      );
      const wanted = SERVED_SOURCES.filter((source) =>
        requested.includes(source),
      );
      const limit = params.limit ?? PIPELINE_DEFINITION_LIST_DEFAULT_LIMIT;
      const cursor =
        params.cursor === undefined ? null : decodeCursor(params.cursor);
      if (cursor !== null && !wanted.includes(cursor.source))
        throw INVALID_CURSOR();
      // Every definition here is enabled: there is no disabled cloud list.
      if (params.enabled === false || wanted.length === 0)
        return {
          items: [],
          nextCursor: null,
          unavailableSources: [...unavailable],
        };
      const items: PipelineDefinitionSummary[] = [];
      let next: Cursor | null = null;
      const start = cursor === null ? 0 : wanted.indexOf(cursor.source);
      for (let index = start; index < wanted.length; index += 1) {
        const source = wanted[index];
        const offset = index === start && cursor !== null ? cursor.offset : 0;
        const room = limit - items.length;
        if (room === 0) {
          next = { source, offset };
          break;
        }
        let page: CloudDefinitionPage;
        try {
          const request = { query: params.query, offset, limit: room };
          page =
            source === 'curated'
              ? await listing.curated(brandId, request)
              : await listing.shared(account, request);
        } catch {
          unavailable.add(source);
          continue;
        }
        items.push(...page.rows.map((row) => toSummary(source, row)));
        if (page.more) {
          next = { source, offset: offset + page.rows.length };
          break;
        }
      }
      return {
        items,
        nextCursor: next === null ? null : encodeCursor(next),
        unavailableSources: [...unavailable],
      };
    },
    async get(params, reader) {
      if (params.owner !== undefined)
        throw refuse(
          'permission_denied',
          "This core doesn't read workflows for a run owner.",
        );
      const definition = await read(params.definitionId, reader);
      // A hosted save takes larger documents than a read may carry.
      if (definition.document.length > PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH)
        throw refuse(
          'failed_precondition',
          'This workflow is too large to read here.',
          { code: 'core.pipeline.definitionUnreadable' },
        );
      return { definition };
    },
  };
}

/**
 * Rows saved before their scopes were stored have none; their documents are
 * read for them, so a listing and a read report the same scopes.
 */
async function withDocumentScopes(
  rows: readonly CloudDefinitionListRow[],
  readDocuments: (
    keys: readonly string[],
  ) => Promise<readonly { readonly key: string; readonly document: string }[]>,
): Promise<readonly CloudDefinitionListRow[]> {
  const unscoped = rows.filter((row) => row.scopes.length === 0);
  if (unscoped.length === 0) return rows;
  const documents = new Map(
    (await readDocuments(unscoped.map((row) => row.key))).map(
      ({ key, document }) => [key, document],
    ),
  );
  return rows.map((row) => {
    const document = documents.get(row.key);
    return row.scopes.length > 0 || document === undefined
      ? row
      : { ...row, scopes: documentExecutionScopes(document) };
  });
}

const TRIGGER_NAMES = {
  DISPATCH: 'dispatch',
  PLAN_READY: 'plan_ready',
  TASK_READY: 'task_ready',
  WORKFLOW: 'workflow',
} as const;

/** The web core's own stores, readable as `PRISMA_CLOUD_RUN_DEFINITION_SOURCES` reads them. */
export const PRISMA_CLOUD_DEFINITION_LISTING: CloudDefinitionListing = {
  async curated(brandId, { query, offset, limit }) {
    const rows = await prisma.curatedPipeline.findMany({
      where: {
        AND: [
          curatedPipelineVisibility(brandId),
          ...(query === undefined || query === ''
            ? []
            : [
                {
                  OR: [
                    { key: { contains: query, mode: 'insensitive' as const } },
                    { name: { contains: query, mode: 'insensitive' as const } },
                    {
                      shortDescription: {
                        contains: query,
                        mode: 'insensitive' as const,
                      },
                    },
                  ],
                },
              ]),
        ],
      },
      orderBy: [{ popular: 'desc' }, { sortOrder: 'asc' }, { key: 'asc' }],
      skip: offset,
      take: limit + 1,
      select: {
        key: true,
        name: true,
        shortDescription: true,
        icon: true,
        triggerTypes: true,
        scopes: true,
        contentHash: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    const listed = rows.slice(0, limit).map(
      (row): CloudDefinitionListRow => ({
        key: row.key,
        name: row.name,
        description: row.shortDescription,
        icon: row.icon,
        // Curated workflows run as SYSTEM, as their reads say.
        owner: { type: 'system' },
        triggerTypes: row.triggerTypes.map((type) => TRIGGER_NAMES[type]),
        scopes: row.scopes,
        contentHash: row.contentHash,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }),
    );
    return {
      rows: await withDocumentScopes(listed, async (keys) =>
        (
          await prisma.curatedPipeline.findMany({
            where: { key: { in: [...keys] } },
            select: { key: true, rawPipeline: true },
          })
        ).map((row) => ({ key: row.key, document: row.rawPipeline })),
      ),
      more: rows.length > limit,
    };
  },
  async shared(account, { query, offset, limit }) {
    // Readable as a shared definition's access rules read it: its owner, a
    // member of its team, or a member of its organization.
    const rows = await prisma.pipeline.findMany({
      where: {
        AND: [
          {
            OR: [
              {
                ownerType: 'USER',
                ownerUser: { externalId: account.userExternalId },
              },
              {
                ownerType: 'TEAM',
                ownerOrganizationTeam: {
                  externalId: { in: [...account.organizationTeamExternalIds] },
                },
              },
              {
                ownerType: 'ORGANIZATION',
                ownerOrganization: {
                  externalId: { in: [...account.organizationExternalIds] },
                },
              },
            ],
          },
          ...(query === undefined || query === ''
            ? []
            : [
                {
                  OR: [
                    { name: { contains: query, mode: 'insensitive' as const } },
                    {
                      description: {
                        contains: query,
                        mode: 'insensitive' as const,
                      },
                    },
                  ],
                },
              ]),
        ],
      },
      orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
      skip: offset,
      take: limit + 1,
      select: {
        externalId: true,
        name: true,
        description: true,
        icon: true,
        triggerTypes: true,
        scopes: true,
        contentHash: true,
        createdAt: true,
        updatedAt: true,
        ownerType: true,
        ownerUser: { select: { externalId: true, name: true } },
        ownerOrganizationTeam: {
          select: {
            externalId: true,
            name: true,
            organization: { select: { externalId: true, name: true } },
          },
        },
        ownerOrganization: { select: { externalId: true, name: true } },
      },
    });
    const listed = rows
      .slice(0, limit)
      .flatMap((row): CloudDefinitionListRow[] => {
        let owner: ResourceOwner;
        if (row.ownerType === 'USER' && row.ownerUser !== null)
          owner = {
            type: 'user',
            id: row.ownerUser.externalId,
            name: row.ownerUser.name,
          };
        else if (row.ownerType === 'TEAM' && row.ownerOrganizationTeam !== null)
          owner = {
            type: 'team',
            id: row.ownerOrganizationTeam.externalId,
            name: row.ownerOrganizationTeam.name,
            organization: {
              id: row.ownerOrganizationTeam.organization.externalId,
              name: row.ownerOrganizationTeam.organization.name,
            },
          };
        else if (
          row.ownerType === 'ORGANIZATION' &&
          row.ownerOrganization !== null
        )
          owner = {
            type: 'organization',
            id: row.ownerOrganization.externalId,
            name: row.ownerOrganization.name,
          };
        else return [];
        return [
          {
            key: row.externalId,
            name: row.name,
            description: row.description,
            icon: row.icon,
            owner,
            triggerTypes: row.triggerTypes.map((type) => TRIGGER_NAMES[type]),
            scopes: row.scopes,
            contentHash: row.contentHash,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          },
        ];
      });
    return {
      rows: await withDocumentScopes(listed, async (keys) =>
        (
          await prisma.pipeline.findMany({
            where: { externalId: { in: [...keys] } },
            select: { externalId: true, rawPipeline: true },
          })
        ).map((row) => ({ key: row.externalId, document: row.rawPipeline })),
      ),
      more: rows.length > limit,
    };
  },
};

const reads = createPipelineDefinitionReads(
  PRISMA_CLOUD_DEFINITION_LISTING,
  PRISMA_CLOUD_RUN_DEFINITION_SOURCES,
);

async function readerOf(
  session: WebCoreSession,
): Promise<CloudRunDefinitionReader> {
  // Loaded lazily, as the cloud run operations load the run service.
  const { cloudRunAccountOf } =
    await import('@/lib/web-core/cloud-run-service');
  return { account: cloudRunAccountOf(session), brandId: session.brandId };
}

function servedScope(
  session: WebCoreSession,
  scope: PipelineDefinitionListParams['scope'],
): void {
  const unserved = unservedScope(session, scope, []);
  if (unserved !== null) throw unserved;
}

/** Behind the cloud pipelines flag, as the runs these definitions start. */
export const WEB_CORE_PIPELINE_DEFINITION_OPERATIONS = {
  'core.pipeline.definition.list': defineWebCoreOperation(
    'core.pipeline.definition.list',
    PIPELINE_DEFINITION_QUERY_DEFINITIONS['core.pipeline.definition.list'],
    async ({ session, params }) => {
      servedScope(session, params.scope);
      return reads.list(params, await readerOf(session));
    },
    cloudPipelineRunsEnabled,
  ),
  'core.pipeline.definition.get': defineWebCoreOperation(
    'core.pipeline.definition.get',
    PIPELINE_DEFINITION_QUERY_DEFINITIONS['core.pipeline.definition.get'],
    async ({ session, params }) => {
      servedScope(session, params.scope);
      return reads.get(params, await readerOf(session));
    },
    cloudPipelineRunsEnabled,
  ),
};
