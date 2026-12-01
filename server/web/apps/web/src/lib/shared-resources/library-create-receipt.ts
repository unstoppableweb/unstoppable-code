import type { Prisma } from '../../../generated/client';

export type LibraryCreateOptions = {
  onCommit?: (
    tx: Prisma.TransactionClient,
    resource: {
      kind:
        | 'library_skill'
        | 'library_agent'
        | 'library_pipeline'
        | 'library_plugin'
        | 'library_collection'
        | 'library_automation';
      externalId: string;
    },
  ) => Promise<void>;
};

/**
 * The owner a caller authorized before an update, as the service's detail
 * serializer reports it. Under the row lock the update keeps the stored
 * owner and is refused as not found when that owner is no longer this one.
 */
export type LibraryExpectedOwner = {
  type: 'user' | 'team' | 'organization';
  id: string;
};

export type LibraryUpdateOptions = {
  expectedOwner?: LibraryExpectedOwner;
  /** The update is refused when the locked row has a package link. */
  expectNoPackage?: boolean;
};

export type LibraryDeleteOptions = {
  expectedOwner?: LibraryExpectedOwner;
};

export const LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE =
  'This item has supporting files. Update it where its files can be kept.';
