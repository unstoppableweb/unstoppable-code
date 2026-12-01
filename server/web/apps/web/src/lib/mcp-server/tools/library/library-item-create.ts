import { z } from 'zod';
import { createSharedSkill } from '@/lib/skills/skill-service';
import { createSharedAgent } from '@/lib/agents/agent-service';
import { createPipeline } from '@/lib/pipelines/pipeline-service';
import { createSharedPlugin } from '@/lib/plugins/shared-plugin-service';
import { createSharedCollection } from '@/lib/collections/collection-service';
import { createSharedAutomation } from '@/lib/automations/automation-service';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  readToolReceipt,
  runWithToolReceipt,
  ToolReceiptSettledError,
  type ToolReceiptResource,
} from '../../tool-receipts';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
} from '../../tool-errors';
import {
  libraryApiUser,
  libraryKindSchema,
  requireAgentCapability,
} from './common';
import {
  canonicalUuidSchema,
  ORGANIZATION_TARGET_RESOLVER,
  idempotencyKeySchema,
} from '../org/common';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  libraryItemName,
  libraryItemTarget,
  libraryKindResource,
  libraryOwnerTargetSchema,
  libraryCreateRequestBody,
  libraryWriteContentFields,
  parseLibraryServiceContent,
  resolveLibraryExistingOwner,
  resolveLibraryCreateOwner,
  libraryWriteError,
  collectionSkillReferenceError,
} from './write-common';
import type { LibraryKind } from './common';
import { readLibraryItem } from './read-adapter';

const inputSchema = z.strictObject({
  kind: libraryKindSchema,
  owner: libraryOwnerTargetSchema,
  idempotencyKey: idempotencyKeySchema,
  ...libraryWriteContentFields,
});
const outputSchema = z.strictObject({
  kind: libraryKindSchema,
  id: canonicalUuidSchema,
});
type CreateInput = z.infer<typeof inputSchema>;
type LibraryCreateOutput = z.infer<typeof outputSchema>;

async function writeUser(
  input: CreateInput,
  context: ServerAuthorizedToolContext,
): Promise<
  | { ok: true; user: Awaited<ReturnType<typeof libraryApiUser>> }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  try {
    const user = await libraryApiUser(context);
    if (input.kind === 'agent') {
      const error = await requireAgentCapability(context, 'write', user);
      if (error !== null) return { ok: false, error };
    }
    return { ok: true, user };
  } catch {
    return {
      ok: false,
      error: toolError('not_found', 'The library item was not found.'),
    };
  }
}

async function prepareCreate(
  input: CreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const authorized = await writeUser(input, context);
  if (!authorized.ok) return authorized;
  const content = parseLibraryServiceContent(input.kind, input);
  if (content === null) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'The library item content is invalid.',
      ),
    };
  }
  const owner = await resolveLibraryCreateOwner(context, input.owner);
  if (!owner.ok) return owner;
  return {
    ok: true,
    resolvedTargets: [
      ...owner.resolvedTargets,
      libraryItemTarget(libraryItemName(input.kind, input)),
    ],
  };
}

function createOutcome(
  id: string,
  kind: LibraryKind,
): ToolServiceOutcome<LibraryCreateOutput> {
  return {
    ok: true,
    output: { kind, id },
    text: `Created one ${kind} library item.`,
  };
}

async function rebuildCreate(
  kind: LibraryKind,
  resource: ToolReceiptResource,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<LibraryCreateOutput>> {
  if (
    resource.kind !== libraryKindResource(kind) ||
    !canonicalUuidSchema.safeParse(resource.externalId).success
  ) {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The created library item could not be loaded.',
      ),
    };
  }
  const current = await readLibraryItem(kind, resource.externalId, context);
  if (!current.ok) return current;
  const owner = await resolveLibraryExistingOwner(context, current.owner);
  if (!owner.ok) return owner;
  return createOutcome(resource.externalId, kind);
}

