import type { SerializedFileReference } from '@canopy/ui-rich/types';
import {
  expandPromptMentionsWithReader,
  isPromptMentionReference,
} from '@canopy/desktop-shared/lib/prompt-mention-expansion';

export interface PromptMentionProblem {
  message: string;
  retryable: boolean;
  absolutePath: string | undefined;
}

class UnreadPromptMentionError extends Error {
  readonly absolutePath: string;
  readonly reason: unknown;

  constructor(absolutePath: string, reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = 'UnreadPromptMentionError';
    this.absolutePath = absolutePath;
    this.reason = reason;
  }
}

export function mentionsUnreadPrompt(
  fileReferences: readonly SerializedFileReference[],
  absolutePath: string | undefined,
): boolean {
  return fileReferences.some(
    (reference) =>
      isPromptMentionReference(reference) &&
      (absolutePath === undefined || reference.absolutePath === absolutePath),
  );
}

export async function describePromptMentionProblem(
  thrown: unknown,
): Promise<PromptMentionProblem> {
  const unread = thrown instanceof UnreadPromptMentionError;
  const error = unread ? thrown.reason : thrown;
  const absolutePath = unread ? thrown.absolutePath : undefined;
  const failure = await import('@/lib/ipc-operation-failure').then(
    ({ resolveIpcOperationFailure }) => resolveIpcOperationFailure(error),
    () => undefined,
  );
  if (failure?.status === 'unavailable')
    return {
      message:
        "Couldn't load the prompt you mentioned because the background service is unavailable.",
      retryable: true,
      absolutePath,
    };
  if (failure?.retry.kind === 'same_request')
    return {
      message: "Couldn't load the prompt you mentioned.",
      retryable: true,
      absolutePath,
    };
  return {
    message:
      "Couldn't load the prompt you mentioned. Remove it or choose it again, then send your message.",
    retryable: false,
    absolutePath,
  };
}

export interface ExpandedPromptMentions {
  text: string;
  fileReferences: SerializedFileReference[];
}

export function mergePromptAwareFileReferences<
  T extends SerializedFileReference,
>(editorFileReferences: readonly T[], extraFileReferences: readonly T[]): T[] {
  const mergedNonPrompt = new Map<string, T>();
  const promptReferences: T[] = [];

  for (const reference of extraFileReferences) {
    if (isPromptMentionReference(reference)) {
      promptReferences.push(reference);
    } else {
      mergedNonPrompt.set(reference.absolutePath, reference);
    }
  }

  for (const reference of editorFileReferences) {
    if (isPromptMentionReference(reference)) {
      promptReferences.push(reference);
    } else {
      mergedNonPrompt.set(reference.absolutePath, reference);
    }
  }

  const mergedReferences: T[] = Array.from(mergedNonPrompt.values());
  mergedReferences.push(...promptReferences);
  return mergedReferences;
}

export async function expandPromptMentions(
  projectId: string,
  text: string,
  fileReferences: readonly SerializedFileReference[],
): Promise<ExpandedPromptMentions> {
  return expandPromptMentionsWithReader(
    text,
    fileReferences,
    async (absolutePath) => {
      try {
        const response = await window.api.workspaceItems.readPromptByPath({
          projectId,
          absolutePath,
        });
        return response.content;
      } catch (error) {
        throw new UnreadPromptMentionError(absolutePath, error);
      }
    },
  );
}
