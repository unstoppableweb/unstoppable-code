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
import { HiddenSubtreeContext } from '@canopy/ui-shared/primitives';
import { SETTINGS_OFFSCREEN_ATTRIBUTE } from './settings-scroll-target';

/**
 * What marks a page as still arriving: a control or region that reports
 * `aria-busy`, a settings skeleton, or the code of the page itself
 * (`PAGE_LOADING_ATTRIBUTE`).
 */
const PAGE_LOADING_ATTRIBUTE = 'data-settings-page-loading';
const UNSETTLED_SELECTOR = `[aria-busy="true"], [data-testid^="settings-skeleton"], [${PAGE_LOADING_ATTRIBUTE}]`;

/** On every page and picture that is in the document but not on screen. */
const OFFSCREEN = { [SETTINGS_OFFSCREEN_ATTRIBUTE]: '' };

/**
 * How long a page must hold still before it shows. Most pages read their
 * values a frame or two after they mount, and draw a skeleton or a shorter
 * page until then; three frames of quiet is past that.
 */
const QUIET_MS = 48;

/**
 * The longest a page that has its code waits out of sight. Past this it
 * shows as it is, skeleton and all: a page that really is slow says so
 * instead of leaving the previous page up.
 */
const MAX_WAIT_MS = 200;

/** The longest the previous page stays while the next one's code loads. */
const MAX_CODE_WAIT_MS = 4000;

/**
 * How many pages stay alive at once. The rail's own pages fit; past this
 * (an organization's drill-downs) the page shown longest ago is let go.
 */
const MAX_KEPT_PAGES = 24;

interface KeptPage<Page> {
  readonly key: string;
  readonly page: Page;
  /** Has taken the screen at least once, so it shows again without a wait. */
  readonly seen: boolean;
  /** When it last took the screen: the larger, the more recent. */
  readonly shownAt: number;
}

interface SwapState<Page> {
  readonly pages: readonly KeptPage<Page>[];
  /** The page on screen (as itself, or as its picture during a wait). */
  readonly shownKey: string;
  /** Counts the pages shown, to order them by recency. */
  readonly clock: number;
}

interface SettledPageSwapProps<Page> {
  /**
   * The page to show. Keep its identity stable while it is the same page
   * (`useMemo`): a new object with the same key is taken as that page's
   * latest form.
   */
  readonly page: Page;
  /** Names the page: a different key is a different page. */
  readonly pageKey: string;
  readonly render: (page: Page) => ReactNode;
  /** Runs before paint when a page takes the screen, the first one included. */
  readonly onShow?: () => void;
  /**
   * False while the pages are out of view (Settings is closed). A page
   * picked then, or as they come back into view, takes an empty screen: the
   * page left last time is not held up as a picture.
   */
  readonly active?: boolean;
}

interface BeforeSwitchProps {
  /** Changes when the page does. */
  readonly signal: string;
  /** Runs before the commit that follows a changed `signal` touches the DOM. */
  readonly onBeforeSwitch: () => void;
  readonly children: ReactNode;
}

/**
 * Calls `onBeforeSwitch` while the page being left is still in the DOM as
 * it was painted. Only a class component is told before a commit's DOM
 * changes (`getSnapshotBeforeUpdate`); an effect runs after them.
 */
class BeforeSwitch extends Component<BeforeSwitchProps> {
  override getSnapshotBeforeUpdate(previous: BeforeSwitchProps): null {
    if (previous.signal !== this.props.signal) this.props.onBeforeSwitch();
    return null;
  }

  override componentDidUpdate(): void {
    // Required beside `getSnapshotBeforeUpdate`; there is nothing to do.
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

/** The pages to keep once `key` takes the screen: the oldest go past the limit. */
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

/**
 * Shows one settings page at a time and keeps the pages already visited
 * alive, so going back to one paints it at once.
 *
 * A page left behind stays mounted but hidden (`Activity`): its elements and
 * state are kept, its effects are stopped. Picked again, it takes the screen
 * in the same frame as it was left, and its effects run again, so it reads
 * its values afresh and updates in place. Nothing is unmounted and loaded
 * from nothing, so there is no skeleton and no jump on the way back.
 *
 * A page opened for the first time mounts, then reads its values, so for a
 * frame or two it is a skeleton or a shorter page; shown at once, the switch
 * flickers and jumps. It mounts out of sight and takes the screen when it
 * has stopped changing and nothing in it reports loading, or after
 * `MAX_WAIT_MS`. Until then the page being left stays up as a picture of
 * itself: a copy of its DOM, taken before the switch touched it, so it
 * cannot redraw for the new selection (a hosted page leaving for a local one
 * would otherwise show the account page for a moment).
 *
 * The waiting page is laid out at the scroller's width and zero height:
 * invisible, inert, and out of the scroll height. `invisible` is also how a
 * page knows it is not on screen yet: a page that scrolls itself on opening
 * (the Account page's Sign-in route) waits for it to lift.
 */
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

  // Adjusted during render, so the commit that follows a pick already holds
  // the picked page: a new page joins the kept ones, a page in a newer form
  // (a hosted page's location, say) replaces its older one, and a page seen
  // before takes the screen without a wait.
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
    // Every change restarts the quiet window. The wait limit starts once,
    // when the page's code is in, and no later change moves it.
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
    // Code that never arrives: the page shows what it has, its error included.
    const codeTimer = window.setTimeout(show, MAX_CODE_WAIT_MS);
    return (): void => {
      observer.disconnect();
      window.clearTimeout(quietTimer);
      window.clearTimeout(capTimer);
      window.clearTimeout(codeTimer);
    };
  }, [waiting, pageKey]);

  // The page being left, as it was painted, for the wait.
  const shownRef = useRef<HTMLDivElement | null>(null);
  const pictureRef = useRef<Node | null>(null);
  const pictureHostRef = useRef<HTMLDivElement | null>(null);
  const waitingNow = useRef(waiting);
  waitingNow.current = waiting;
  // Whether the pages were in view before this commit.
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    wasActive.current = active;
    // A picture lasts one stay in view. It is a copy of what a page showed,
    // outside React and outside every store, so nothing else lets it go: a
    // wait still running when the pages leave view would hold a page of that
    // stay up when they come back (another Settings session, which shows
    // nothing an earlier one read). This cleanup is that moment. It runs when
    // `active` turns false and when the `Activity` around the pages hides
    // them: hiding stops their effects, so no effect runs for the change.
    // The effect below takes the picture out of the document then.
    return (): void => {
      wasActive.current = false;
      pictureRef.current = null;
    };
  }, [active]);
  const takePicture = useCallback((): void => {
    // A page seen before shows at once and needs no picture; a switch made
    // during a wait keeps the picture it already shows; pages coming back
    // into view start from an empty screen.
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
    // A wait carried over from the last stay in view has no picture, and
    // shows none: this runs again when the pages come back, before they paint.
    if (picture === null) host.replaceChildren();
    else if (picture.parentNode !== host) host.replaceChildren(picture);
    // The picture leaves the document with the stay it was taken in (see the
    // effect above): when the wait ends, and when the pages leave view.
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
            {/* A dialog left open on a hidden page portals out of it; this
                keeps it from showing over the page on screen. */}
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
                // `contents`: the page lays out as the scroller's own child.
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

/** Stands in while a page's code loads, and tells the swap to keep waiting. */
function PageCodeLoading(): JSX.Element {
  return <span hidden {...{ [PAGE_LOADING_ATTRIBUTE]: '' }} />;
}