/** Creates one library item under an explicit owner, with keyed replay protection. */
export const libraryItemCreate = defineTool({
  name: 'library_item_create',
  server: 'account',
  title: 'Create a library item',
  description:
    'Creates a skill, agent, pipeline, plugin, collection, or automation. Choose a private user, organization, or team owner explicitly; content fields cannot set sharing scope or organization ownership.',
  group: 'library',
  access: 'write',
  requiredScope: 'library:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Create {library_item}',
    effects: [
      'Adds one new library item to the explicitly selected private, organization, or team library.',
      'Organization and team ownership requires live write access and the Teams capability.',
    ],
    targetResolvers: [
      {
        ...ORGANIZATION_TARGET_RESOLVER,
        argument: 'owner.organizationId',
      },
      {
        argument: 'owner.teamId',
        resourceKind: 'team',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/library/writes.test.ts',
    testCase:
      'creates %s through its existing service and commits a real receipt',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  prepare: prepareCreate,
  reconcile: async (
    input: CreateInput,
    context: ServerAuthorizedToolContext,
  ) => {
    const authorized = await writeUser(input, context);
    if (!authorized.ok) return toolErrorResult(authorized.error);
    const content = parseLibraryServiceContent(input.kind, input);
    if (content === null) {
      return toolErrorResult(
        toolError('invalid_argument', 'The library item content is invalid.'),
      );
    }
    const owner = await resolveLibraryCreateOwner(context, input.owner);
    if (!owner.ok) return toolErrorResult(owner.error);
    try {
      const resource = await readToolReceipt(
        context,
        'library_item_create',
        input.idempotencyKey,
        input,
      );
      if (resource === null) return null;
      const rebuilt = await rebuildCreate(input.kind, resource, context);
      return rebuilt.ok
        ? toolSuccessResult(rebuilt.output, rebuilt.text)
        : toolErrorResult(rebuilt.error);
    } catch {
      return toolErrorResult(
        toolError(
          'internal_error',
          'The created library item could not be loaded.',
        ),
      );
    }
  },
  run: async (
    input: CreateInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<LibraryCreateOutput>> => {
    const authorized = await writeUser(input, context);
    if (!authorized.ok) return authorized;
    const content = parseLibraryServiceContent(input.kind, input);
    if (content === null) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'The library item content is invalid.',
        ),
      };
    }
    const owner = await resolveLibraryCreateOwner(context, input.owner);
    if (!owner.ok) return owner;
    if (content.kind === 'collection') {
      const referenceError = await collectionSkillReferenceError(
        context,
        content.rawCollection,
      );
      if (referenceError !== null) return { ok: false, error: referenceError };
    }

    try {
      return await runWithToolReceipt(
        context,
        {
          toolName: 'library_item_create',
          key: input.idempotencyKey,
          arguments: input,
        },
        async (onCommit) => {
          let createdId: string | undefined;
          const options = {
            onCommit: async (
              tx: Parameters<typeof onCommit>[0],
              resource: ToolReceiptResource,
            ) => {
              if (resource.kind !== libraryKindResource(input.kind)) {
                throw new Error(
                  'The service returned a mismatched library kind.',
                );
              }
              createdId = resource.externalId;
              await onCommit(tx, resource);
            },
          };
          const body = libraryCreateRequestBody(content, owner.owner);
          try {
            switch (input.kind) {
              case 'skill':
                // MCP creates carry no package, so an identical existing
                // skill keeps its supporting files.
                await createSharedSkill(authorized.user, body, {
                  ...options,
                  keepExistingPackage: true,
                });
                break;
              case 'agent':
                await createSharedAgent(authorized.user, body, options);
                break;
              case 'pipeline':
                await createPipeline(authorized.user, body, options);
                break;
              case 'plugin': {
                const { created } = await createSharedPlugin(
                  authorized.user,
                  body,
                  options,
                );
                // The service reuses the person's plugin with the same
                // reference without applying the requested owner.
                if (!created) {
                  return {
                    ok: false,
                    error: toolError(
                      'failed_precondition',
                      'You already have a plugin with this reference. Update that plugin instead.',
                    ),
                  };
                }
                break;
              }
              case 'collection':
                await createSharedCollection(authorized.user, body, options);
                break;
              case 'automation':
                await createSharedAutomation(
                  authorized.user,
                  body,
                  'standard',
                  options,
                );
                break;
            }
          } catch (error) {
            if (error instanceof ToolReceiptSettledError) throw error;
            return { ok: false, error: libraryWriteError(error) };
          }
          if (createdId === undefined) {
            return {
              ok: false,
              error: toolError(
                'internal_error',
                'The created library item could not be loaded.',
              ),
            };
          }
          return createOutcome(createdId, input.kind);
        },
        async (resource) => rebuildCreate(input.kind, resource, context),
      );
    } catch (error) {
      if (error instanceof ToolReceiptSettledError) throw error;
      return { ok: false, error: libraryWriteError(error) };
    }
  },
});
