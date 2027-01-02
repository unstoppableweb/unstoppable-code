import { installCodeReviewPersistencePorts } from '@canopy/core-runtime/node/review/persistence';
import { getCodeReviewStateFilePath } from './paths';
import { resolveWorktreeCwd } from './resolve-worktree';
import { logMainProcessWarn } from './main-process-logging';
import './code-review-deletion-fence';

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
  reevaluateReviewAnchors,
  removeCodeReviewDiagramArtifact,
  saveCodeReviewComments,
  setCodeReviewArmed,
  setCodeReviewArtifact,
  skippedCommentThreadsField,
} from '@canopy/core-runtime/node/review/persistence';
