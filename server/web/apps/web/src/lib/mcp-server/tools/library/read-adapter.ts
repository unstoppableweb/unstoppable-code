import { z } from 'zod';
import { getSharedSkill, listSharedSkills } from '@/lib/skills/skill-service';
import { getSharedAgent, listSharedAgents } from '@/lib/agents/agent-service';
import {
  getPipelineDetail,
  listPipelines,
} from '@/lib/pipelines/pipeline-service';
import {
  getSharedPluginDetail,
  listSharedPlugins,
} from '@/lib/plugins/shared-plugin-service';
import {
  getSharedCollection,
  listSharedCollections,
} from '@/lib/collections/collection-service';
import {
  getSharedAutomation,
  listSharedAutomations,
} from '@/lib/automations/automation-service';
import { organizationOwnerFilter } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { canonicalUuidSchema } from '../org/common';
import {
  LIBRARY_ITEM_NOT_FOUND_MESSAGE,
  libraryApiUser,
  libraryKindSchema,
  requireAgentCapability,
  type LibraryKind,
} from './common';

const libraryOwnerSchema = z.strictObject({
  type: z.enum(['user', 'team', 'organization']),
  /** External UUID only. */
  id: canonicalUuidSchema,
  /** Resolved external organization UUID; null only for user-owned items. */
  organizationId: canonicalUuidSchema.nullable(),
});

const librarySummaryFields = {
  kind: libraryKindSchema,
  /** External UUID only. */
  id: canonicalUuidSchema,
  name: z.string().max(64),
  nameTruncated: z.boolean(),
  description: z.string().max(128).nullable(),
  descriptionTruncated: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  shareScope: z.enum(['private', 'team', 'organization']).nullable(),
  owner: libraryOwnerSchema,
  /** External UUID only. */
  creatorUserId: canonicalUuidSchema,
  canUpdate: z.boolean(),
  canDelete: z.boolean().nullable(),
};

export const libraryItemSummarySchema = z.strictObject(librarySummaryFields);
export const libraryItemDetailSchema = z.strictObject({
  ...librarySummaryFields,
  /** Raw definition/document, bounded to 4,000 characters. */
  content: z.string().max(4000).nullable(),
  contentTruncated: z.boolean(),
  omittedFields: z.array(z.string().max(64)).max(8),
});

export type LibraryItemSummary = z.infer<typeof libraryItemSummarySchema>;
export type LibraryItemDetail = z.infer<typeof libraryItemDetailSchema>;

export type ReadLibraryItemResult =
  | {
      ok: true;
      item: LibraryItemDetail;
      owner: LibraryItemDetail['owner'];
      creatorUserId: string;
    }
  | { ok: false; error: ToolError };

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: UnknownRecord, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function booleanField(record: UnknownRecord, key: string): boolean | null {
  const value = record[key];
  return typeof value === 'boolean' ? value : null;
}

function bounded(
  value: string | null,
  maximum: number,
): {
  value: string | null;
  truncated: boolean;
} {
  if (value === null) return { value: null, truncated: false };
  return {
    value: value.slice(0, maximum),
    truncated: value.length > maximum,
  };
}

function ownerOf(record: UnknownRecord): LibraryItemSummary['owner'] | null {
  const owner = record.owner;
  if (!isRecord(owner)) return null;
  const type = owner.type;
  const id = stringField(owner, 'id');
  let organizationId: string | null = null;
  if (type === 'organization') {
    organizationId = id;
  } else if (type === 'team') {
    const organization = owner.organization;
    organizationId = isRecord(organization)
      ? stringField(organization, 'id')
      : null;
  } else if (type !== 'user') {
    return null;
  }

  const parsed = libraryOwnerSchema.safeParse({
    type,
    id,
    organizationId,
  });
  return parsed.success ? parsed.data : null;
}

