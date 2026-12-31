import type { SerializedFileReference } from '@canopy/ui-rich/types';

export const carriedComposerDrafts = new Map<
  string,
  { readonly text: string; readonly fileReferences: SerializedFileReference[] }
>();
