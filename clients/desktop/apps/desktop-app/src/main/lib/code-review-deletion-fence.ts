import { installCodeReviewDeletionFencePorts } from '@canopy/core-runtime/node/review/deletion-fence';
import { withCodeReviewStorageIdentity } from './paths';
import {
  noteCodeReviewNamespaceEffect,
  waitForCodeReviewNamespaceQualification,
} from './code-review-storage-admission';

// The fence lives in core-runtime (CAN-9910 C1); main hosts it unchanged.
installCodeReviewDeletionFencePorts({
  withStorageIdentity: (operation) => withCodeReviewStorageIdentity(operation),
  waitForQualification: () => waitForCodeReviewNamespaceQualification(),
  noteEffect: (effect) => noteCodeReviewNamespaceEffect(effect),
});

export {
  __testing,
  drainCodeReviewTasks,
  isCodeReviewScopeStopped,
  releaseCodeReviewTasks,
  runCodeReviewTask,
} from '@canopy/core-runtime/node/review/deletion-fence';