function summaryOf(
  kind: LibraryKind,
  value: unknown,
): LibraryItemSummary | null {
  if (!isRecord(value)) return null;
  const createdBy = value.createdBy;
  if (!isRecord(createdBy)) return null;
  const owner = ownerOf(value);
  if (owner === null) return null;

  const id = stringField(value, kind === 'plugin' ? 'externalId' : 'id');
  const name = bounded(stringField(value, 'name'), 64);
  const description = bounded(stringField(value, 'description'), 128);
  const createdAt = stringField(value, 'createdAt');
  const updatedAt = stringField(value, 'updatedAt');
  const creatorUserId = stringField(createdBy, 'id');
  const shareScope = value.shareScope;
  const canUpdate = booleanField(value, 'canUpdate');
  const canDelete = booleanField(value, 'canDelete');

  const parsed = libraryItemSummarySchema.safeParse({
    kind,
    id,
    name: name.value,
    nameTruncated: name.truncated,
    description: description.value,
    descriptionTruncated: description.truncated,
    createdAt,
    updatedAt,
    shareScope,
    owner,
    creatorUserId,
    canUpdate,
    canDelete,
  });
  return parsed.success ? parsed.data : null;
}

function contentOf(kind: LibraryKind, value: unknown): string | null {
  if (!isRecord(value)) return null;
  switch (kind) {
    case 'skill':
      return stringField(value, 'rawSkill');
    case 'agent':
      return jsonContent(value.agent);
    case 'pipeline':
      // This is the bounded raw definition preview only. Package manifests,
      // package downloads, and distributionMode are deliberately not exposed,
      // so package-client version negotiation is not applicable here.
      return stringField(value, 'rawPipeline');
    case 'plugin':
      return jsonContent(value.ref);
    case 'collection':
      return stringField(value, 'rawCollection');
    case 'automation':
      return jsonContent(value.automation);
  }
}

function jsonContent(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    const result = JSON.stringify(value);
    return typeof result === 'string' ? result : null;
  } catch {
    return null;
  }
}

function detailOf(kind: LibraryKind, value: unknown): LibraryItemDetail | null {
  const summary = summaryOf(kind, value);
  if (summary === null) return null;
  const fullContent = contentOf(kind, value);
  const content = bounded(fullContent, 4000);
  const parsed = libraryItemDetailSchema.safeParse({
    ...summary,
    content: content.value,
    contentTruncated: content.truncated,
    omittedFields: [
      'package metadata',
      'public share metadata',
      'saved-copy metadata',
      'nested custom skill details',
    ],
  });
  return parsed.success ? parsed.data : null;
}

function missing(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('not_found', LIBRARY_ITEM_NOT_FOUND_MESSAGE),
  };
}

function failureFor(error: unknown): ToolError {
  if (isRecord(error) && typeof error.status === 'number') {
    if (error.status === 403 || error.status === 404) {
      return toolError('not_found', LIBRARY_ITEM_NOT_FOUND_MESSAGE);
    }
    if (error.status === 400) {
      return toolError('invalid_argument', 'The library item ID is invalid.');
    }
  }
  return toolError('internal_error', 'The library item could not be loaded.');
}

async function loadByKind(
  kind: LibraryKind,
  id: string,
  apiUser: Awaited<ReturnType<typeof libraryApiUser>>,
): Promise<unknown> {
  switch (kind) {
    case 'skill':
      return getSharedSkill(apiUser, id);
    case 'agent':
      return getSharedAgent(apiUser, id);
    case 'pipeline':
      return getPipelineDetail(apiUser, id);
    case 'plugin':
      return getSharedPluginDetail(apiUser, id);
    case 'collection':
      return getSharedCollection(apiUser, id);
    case 'automation':
      return getSharedAutomation(apiUser, id);
  }
}

/**
 * Reads one item through the existing per-kind service and then applies live
 * connection organization policy. The returned owner and creator identifiers
 * are external UUIDs only, for use by the write adapters.
 */
