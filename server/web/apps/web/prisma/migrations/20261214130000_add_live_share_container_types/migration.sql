-- Live share (CAN-10166). New container types for live-shared worktrees and
-- Cowork work entries; the retired CODE_WORKTREE and COWORK_WORK_ENTRY values
-- are never reused, because legacy rows may still carry them. Added in their
-- own migration so the next one can use them.
--
-- Rollback: enum values cannot be dropped in place. They stay inert while the
-- `canopy-live-share` flag and the relay's live-share switch are off; a code
-- revert leaves them unused.
ALTER TYPE "SharedContainerType" ADD VALUE 'LIVE_WORKTREE';
ALTER TYPE "SharedContainerType" ADD VALUE 'LIVE_COWORK_ENTRY';
