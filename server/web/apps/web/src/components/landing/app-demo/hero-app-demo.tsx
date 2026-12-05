'use client';

import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import {
  SNAPSHOT_DOCUMENT_CSS,
  SNAPSHOT_SHADOW_HTML,
} from '#landing-app-snapshot';
import { disableResizeHandles } from './demo-patch';
import { DemoReplayButton } from './demo-replay-button';
import {
  loadStillMarkup,
  rememberDocumentCss,
  rememberStillMarkup,
} from './still-markup';
import { APP_WINDOW_CORNER_RADIUS_PX, withWindowTrims } from './app-window';
import styles from './app-demo.module.css';

/**
 * The server's copy of the picture, a declarative shadow root, so the
 * browser draws it with the page's first paint (no frame to load, no
 * script). The document CSS beside it carries the window's fonts and
 * sizing. In the browser build both strings are empty (`./still-markup.ts`).
 */
const SERVER_SHADOW_HTML: string = withWindowTrims(SNAPSHOT_SHADOW_HTML);
const SERVER_HOST_MARKUP =
  SERVER_SHADOW_HTML === ''
    ? ''
    : `<style data-app-demo-css>${SNAPSHOT_DOCUMENT_CSS}</style><template shadowrootmode="open">${SERVER_SHADOW_HTML}</template>`;

/** How long after mount the demo's code is fetched: after the first paint. */
const DEMO_START_DELAY_MS = 300;

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * The hero's app window: a picture of the desktop app (the finished "Add
 * CSV export to invoices" chat beside the Browser panel), captured from the
 * real app's components and drawn in the page's first paint, with no app
 * code. After the first paint it plays a demo: a cursor works in the window
 * (asks a follow-up and gets its answer), then offers Replay. With reduced
 * motion it shows the demo's last frame. Ported from the home redesign
 * lab's `app-mockup/index.tsx` (Daniil, 2026-12-01 and 2026-12-02).
 *
 * The window is as wide as its container down to 1024px (the narrowest
 * desktop layout), then scales down; its height follows from CSS alone, so
 * nothing shifts when the picture or the demo arrives.
 */
export function HeroAppDemo({ label }: { label: string }): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  // Set once the window holds its picture (at once when the server drew it).
  const [ready, setReady] = useState(false);
  // The demo plays once; Replay (shown when it has ended) plays it again.
  const [run, setRun] = useState(0);
  const [ended, setEnded] = useState(false);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const drawn = host.shadowRoot;
    if (drawn) {
      rememberDocumentCss();
      rememberStillMarkup(drawn.innerHTML);
      disableResizeHandles(drawn);
      setReady(true);
      return undefined;
    }
    // Drawn on the client (a navigation from another page): the picture
    // loads as its own chunk.
    let cancelled = false;
    void loadStillMarkup().then((markup) => {
      if (cancelled || host.shadowRoot) return;
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = markup;
      disableResizeHandles(root);
      setReady(true);
    });
    return (): void => {
      cancelled = true;
    };
  }, []);

  // The demo loads after the first paint; the still picture is what shows
  // until then. Reduced motion shows its last frame, without motion.
  useEffect(() => {
    const root = hostRef.current?.shadowRoot;
    if (!ready || !root) return undefined;
    const instant = prefersReducedMotion();
    let stop: (() => void) | undefined;
    let cancelled = false;
    setEnded(false);
    const load = (): void => {
      void Promise.all([
        import('./demo-player'),
        import('./generated/demo.generated'),
        import('./demo-timelines'),
      ]).then(([player, data, timelines]) => {
        if (cancelled) return;
        stop = player.startDemo(
          root,
          { data: data.DEMO_DATA, timeline: timelines.HERO_TIMELINE },
          { instant, onEnd: () => setEnded(true) },
        );
      });
    };
    // A replay starts at once; the first play waits for the page to settle.
    const idle = window.setTimeout(load, run === 0 ? DEMO_START_DELAY_MS : 0);
    return (): void => {
      cancelled = true;
      window.clearTimeout(idle);
      stop?.();
    };
  }, [ready, run]);

  return (
    <div className={styles.demo} data-testid="hero-app-demo">
      <div className={styles.fit}>
        <div
          className={`${styles.window} ${styles.heroWindow}`}
          style={{ borderRadius: APP_WINDOW_CORNER_RADIUS_PX }}
        >
          <div
            ref={hostRef}
            className={styles.host}
            role="img"
            aria-label={label}
            // A press in the picture does nothing at all: no focus on a
            // button, no selection, no drag.
            onMouseDown={(event) => event.preventDefault()}
            onDragStart={(event) => event.preventDefault()}
            // The server's markup becomes a shadow root as the page parses;
            // the browser build renders nothing here and keeps it.
            suppressHydrationWarning
            dangerouslySetInnerHTML={{ __html: SERVER_HOST_MARKUP }}
          />
        </div>
      </div>
      <DemoReplayButton
        shown={ended}
        onReplay={() => {
          setEnded(false);
          setRun((count) => count + 1);
        }}
      />
    </div>
  );
}
