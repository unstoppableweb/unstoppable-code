import { z } from 'zod';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CanopyErrorKindSchema } from '../../errors';
import { CoreWorkspaceContextSelectionSchema } from '../workspace/context';
import { CatalogSharedCollectionIdSchema } from './collection-entries';
import {
  CATALOG_COLLECTION_STORE_GRANT,
  CatalogCollectionStoreIdSchema,
} from './collection-store';

// Only the daemon supplies the verified snapshot. The desktop can acknowledge
// a waiting request but cannot choose an alias, owner or revision in its reply.
const correlation = { requestId: z.uuid(), revision: z.uuid() };
const binding = z.strictObject({
  localId: CatalogCollectionStoreIdSchema,
  remoteId: CatalogSharedCollectionIdSchema,
  accountId: z.string().trim().min(1).max(512).nullable(),
  ownerContext: CoreWorkspaceContextSelectionSchema,
  context: CoreWorkspaceContextSelectionSchema,
  shareScope: z.enum(['private', 'team', 'organization']),
  fromPublicShare: z.boolean(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CollectionReceiptBinding = z.output<typeof binding>;
const skillBinding = binding
  .omit({ localId: true, fromPublicShare: true })
  .extend({
    accountId: z.string().min(1).max(512),
    folders: z
      .array(
        z.strictObject({
          localId: z
            .string()
            .max(266)
            .regex(/^custom:app\/[^.\/\\][^\/\\]*$/),
          hash: binding.shape.hash,
          role: z.enum(['primary', 'dependency']),
        }),
      )
      .min(1)
      .max(1024),
    sharedByName: z.string().max(512).optional(),
    ownerName: z.string().max(512).optional(),
    teamName: z.string().max(512).optional(),
  });
export type SkillReceiptBinding = z.output<typeof skillBinding>;
const item = z.strictObject({
  // Only an acknowledged bind can advance to publication. A lost bind
  // therefore leaves an invisible reservation that recovery discards.
  skill: z
    .discriminatedUnion('phase', [
      z.strictObject({ phase: z.literal('bind'), origin: skillBinding }),
      z.strictObject({ phase: z.literal('publish') }),
      z.strictObject({ phase: z.literal('rollback') }),
    ])
    .optional(),
  ...correlation,
  deadlineAtMs: z.int().positive(),
  // A null binding closes the reservation. Main determines the outcome
  // from the actual durable revision, never from a caller's success bit.
  binding: binding.nullable(),
});
export type CollectionReceiptRequest = z.output<typeof item>;
const host = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
  error: z.strictObject({
    kind: CanopyErrorKindSchema,
    message: z.literal('Collection receipt unavailable'),
    retry: z.strictObject({ kind: z.literal('never') }),
  }),
} as const;
const _meta = z
  .strictObject({
    deadlineAt: z.iso.datetime({ offset: true }).max(64).optional(),
  })
  .optional();
export const CORE_CATALOG_COLLECTION_RECEIPT_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.collection.receipt.requests': defineCanopyStream({
      ...host,
      version: 2,
      idempotency: 'inherent',
      params: z.strictObject({ cursor: z.null().optional(), _meta }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item,
      end: CanopyStreamEndSchema.extend({ error: host.error.nullable() }),
    }),
  });
export const CORE_CATALOG_COLLECTION_RECEIPT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.collection.receipt.respond': defineCanopyInstruction({
      ...host,
      idempotency: 'none',
      params: z.strictObject({ ...correlation, ok: z.boolean(), _meta }),
      result: z.strictObject({}),
    }),
  });
