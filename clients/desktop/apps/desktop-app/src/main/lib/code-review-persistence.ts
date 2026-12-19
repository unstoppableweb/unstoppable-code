import { installCodeReviewPersistencePorts } from '@canopy/core-runtime/node/review/persistence';
import { getCodeReviewStateFilePath } from './paths';
import { resolveWorktreeCwd } from './resolve-worktree';
import { logMainProcessWarn } from './main-process-logging';
// Installs the deletion fence's host before any review mutation runs.
import './code-review-deletion-fence';

// Persistence lives in core-runtime (CAN-9910 C1); main hosts it unchanged
// and stays the only writer of code_review_state.
installCodeReviewPersistencePorts({
  statePath: (projectId, worktreeId) =>
    getCodeReviewStateFilePath(projectId, worktreeId),
  repoRoot: (projectId, worktreeId, repoId) =>
    resolveWorktreeCwd(projectId, worktreeId, repoId),
  warn: (message, context) => logMainProcessWarn(message, context),
});

export {
  appendReviewCommentReply,
  CodeReviewStateAdmissionError,
  readCodeReviewState,
  readCodeReviewStateProjection,
  readReviewCommentThread,
  reevaluateReviewAnchors,
  removeCodeReviewDiagramArtifact,
  saveCodeReviewComments,
  setCodeReviewArmed,
  setCodeReviewArtifact,
  skippedCommentThreadsField,
  type AnyCodeReviewArtifact,
  type AppendReviewCommentReplyRequest,
  type AppendReviewCommentReplyResult,
  type ReadReviewCommentThreadResult,
} from '@canopy/core-runtime/node/review/persistence';
