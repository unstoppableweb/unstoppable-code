'use client';

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { HeroChatMarkup } from './marketing-hero-chat-markup';
import { useMarketingDecorationVisibility } from './use-marketing-decoration-visibility';

export function ChatColumn(): JSX.Element {
  const columnRef =
    useMarketingDecorationVisibility<HTMLDivElement>('app-window');
  const [draft, setDraft] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const canSend = draft.trim().length > 0;
  const messagesRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const list = messagesRef.current;
    if (sent === null || list === null) return;
    if (typeof list.scrollTo !== 'function') return;
    list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
  }, [sent]);

  const submit = (): void => {
    if (!canSend) return;
    setSent(draft.trim());
    setDraft('');
  };
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    submit();
  };
  const handleKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ): void => {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <HeroChatMarkup
      columnRef={columnRef}
      draft={draft}
      sent={sent}
      messagesRef={messagesRef}
      onSubmit={handleSubmit}
      onKeyDown={handleKeyDown}
      onChange={(event) => setDraft(event.target.value)}
    />
  );
}
