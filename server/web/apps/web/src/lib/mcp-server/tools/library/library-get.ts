import { z } from 'zod';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError } from '../../tool-errors';
import { canonicalUuidSchema } from '../org/common';
import { libraryKindSchema } from './common';
import { libraryItemDetailSchema, readLibraryItem } from './read-adapter';

const inputSchema = z.strictObject({
  kind: libraryKindSchema,
  id: canonicalUuidSchema,
});

const outputSchema = z.strictObject({
  item: libraryItemDetailSchema,
});

type LibraryGetOutput = z.infer<typeof outputSchema>;

/** Reads one library item through its existing service and current policy. */
export const libraryGet = defineTool({
  name: 'library_get',
  server: 'account',
  title: 'Read a library item',
  description:
    'Reads one currently visible library item by kind and external ID. Definition content is capped at 4,000 characters and explicitly marked when truncated; package, public-share, and nested details are omitted.',
  group: 'library',
  access: 'read',
  requiredScope: 'library:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/library/reads.test.ts',
    testCase: 'lists and reads %s through the existing services',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<LibraryGetOutput>> => {
    try {
      const result = await readLibraryItem(input.kind, input.id, context);
      if (!result.ok) return result;
      return {
        ok: true,
        output: { item: result.item },
        text: 'Loaded one library item. Definition content is limited to 4,000 characters; package metadata, public-share details, saved-copy metadata, and nested custom skills are omitted.',
      };
    } catch {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The library item could not be loaded.',
        ),
      };
    }
  },
});
