import { useLayoutEffect, useRef, type CSSProperties, type JSX } from 'react';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

export const REPLY_TICKER_BAND_PX = 8;
const FADE_DEPTH_PX = 18;
const SLIDE_MS = 280;
const SLIDE_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const FADE_MS = 520;

const FADE_PROPERTIES = [
  '--ticker-top-clear',
  '--ticker-top-solid',
  '--ticker-bottom-solid',
] as const;

const FADE_MASK =
  'linear-gradient(to bottom, transparent var(--ticker-top-clear), black var(--ticker-top-solid), ' +
  'black calc(100% - var(--ticker-bottom-solid)), transparent 100%)';

const FADE_REST: Keyframe = {
  '--ticker-top-clear': `${REPLY_TICKER_BAND_PX}px`,
  '--ticker-top-solid': `${REPLY_TICKER_BAND_PX}px`,
  '--ticker-bottom-solid': `${REPLY_TICKER_BAND_PX}px`,
};
const FADE_SLIDING: Keyframe = {
  '--ticker-top-clear': '0px',
  '--ticker-top-solid': `${FADE_DEPTH_PX}px`,
  '--ticker-bottom-solid': `${FADE_DEPTH_PX}px`,
};

export const REPLY_TICKER_FADE_KEYFRAMES: Keyframe[] = [
  { ...FADE_REST, offset: 0 },
  { ...FADE_SLIDING, offset: 0.15 },
  { ...FADE_SLIDING, offset: 0.55 },
  { ...FADE_REST, offset: 1 },
];

let fadePropertiesRegistered = false;
function registerFadeProperties(): void {
  if (fadePropertiesRegistered) return;
  fadePropertiesRegistered = true;
  if (
    typeof CSS === 'undefined' ||
    typeof CSS.registerProperty !== 'function'
  ) {
    return;
  }
  for (const name of FADE_PROPERTIES) {
    try {
      CSS.registerProperty({
        name,
        syntax: '<length>',
        inherits: false,
        initialValue: `${REPLY_TICKER_BAND_PX}px`,
      });
    } catch {}
  }
}

function drawnOffset(element: HTMLElement, view: Window): number {
  const transform = view.getComputedStyle(element).transform;
  if (
    transform === '' ||
    transform === 'none' ||
    typeof DOMMatrixReadOnly !== 'function'
  ) {
    return 0;
  }
  return new DOMMatrixReadOnly(transform).m42;
}

type FadeProperty = (typeof FADE_PROPERTIES)[number];

const WINDOW_STYLE: CSSProperties & Record<FadeProperty, string> = {
  maxHeight: `calc(2lh + ${REPLY_TICKER_BAND_PX * 2}px)`,
  marginTop: -REPLY_TICKER_BAND_PX,
  marginBottom: -REPLY_TICKER_BAND_PX,
  paddingTop: REPLY_TICKER_BAND_PX,
  paddingBottom: REPLY_TICKER_BAND_PX,
  maskImage: FADE_MASK,
  WebkitMaskImage: FADE_MASK,
  '--ticker-top-clear': `${REPLY_TICKER_BAND_PX}px`,
  '--ticker-top-solid': `${REPLY_TICKER_BAND_PX}px`,
  '--ticker-bottom-solid': `${REPLY_TICKER_BAND_PX}px`,
};

export interface ChatTabPreviewReplyTickerProps {
  messages: readonly string[];
}

export function ChatTabPreviewReplyTicker({
  messages,
}: ChatTabPreviewReplyTickerProps): JSX.Element {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const windowRef = useRef<HTMLDivElement | null>(null);
  const lastHeight = useRef<number | null>(null);
  const lastWindowHeight = useRef<number | null>(null);
  const slide = useRef<Animation | null>(null);
  const fade = useRef<Animation | null>(null);
  const text = messages.filter((message) => message.length > 0);

  useLayoutEffect(() => {
    const content = contentRef.current;
    const frame = windowRef.current;
    const view = content?.ownerDocument.defaultView;
    if (!content || !frame || !view) return;
    registerFadeProperties();
    const height = content.offsetHeight;
    const windowHeight = frame.offsetHeight;
    const previous = lastHeight.current;
    const previousWindow = lastWindowHeight.current;
    lastHeight.current = height;
    lastWindowHeight.current = windowHeight;
    if (previous === null || previousWindow === null) return;
    const overflow = height - previous - (windowHeight - previousWindow);
    if (overflow === 0) return;
    if (typeof content.animate !== 'function') return;
    if (view.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const drawn = drawnOffset(content, view);
    slide.current?.cancel();
    slide.current = content.animate(
      [
        { transform: `translateY(${overflow + drawn}px)` },
        { transform: 'translateY(0)' },
      ],
      { duration: SLIDE_MS, easing: SLIDE_EASING },
    );
    fade.current?.cancel();
    fade.current = frame.animate(REPLY_TICKER_FADE_KEYFRAMES, {
      duration: FADE_MS,
      easing: 'ease-in-out',
    });
  });

  useLayoutEffect(
    () => (): void => {
      slide.current?.cancel();
      fade.current?.cancel();
    },
    [],
  );

  return (
    <div
      ref={windowRef}
      className="flex flex-col justify-end overflow-hidden fg-secondary"
      style={WINDOW_STYLE}
      data-testid="chat-tab-preview-reply"
    >
      <div ref={contentRef} className={`flex flex-col ${REPLAY_BLOCK_CLASS}`}>
        {text.map((message, index) => (
          <p key={index} className="m-0">
            {message}
          </p>
        ))}
      </div>
    </div>
  );
}
