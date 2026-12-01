import { createTwoFilesPatch } from 'diff';
import { hashRawCollection } from '@/lib/collections/collection-parser';

export function buildCollectionDiffPatch(args: {
  oldRawCollection: string;
  newRawCollection: string;
}): string {
  if (args.oldRawCollection === args.newRawCollection) {
    return '';
  }

  return createTwoFilesPatch(
    'old-collection.json',
    'new-collection.json',
    args.oldRawCollection,
    args.newRawCollection,
    '',
    '',
  );
}

export function buildCollectionRevisionCreateData(args: {
  collectionId: number;
  savedByUser: { id: number };
  action: 'CREATE' | 'UPDATE';
  oldRawCollection: string | null;
  newRawCollection: string;
}) {
  return {
    collectionId: args.collectionId,
    savedByUserId: args.savedByUser.id,
    action: args.action,
    diffPatch:
      args.oldRawCollection == null
        ? null
        : buildCollectionDiffPatch({
            oldRawCollection: args.oldRawCollection,
            newRawCollection: args.newRawCollection,
          }),
    oldRawCollectionHash:
      args.oldRawCollection == null
        ? null
        : hashRawCollection(args.oldRawCollection),
    newRawCollectionHash: hashRawCollection(args.newRawCollection),
  };
}
