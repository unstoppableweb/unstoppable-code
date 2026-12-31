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

export type LibraryExpectedOwner = {
  type: 'user' | 'team' | 'organization';
  id: string;
};

export type LibraryUpdateOptions = {
  expectedOwner?: LibraryExpectedOwner;
  expectNoPackage?: boolean;
};

export type LibraryDeleteOptions = {
  expectedOwner?: LibraryExpectedOwner;
};

export const LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE =
  'This item has supporting files. Update it where its files can be kept.';
