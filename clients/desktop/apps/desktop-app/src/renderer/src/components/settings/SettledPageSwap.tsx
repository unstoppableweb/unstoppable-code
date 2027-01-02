import {
  Activity,
  Component,
  type JSX,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { LoadingRegion } from '@canopy/ui-shared/components';
import { HiddenSubtreeContext } from '@canopy/ui-shared/primitives';
import { SETTINGS_OFFSCREEN_ATTRIBUTE } from './settings-scroll-target';

const PAGE_LOADING_ATTRIBUTE = 'data-settings-page-loading';
const UNSETTLED_SELECTOR = `[aria-busy="true"], [data-testid^="settings-skeleton"], [${PAGE_LOADING_ATTRIBUTE}]`;

const OFFSCREEN = { [SETTINGS_OFFSCREEN_ATTRIBUTE]: '' };

const QUIET_MS = 48;

const MAX_WAIT_MS = 200;

const MAX_CODE_WAIT_MS = 4000;

const MAX_KEPT_PAGES = 24;

interface KeptPage<Page> {
  readonly key: string;
  readonly page: Page;
  readonly seen: boolean;
  readonly shownAt: number;
}

interface SwapState<Page> {
  readonly pages: readonly KeptPage<Page>[];
  readonly shownKey: string;
  readonly clock: number;
}

interface SettledPageSwapProps<Page> {
  readonly page: Page;
  readonly pageKey: string;
  readonly render: (page: Page) => ReactNode;
  readonly onShow?: () => void;
  readonly active?: boolean;
}

interface BeforeSwitchProps {
  readonly signal: string;
  readonly onBeforeSwitch: () => void;
  readonly children: ReactNode;
}

class BeforeSwitch extends Component<BeforeSwitchProps> {
  override getSnapshotBeforeUpdate(previous: BeforeSwitchProps): null {
    if (previous.signal !== this.props.signal) this.props.onBeforeSwitch();
    return null;
  }

  override componentDidUpdate(): void {}

  override render(): ReactNode {
    return this.props.children;
  }
}

function withinLimit<Page>(
  pages: readonly KeptPage<Page>[],
  keep: ReadonlySet<string>,
): readonly KeptPage<Page>[] {
  if (pages.length <= MAX_KEPT_PAGES) return pages;
  const oldestFirst = pages
    .filter((entry) => !keep.has(entry.key))
    .sort((a, b) => a.shownAt - b.shownAt);
  const dropped = new Set(
    oldestFirst
      .slice(0, pages.length - MAX_KEPT_PAGES)
      .map((entry) => entry.key),
  );
  return pages.filter((entry) => !dropped.has(entry.key));
}

export function SettledPageSwap<Page>({
  page,
  pageKey,
  render,
  onShow,
  active = true,
}: SettledPageSwapProps<Page>): JSX.Element {
  const [state, setState] = useState<SwapState<Page>>({
    pages: [{ key: pageKey, page, seen: true, shownAt: 0 }],
    shownKey: pageKey,
    clock: 0,
  });

  const current = state.pages.find((entry) => entry.key === pageKey);
  if (current === undefined) {
    setState({
      ...state,
      pages: withinLimit(
        [...state.pages, { key: pageKey, page, seen: false, shownAt: 0 }],
        new Set([pageKey, state.shownKey]),
      ),
    });
  } else if (
    current.page !== page ||
    (current.seen && state.shownKey !== pageKey)
  ) {
    const clock = state.clock + 1;
    setState({
      clock,
      shownKey: current.seen ? pageKey : state.shownKey,
      pages: state.pages.map((entry) =>
        entry.key === pageKey
          ? { ...entry, page, shownAt: current.seen ? clock : entry.shownAt }
          : entry,
      ),
    });
  }
  const waiting = pageKey !== state.shownKey;

  const waitingRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!waiting) return undefined;
    const box = waitingRef.current;
    if (!box) return undefined;
    let quietTimer: number | undefined;
    let capTimer: number | undefined;
    const show = (): void =>
      setState((previous) => {
        const clock = previous.clock + 1;
        return {
          clock,
          shownKey: pageKey,
          pages: previous.pages.map((entry) =>
            entry.key === pageKey
              ? { ...entry, seen: true, shownAt: clock }
              : entry,
          ),
        };
      });
    const codeLoading = (): boolean =>
      box.querySelector(`[${PAGE_LOADING_ATTRIBUTE}]`) !== null;
    const showIfSettled = (): void => {
      if (!codeLoading() && box.querySelector(UNSETTLED_SELECTOR) === null) {
        show();
      }
    };
    const onChange = (): void => {
      window.clearTimeout(quietTimer);
      quietTimer = window.setTimeout(showIfSettled, QUIET_MS);
      if (capTimer === undefined && !codeLoading()) {
        capTimer = window.setTimeout(show, MAX_WAIT_MS);
      }
    };
    const observer = new MutationObserver(onChange);
    observer.observe(box, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    onChange();
    const codeTimer = window.setTimeout(show, MAX_CODE_WAIT_MS);
    return (): void => {
      observer.disconnect();
      window.clearTimeout(quietTimer);
      window.clearTimeout(capTimer);
      window.clearTimeout(codeTimer);
    };
  }, [waiting, pageKey]);

  const shownRef = useRef<HTMLDivElement | null>(null);
  const pictureRef = useRef<Node | null>(null);
  const pictureHostRef = useRef<HTMLDivElement | null>(null);
  const waitingNow = useRef(waiting);
  waitingNow.current = waiting;
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    wasActive.current = active;
    return (): void => {
      wasActive.current = false;
      pictureRef.current = null;
    };
  }, [active]);
  const takePicture = useCallback((): void => {
    if (!wasActive.current) return;
    if (!waitingNow.current || pictureRef.current !== null) return;
    pictureRef.current = shownRef.current?.cloneNode(true) ?? null;
  }, []);
  useLayoutEffect(() => {
    if (!waiting) {
      pictureRef.current = null;
      return undefined;
    }
    const host = pictureHostRef.current;
    if (host === null) return undefined;
    const picture = pictureRef.current;
    if (picture === null) host.replaceChildren();
    else if (picture.parentNode !== host) host.replaceChildren(picture);
    return (): void => host.replaceChildren();
  }, [waiting, active]);

  const onShowRef = useRef(onShow);
  useEffect(() => {
    onShowRef.current = onShow;
  });
  useLayoutEffect(() => {
    onShowRef.current?.();
  }, [state.shownKey]);

  return (
    <BeforeSwitch signal={pageKey} onBeforeSwitch={takePicture}>
      {waiting ? (
        <div
          key="picture"
          ref={pictureHostRef}
          inert
          aria-hidden="true"
          className="contents"
          data-settings-page-shown=""
          {...OFFSCREEN}
        />
      ) : null}
      {state.pages.map((entry) => {
        const arriving = waiting && entry.key === pageKey;
        const shown = !waiting && entry.key === state.shownKey;
        return (
          <Activity
            key={entry.key}
            mode={shown || arriving ? 'visible' : 'hidden'}
          >
            <HiddenSubtreeContext.Provider value={!(shown || arriving)}>
              {arriving ? (
                <div
                  ref={waitingRef}
                  inert
                  aria-hidden="true"
                  className="invisible absolute inset-x-0 top-0 h-0 overflow-hidden"
                  {...OFFSCREEN}
                >
                  <Suspense fallback={<PageCodeLoading />}>
                    {render(entry.page)}
                  </Suspense>
                </div>
              ) : (
                <div
                  ref={shown ? shownRef : undefined}
                  className="contents"
                  data-settings-page-shown={shown ? '' : undefined}
                  {...(shown ? {} : OFFSCREEN)}
                >
                  <Suspense fallback={<PageCodeLoading />}>
                    {render(entry.page)}
                  </Suspense>
                </div>
              )}
            </HiddenSubtreeContext.Provider>
          </Activity>
        );
      })}
    </BeforeSwitch>
  );
}

export function PageCodeLoading(): JSX.Element {
  return (
    <>
      <span hidden {...{ [PAGE_LOADING_ATTRIBUTE]: '' }} />
      <LoadingRegion layout="fill" delayMs={100} />
    </>
  );
}
