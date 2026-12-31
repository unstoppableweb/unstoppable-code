import { useCallback, useState } from 'react';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import {
  describePromptMentionProblem,
  mentionsUnreadPrompt,
} from '@/lib/promptMentionExpansion';

interface TabPromptMentionProblem {
  tabId: string | undefined;
  message: string;
  absolutePath: string | undefined;
}

export interface PromptMentionProblemState {
  message: string | null;
  report: (error: unknown) => Promise<never>;
  clear: () => void;
  noteDraftChange: (
    draftTabId: string | undefined,
    readFileReferences: () => readonly SerializedFileReference[],
  ) => void;
}

export function usePromptMentionProblem(
  tabId: string | undefined,
  fileReferences: readonly SerializedFileReference[],
): PromptMentionProblemState {
  const [problem, setProblem] = useState<TabPromptMentionProblem | null>(null);
  const report = useCallback(
    async (error: unknown): Promise<never> => {
      const { message, retryable, absolutePath } =
        await describePromptMentionProblem(error);
      setProblem({
        tabId,
        message: retryable ? `${message} Try again in a moment.` : message,
        absolutePath,
      });
      throw error;
    },
    [tabId],
  );
  const clear = useCallback((): void => setProblem(null), []);
  const noteDraftChange = useCallback<
    PromptMentionProblemState['noteDraftChange']
  >((draftTabId, readFileReferences): void => {
    setProblem((current) =>
      current === null ||
      current.tabId !== draftTabId ||
      mentionsUnreadPrompt(readFileReferences(), current.absolutePath)
        ? current
        : null,
    );
  }, []);
  const shown =
    problem !== null &&
    problem.tabId === tabId &&
    mentionsUnreadPrompt(fileReferences, problem.absolutePath);
  return {
    message: shown ? problem.message : null,
    report,
    clear,
    noteDraftChange,
  };
}
