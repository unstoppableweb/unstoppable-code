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

const SERVER_SHADOW_HTML: string = withWindowTrims(SNAPSHOT_SHADOW_HTML);
const SERVER_HOST_MARKUP =
  SERVER_SHADOW_HTML === ''
    ? ''
    : `<style data-app-demo-css>${SNAPSHOT_DOCUMENT_CSS}</style><template shadowrootmode="open">${SERVER_SHADOW_HTML}</template>`;

const DEMO_START_DELAY_MS = 300;

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function HeroAppDemo({ label }: { label: string }): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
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
            onMouseDown={(event) => event.preventDefault()}
            onDragStart={(event) => event.preventDefault()}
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
