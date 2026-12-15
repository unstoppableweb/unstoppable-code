import { canopyUnavailableError } from '@canopy/core-runtime/runtime/errors';
import type { DesktopCanopyDispatcher } from './desktop-runtime';

export type WorkerGitLocalMutationDispatcher = Pick<
  DesktopCanopyDispatcher,
  'instruction'
>;
let activeLocalGitDispatcher: DesktopCanopyDispatcher | null = null;

/** Composition owns admission; an older runtime cannot clear a newer one. */
export function registerLocalGitMutationDispatcher(
  dispatcher: DesktopCanopyDispatcher,
): () => void {
  activeLocalGitDispatcher = dispatcher;
  return (): void => {
    if (activeLocalGitDispatcher === dispatcher)
      activeLocalGitDispatcher = null;
  };
}

/** The registered desktop dispatcher, or an unavailable error. */
export function activeLocalGitMutationDispatcher(): WorkerGitLocalMutationDispatcher {
  if (activeLocalGitDispatcher?.state !== 'accepting')
    throw canopyUnavailableError(
      'The desktop Git mutation runtime is unavailable.',
    );
  return activeLocalGitDispatcher;
}
