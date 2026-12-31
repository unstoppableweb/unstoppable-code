import { useCallback, useEffect, useRef, useState } from 'react';

export function standaloneChatArchiveKey(chat: {
  readonly localId: string;
  readonly projectLocalId: string;
  readonly workEntryId?: string;
}): string {
  return chat.workEntryId
    ? `${chat.projectLocalId}\u0000entry\u0000${chat.workEntryId}`
    : `${chat.projectLocalId}\u0000chat\u0000${chat.localId}`;
}

export interface StandaloneChatArchiveController<TChat> {
  readonly error: string | null;
  readonly isPending: (key: string) => boolean;
  readonly archive: (key: string, chat: TChat) => void;
}

export function useStandaloneChatArchive<TChat>(
  onArchive: ((chat: TChat) => void | Promise<void>) | undefined,
): StandaloneChatArchiveController<TChat> {
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(new Set<string>());
  const mounted = useRef(true);
  const [pending, setPending] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const publish = useCallback((): void => {
    if (mounted.current) setPending(new Set(inFlight.current));
  }, []);
  const archive = useCallback(
    (key: string, chat: TChat): void => {
      if (onArchive === undefined || inFlight.current.has(key)) return;
      setError(null);
      inFlight.current.add(key);
      publish();
      const settle = (): void => {
        inFlight.current.delete(key);
        publish();
      };
      const fail = (error: unknown): void => {
        if (mounted.current)
          setError(
            error instanceof Error && error.message
              ? error.message
              : "Couldn't archive the chat. Try again.",
          );
        settle();
      };
      let result: void | Promise<void>;
      try {
        result = onArchive(chat);
      } catch (error) {
        fail(error);
        return;
      }
      void Promise.resolve(result).then(settle, fail);
    },
    [onArchive, publish],
  );
  const isPending = useCallback(
    (key: string): boolean => pending.has(key),
    [pending],
  );
  return { isPending, archive, error };
}
