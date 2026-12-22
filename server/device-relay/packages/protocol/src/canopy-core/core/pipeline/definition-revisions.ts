/**
 * Revision 2 of a keyed create, edit or copy (protocol rule 5): the core
 * raises its owner-keyed `beforeCommit` effect for each of them, so the
 * owner records a marked write's owner, and marks an agent's write pending,
 * before it commits. Its params and results are revision 1's. A caller
 * routes a marked write only to a core that advertises it.
 */
export const CORE_PIPELINE_DEFINITION_OWNER_KEYED_REVISION = 2;

/**
 * Revision 3 of a keyed upsert (CAN-7524 with CAN-8244): revision 2 plus the
 * owner-only `ownerReceipt` param; results unchanged. Sent only where advertised.
 */
export const CORE_PIPELINE_DEFINITION_OWNER_RECEIPT_REVISION = 3;

/** Revision 2 of the import: the same owner-only `ownerReceipt` param. */
export const CORE_PIPELINE_DEFINITION_IMPORT_OWNER_RECEIPT_REVISION = 2;

/**
 * Revision 3 of an import (protocol rule 5, CAN-7524): revision 2 plus the
 * owner's `prepared` remote revision, so the daemon installs a remote only
 * the app can read. The app sends a prepared import only to a core that
 * advertises it, and stages nothing for one that doesn't.
 */
export const CORE_PIPELINE_DEFINITION_PREPARED_IMPORT_REVISION = 3;

/**
 * Revision 2 of a delete (protocol rule 5, CAN-7524): the core accepts an
 * `unlisted` delete, so the install journal's rollback removes a document
 * no index lists on the daemon. The app sends one only to a core that
 * advertises it; a plain delete still goes to a revision-1 core.
 */
export const CORE_PIPELINE_DEFINITION_UNLISTED_DELETE_REVISION = 2;

/** Revision 2 accepts a field projection on owner metadata reads (CAN-9910). */
export const CORE_PIPELINE_DEFINITION_METADATA_PROJECTION_REVISION = 2;

/** The revisions a definitions module advertises on its manifest. */
export const CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.pipeline.definition.metadata.read':
    CORE_PIPELINE_DEFINITION_METADATA_PROJECTION_REVISION,
  'core.pipeline.definition.upsert':
    CORE_PIPELINE_DEFINITION_OWNER_RECEIPT_REVISION,
  'core.pipeline.definition.duplicate':
    CORE_PIPELINE_DEFINITION_OWNER_KEYED_REVISION,
  'core.pipeline.definition.import':
    CORE_PIPELINE_DEFINITION_PREPARED_IMPORT_REVISION,
  'core.pipeline.definition.delete':
    CORE_PIPELINE_DEFINITION_UNLISTED_DELETE_REVISION,
};
