import { createHeapGuard } from '@canopy/core-runtime/node/heap-guard/heap-guard';
import type { HeapGuard } from '@canopy/core-runtime/node/heap-guard';
import { dropGitHubPullRequestReadCache } from '@canopy/desktop-shared/node/github/github-pr-read-model';
import { dropGitHubMergeQueueReadCache } from '@canopy/desktop-shared/node/github/merge-queue-read-model';
import { dropPullRequestListingCache } from './github-pr-listing';
import { dropGitHubRepoListCache } from './github-repo-listing';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';

let activeGuard: HeapGuard | undefined;

/** Start once after app readiness; hooks only drop recomputable caches. */
export function startHeapGuard(): void {
  if (activeGuard) return;
  activeGuard = createHeapGuard({
    host: 'electron-main',
    logger: {
      info(message, details): void {
        logMainProcessInfo(`[heap-guard] ${message}`, details);
      },
      warn(message, details): void {
        logMainProcessWarn(`[heap-guard] ${message}`, details);
      },
    },
    initialHooks: [
      {
        id: 'main:github-pr-listing',
        priority: 'low',
        order: 10,
        shed: dropPullRequestListingCache,
      },
      {
        id: 'main:github-repo-listing',
        priority: 'low',
        order: 20,
        shed: dropGitHubRepoListCache,
      },
      {
        id: 'main:github-pr-read-model',
        priority: 'low',
        order: 30,
        shed: dropGitHubPullRequestReadCache,
      },
      {
        id: 'main:github-merge-queue-read-model',
        priority: 'low',
        order: 40,
        shed: dropGitHubMergeQueueReadCache,
      },
    ],
  });
  activeGuard.start();
}
