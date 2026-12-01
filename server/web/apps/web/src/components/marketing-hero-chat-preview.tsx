'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import { HeroChatMarkup } from './marketing-hero-chat-markup';

type LiveChat = typeof import('./marketing-hero-chat').ChatColumn;
let liveChat: Promise<LiveChat> | undefined;

function loadChat(): Promise<LiveChat> {
  liveChat ??= import('./marketing-hero-chat').then(
    (module) => module.ChatColumn,
  );
  return liveChat;
}

/** The static preview paints on the server; only visible desktops load its editor. */
export function HeroChatPreview(): JSX.Element {
  const column = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);
  const [Chat, setChat] = useState<LiveChat | null>(null);
  useEffect(() => {
    const element = column.current;
    if (!element) return;
    host.current = element.parentElement;
    const target =
      element.closest('[data-testid="home-hero-app-window"]') ?? element;
    const media = window.matchMedia?.('(min-width: 640px)');
    if (!media) return;
    let visible = typeof IntersectionObserver === 'undefined';
    let disposed = false;
    let requested = false;
    let loaded: LiveChat | null = null;
    let mounted = false;
    const activate = (): void => {
      if (disposed || mounted || !visible || !media.matches || document.hidden)
        return;
      if (loaded) {
        const Component = loaded;
        mounted = true;
        restoreFocus.current = element.contains(document.activeElement);
        setChat(() => Component);
      } else if (!requested) {
        requested = true;
        void loadChat()
          .then((Component) => {
            loaded = Component;
            activate();
          })
          .catch(() => {
            // A failed illustrative module keeps the complete server-rendered preview.
          });
      }
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver((entries) => {
            visible = entries.some((entry) => entry.isIntersecting);
            activate();
          });
    observer?.observe(target);
    activate();
    document.addEventListener('visibilitychange', activate);
    media.addEventListener('change', activate);
    return () => {
      disposed = true;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', activate);
      media.removeEventListener('change', activate);
    };
  }, []);
  useEffect(() => {
    if (Chat && restoreFocus.current) {
      if (document.activeElement === document.body) {
        host.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus();
      }
      restoreFocus.current = false;
    }
  }, [Chat]);
  return Chat ? <Chat /> : <HeroChatMarkup columnRef={column} />;
}
