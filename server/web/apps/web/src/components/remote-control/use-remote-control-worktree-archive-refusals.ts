'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createRemoteControlWorktreeArchiveRefusals,
  type RemoteControlWorktreeArchiveAnswers,
  type RemoteControlWorktreeArchiveTarget,
} from '@/lib/remote-control/worktree-archive-refusals';

export type { RemoteControlWorktreeArchiveTarget } from '@/lib/remote-control/worktree-archive-refusals';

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
