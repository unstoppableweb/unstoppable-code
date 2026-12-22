import {
  createWorkerGitRepositoryCreationHandlers,
  type WorkerGitRepositoryCreationHandlers,
} from '@canopy/core-runtime/node/git';
import { consumeRepositoryCreationBinding } from './worker-git-repository-creation-binding';
import { sendRepositoryCreation } from './daemon-git-provisioning-route';

export function createWorkerGitRepositoryCreationAdapter(): WorkerGitRepositoryCreationHandlers {
  return createWorkerGitRepositoryCreationHandlers({
    consume(id, operation) {
      const staged = consumeRepositoryCreationBinding(id, operation);
      return () => sendRepositoryCreation(id, staged);
    },
  });
}