export async function readLibraryItem(
  kind: LibraryKind,
  id: string,
  context: ServerAuthorizedToolContext,
): Promise<ReadLibraryItemResult> {
  if (!canonicalUuidSchema.safeParse(id).success) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'The library item ID is invalid.'),
    };
  }

  try {
    const apiUser = await libraryApiUser(context);
    if (kind === 'agent') {
      const capabilityError = await requireAgentCapability(
        context,
        'read',
        apiUser,
      );
      if (capabilityError !== null)
        return { ok: false, error: capabilityError };
    }

    const loaded = await loadByKind(kind, id, apiUser);
    const item = detailOf(kind, loaded);
    if (item === null) {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The library item did not match its safe output schema.',
        ),
      };
    }

    if (
      item.owner.organizationId !== null &&
      (await organizationOwnerFilter(
        context,
        'read',
      )(item.owner.organizationId)) === null
    ) {
      return missing();
    }

    return {
      ok: true,
      item,
      owner: item.owner,
      creatorUserId: item.creatorUserId,
    };
  } catch (error) {
    // A stale or unavailable connection identity must not fall through to an
    // unguarded service call. Resource authorization failures are uniform.
    if (
      isRecord(error) &&
      error.message === 'The MCP user is no longer eligible for library access.'
    ) {
      return missing();
    }
    return { ok: false, error: failureFor(error) };
  }
}

export type LibraryServicePage = {
  items: LibraryItemSummary[];
  nextCursor: string | null;
};

/** One existing-service page, projected to safe records and owner-filtered. */
export async function listLibraryServicePage(
  kind: LibraryKind,
  context: ServerAuthorizedToolContext,
  apiUser: Awaited<ReturnType<typeof libraryApiUser>>,
  options: {
    limit: number;
    cursor?: string;
    canReadOwner?: ReturnType<typeof organizationOwnerFilter>;
  },
): Promise<LibraryServicePage> {
  const params = new URLSearchParams({ limit: String(options.limit) });
  if (options.cursor !== undefined) params.set('cursor', options.cursor);

  let rawItems: unknown[];
  let serviceNextCursor: string | null = null;
  switch (kind) {
    case 'skill': {
      const page = await listSharedSkills(apiUser, params);
      rawItems = page.skills;
      serviceNextCursor = page.nextCursor ?? null;
      break;
    }
    case 'agent': {
      const page = await listSharedAgents(apiUser, params);
      rawItems = page.agents;
      serviceNextCursor = page.nextCursor ?? null;
      break;
    }
    case 'pipeline': {
      const page = await listPipelines(apiUser, params);
      rawItems = page.data;
      serviceNextCursor = page.nextCursor ?? null;
      break;
    }
    case 'plugin': {
      rawItems = await listSharedPlugins(apiUser);
      break;
    }
    case 'collection': {
      const page = await listSharedCollections(apiUser, params);
      rawItems = page.collections;
      serviceNextCursor = page.nextCursor ?? null;
      break;
    }
    case 'automation': {
      const page = await listSharedAutomations(apiUser, params);
      rawItems = page.automations;
      serviceNextCursor = page.nextCursor ?? null;
      break;
    }
  }

  const items: LibraryItemSummary[] = [];
  const canReadOwner =
    options.canReadOwner ?? organizationOwnerFilter(context, 'read');
  for (const rawItem of rawItems) {
    const item = summaryOf(kind, rawItem);
    if (item === null) {
      throw new Error('A library service returned an invalid summary.');
    }
    if (
      item.owner.organizationId !== null &&
      (await canReadOwner(item.owner.organizationId)) === null
    ) {
      continue;
    }
    items.push(item);
  }

  return { items, nextCursor: serviceNextCursor };
}

export const libraryCursorPayloadSchema = z.union([
  z.strictObject({ serviceCursor: z.string().min(1).max(512) }),
  z.strictObject({ pluginOffset: z.number().int().nonnegative() }),
]);
