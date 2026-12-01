// Caps for shared-run comments (CAN-397), re-exported from the protocol so the
// read include, the write paths, and the route boundary all bound the same way.
// Mirrors `plan-comment-limits.ts`.

export {
  MAX_SHARED_RUN_COMMENT_ANCHOR_MESSAGE_ID_LENGTH,
  MAX_SHARED_RUN_COMMENTS_PER_THREAD,
  MAX_SHARED_RUN_COMMENT_BODY_LENGTH,
  MAX_SHARED_RUN_COMMENT_THREADS,
} from '@canopy/protocol/runs';
