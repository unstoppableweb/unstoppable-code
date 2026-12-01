'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createRemoteControlWorktreeArchiveRefusals,
  type RemoteControlWorktreeArchiveAnswers,
  type RemoteControlWorktreeArchiveTarget,
} from '@/lib/remote-control/worktree-archive-refusals';

export type { RemoteControlWorktreeArchiveTarget } from '@/lib/remote-control/worktree-archive-refusals';

/**
 * CAN-5336: feeds the shell's streamed answers to the Portal's single-row
 * removal tracker (`src/lib/remote-control/worktree-archive-refusals.ts`) and returns
 * its `track`.
 */
export function useRemoteControlWorktreeArchiveRefusals(
  answers: RemoteControlWorktreeArchiveAnswers,
): (commandId: string, target: RemoteControlWorktreeArchiveTarget) => void {
  const [refusals] = useState(createRemoteControlWorktreeArchiveRefusals);
  const latestRef = useRef(answers);
  const {
    completedCommandIds,
    completedCommandResults,
    failedCommandErrors,
    notify,
  } = answers;

  useEffect(() => {
    latestRef.current = {
      completedCommandIds,
      completedCommandResults,
      failedCommandErrors,
      notify,
    };
    refusals.settle(latestRef.current);
  }, [
    completedCommandIds,
    completedCommandResults,
    failedCommandErrors,
    notify,
    refusals,
  ]);

  return useCallback(
    (commandId, target) => {
      refusals.track(commandId, target, latestRef.current);
    },
    [refusals],
  );
}
