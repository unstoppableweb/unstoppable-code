import { installCodeReviewDeletionFencePorts } from '@canopy/core-runtime/node/review/deletion-fence';
import { withCodeReviewStorageIdentity } from './paths';
import {
  noteCodeReviewNamespaceEffect,
  waitForCodeReviewNamespaceQualification,
} from './code-review-storage-admission';

installCodeReviewDeletionFencePorts({
  withStorageIdentity: (operation) => withCodeReviewStorageIdentity(operation),
  waitForQualification: () => waitForCodeReviewNamespaceQualification(),
  noteEffect: (effect) => noteCodeReviewNamespaceEffect(effect),
});

export {
  drainCodeReviewTasks,
  isCodeReviewScopeStopped,
  releaseCodeReviewTasks,
  runCodeReviewTask,
} from '@canopy/core-runtime/node/review/deletion-fence';
