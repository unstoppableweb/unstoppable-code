import { useCallback, useEffect, useRef, useState } from 'react';

interface ComposerNotice {
  composerKey: string;
  message: string;
}

export interface UnreadAccountNoticeState {
  message: string | null;
  startPress: () => (message: string) => void;
  clear: () => void;
}

export function useUnreadAccountNotice(
  composerKey: string,
): UnreadAccountNoticeState {
  const [notice, setNotice] = useState<ComposerNotice | null>(null);
  const latestPress = useRef(0);
  const clear = useCallback((): void => setNotice(null), []);
  const startPress = useCallback((): ((message: string) => void) => {
    const press = ++latestPress.current;
    setNotice(null);
    return (message): void => {
      if (press === latestPress.current) setNotice({ composerKey, message });
    };
  }, [composerKey]);
  useEffect(
    () => (): void => {
      latestPress.current += 1;
      setNotice(null);
    },
    [composerKey],
  );
  return {
    message: notice?.composerKey === composerKey ? notice.message : null,
    startPress,
    clear,
  };
}
