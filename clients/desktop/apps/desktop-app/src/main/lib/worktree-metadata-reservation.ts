// Moved to core-runtime (CAN-10304); one lock per process, so desktop main's
// creates and source applies keep sharing it through this re-export.
export {
  claimWorktreeMetadataDirectory,
  ensureWorktreeMetadataDirectory,
  removeEmptyWorktreeMetadataDirectory,
  type WorktreeMetadataIdentity,
} from '@canopy/core-runtime/node/worktree/worktree-metadata-reservation';
