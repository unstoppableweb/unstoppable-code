import type { SerializedFileReference } from '@canopy/ui-rich/types';

/** Drafts of carrying composers, by `draftCarryKey`; never stored. */
export const carriedComposerDrafts = new Map<
  string,
  { readonly text: string; readonly fileReferences: SerializedFileReference[] }
>();
