'use client';

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import {
  Button,
  Count,
  hasEscapeEnabledOverlay,
  OverlayScrollArea,
  StatusGlyph,
  Surface,
  Tooltip,
} from '@canopy/ui-shared/components';
import { MinusIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  DRAWER_CARD_ACTIONS_CLASS,
  DRAWER_CARD_GROUP_CLASS,
} from '@canopy/ui-shared/lib';

import { DrawerRowPresentationContext } from './activity/background-tray/drawer-presentation';
import {
  setComposerWorkDrawerOpenKind,
  useComposerWorkDrawerOpenKind,
} from './composer-work-drawer-open';

export interface ComposerWorkDrawerSections {
  readonly needsYou: ReactNode;
  readonly running: ReactNode;
  readonly watching: ReactNode;
  readonly pullRequests?: ReactNode;
  readonly completed: ReactNode;
  readonly controls?: ReactNode;
  readonly viewportRef?: Ref<HTMLDivElement>;
  readonly onExpandedChange?: (expanded: boolean) => void;
}
export interface ComposerWorkDrawerBackground {
  readonly count: number;
  readonly needsYou: number;
  readonly running: number;
  readonly watching?: number;
  readonly pullRequests?: number;
  readonly panel?: ReactNode;
  readonly sections?: ComposerWorkDrawerSections;
  readonly viewportRef?: Ref<HTMLDivElement>;
  readonly onExpandedChange?: (expanded: boolean) => void;
}
export interface ComposerWorkDrawerProps {
  /**
   * Opens the first kind's card on mount, for previews and mocks. Work never
   * opens a card on its own.
   */
  readonly defaultExpanded?: boolean;
  readonly queuedCount: number;
  /** A queued message waits for background work: the pill shows it paused. */
  readonly queuedWaitingForBackgroundWork?: boolean;
  readonly queuedPanelRef?: Ref<HTMLDivElement>;
  readonly queuedPanel?: ReactNode;
  readonly background?: ComposerWorkDrawerBackground;
  /**
   * Pills after the built-in kinds that are not a count of work, such as
   * a Claude Mod's band: shown while given, labeled without a number.
   */
  readonly extraKinds?: readonly ComposerWorkExtraKind[];
}

/** A pill and its card beside the built-in kinds of work. */
export interface ComposerWorkExtraKind {
  /** Unique among the pills; prefixed by its owner (`mod:<plugin>`). */
  readonly key: string;
  readonly label: string;
  readonly content: ReactNode;
}
export function drawerReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
/** The card's motion: the drawer curve, in fast and out faster. */
const CARD_ENTER_MS = 200;
const CARD_EXIT_MS = 150;

/**
 * The `--ease-drawer` token's curve, for the Web Animations API, which takes
 * no CSS variables. The fallback is the token's value.
 */
function drawerEasing(node: Element): string {
  return (
    getComputedStyle(node).getPropertyValue('--ease-drawer').trim() ||
    'cubic-bezier(0.32, 0.72, 0, 1)'
  );
}

/**
 * The card opens from the pills' edge. Its space is reserved at once (one
 * layout change, never a height animated frame by frame), and the card
 * wipes up into it: a clip from the bottom with an 8px rise and a fade, as
 * CSS transitions, so a click mid-way reverses from where it is. Closing
 * holds the card's space until the exit ends. Keyboard opens and closes are
 * instant, and so is everything under reduced motion: the app's reduced
 * motion rule zeroes every CSS transition.
 */
function DrawerReveal({
  expanded,
  animate,
  closingHeight,
  revealRef,
  children,
}: {
  readonly expanded: boolean;
  readonly animate: boolean;
  readonly closingHeight: number;
  readonly revealRef: Ref<HTMLDivElement>;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div
      ref={revealRef}
      inert={!expanded}
      aria-hidden={!expanded}
      className={`relative -mx-1 shrink-0 ${!expanded && closingHeight === 0 ? 'overflow-hidden' : ''}`}
      style={{ height: expanded ? 'auto' : closingHeight }}
    >
      <div
        className={`flow-root px-1 ${!expanded ? 'absolute inset-x-0 bottom-0' : ''} transition-[clip-path,translate,opacity] ease-drawer ${
          animate ? (expanded ? 'duration-200' : 'duration-150') : 'duration-0'
        } ${
          // Open, the card rests on `translate: none`, which the rise
          // eases to as it does to 0: any other value, 0 included, makes the
          // card the containing block of the queue's fixed drag overlay,
          // which then draws away from the pointer and drops on the wrong row.
          expanded
            ? 'translate-none opacity-100 drawer-card-clip-open'
            : 'translate-y-2 opacity-0 drawer-card-clip-closed'
        }`}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * Escape closes the open work. Desktop portals its queue from the transcript,
 * so this observes DOM ancestry after React's handlers, letting nested
 * controls claim Escape first.
 */
function useEscapeToClose(
  sectionRef: RefObject<HTMLDivElement | null>,
  open: boolean,
  close: () => void,
): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const section = sectionRef.current;
    if (!open || !section) return;
    const ownerDocument = section.ownerDocument;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        !(event.target instanceof Element) ||
        !section.contains(event.target) ||
        hasEscapeEnabledOverlay(ownerDocument) ||
        event.target.closest('[role="dialog"], [data-dragging]')
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    ownerDocument.addEventListener('keydown', onKeyDown);
    return (): void => ownerDocument.removeEventListener('keydown', onKeyDown);
  }, [open, sectionRef]);
}

const NO_EXTRA_KINDS: readonly ComposerWorkExtraKind[] = [];

interface WorkKind {
  readonly key: string;
  readonly label: string;
  /** Absent for an extra kind, which shows while given and has no number. */
  readonly count?: number;
  readonly content: ReactNode;
  readonly controls?: ReactNode;
  readonly glyph?: 'running' | 'paused';
  /** The pill's tooltip, when its glyph means more than the label says. */
  readonly hint?: string;
  /** Work waiting on the user: the label takes the warning ink, no glyph. */
  readonly attention?: boolean;
}

/**
 * The chat's work above its composer, shared by desktop and web: one pill per
 * kind of work (Needs you, Queued, Running, Pull requests, Watching). A pill
 * opens a floating card above the pills with that kind alone; another pill
 * swaps the card's contents; the same pill, the card's minus button or Esc
 * closes it. Only those close it: the card stays open across sends, chat,
 * tab and worktree switches, and gaps in the work. Every kind's content stays mounted (hidden) so portals and refs
 * into it, such as desktop's queue, keep their targets.
 */
export function ComposerWorkDrawer({
  defaultExpanded = false,
  queuedCount,
  queuedWaitingForBackgroundWork = false,
  queuedPanelRef,
  queuedPanel,
  background,
  extraKinds = NO_EXTRA_KINDS,
}: ComposerWorkDrawerProps): JSX.Element | null {
  const sections = background?.sections;
  const needsYou = background?.needsYou ?? 0;
  const running = background?.running ?? 0;
  const watching = background?.watching ?? 0;
  const pullRequests = background?.pullRequests ?? 0;
  const kinds: readonly WorkKind[] = [
    {
      key: 'needs-you',
      label: 'Needs you',
      count: needsYou,
      content: sections?.needsYou,
      controls: running === 0 ? sections?.controls : undefined,
      attention: true,
    },
    {
      key: 'queued',
      label: 'Queued',
      count: queuedCount,
      // The card's row says why; the pill only marks that the queue waits.
      glyph: queuedWaitingForBackgroundWork ? 'paused' : undefined,
      hint: queuedWaitingForBackgroundWork
        ? 'Waiting for background work'
        : undefined,
      content: (
        <div ref={queuedPanelRef} data-testid="composer-work-drawer-queued">
          {queuedPanel}
        </div>
      ),
    },
    {
      key: 'running',
      label: 'Running',
      count: running,
      content: sections ? (
        <>
          {sections.running}
          {sections.completed}
        </>
      ) : (
        background?.panel
      ),
      controls: sections?.controls,
      glyph: 'running',
    },
    {
      key: 'pull-requests',
      label: 'Pull requests',
      count: pullRequests,
      content: sections?.pullRequests,
    },
    {
      key: 'watching',
      label: 'Watching',
      count: watching,
      content: sections?.watching,
    },
    ...extraKinds,
  ];
  const shown = kinds.filter(({ count }) => count === undefined || count > 0);
  // Previews keep their own card; every composer shares one open card, so
  // the drawer stays as the user left it across sends, chats, tabs and
  // worktrees (composer-work-drawer-open.ts).
  const [previewSelected, setPreviewSelected] = useState<string | null>(() =>
    defaultExpanded ? (shown[0]?.key ?? null) : null,
  );
  const sharedSelected = useComposerWorkDrawerOpenKind();
  const selected = defaultExpanded ? previewSelected : sharedSelected;
  const setSelected = defaultExpanded
    ? setPreviewSelected
    : setComposerWorkDrawerOpenKind;
  const [animate, setAnimate] = useState(false);
  const [closingHeight, setClosingHeight] = useState(0);
  // The kind the card shows: the open one, or while it closes, the one it
  // showed, so its rows leave with it.
  const [lastKey, setLastKey] = useState<string | null>(null);
  if (selected !== null && selected !== lastKey) setLastKey(selected);
  // The card shows the kind the user last opened, only while that kind has
  // work here. Without it the card stays shut rather than opening another
  // kind (Queued opened in one chat never opens Running in the next); the
  // choice is kept, so its work coming back shows it again.
  const open =
    selected === null
      ? null
      : (shown.find(({ key }) => key === selected) ?? null);
  const expanded = open !== null;
  const shownKind = open ?? shown.find(({ key }) => key === lastKey) ?? null;
  // The execution controls (View tree, Stop all): the same element for every
  // kind that offers them.
  const cardControls = sections?.controls;
  const onExpandedChange =
    background?.onExpandedChange ?? background?.sections?.onExpandedChange;
  useEffect(() => {
    onExpandedChange?.(expanded);
  }, [expanded, onExpandedChange]);
  const cardId = useId();
  const sectionRef = useRef<HTMLDivElement>(null);
  const revealRef = useRef<HTMLDivElement>(null);
  const pillRefs = useRef(new Map<string, HTMLButtonElement>());
  const cardBodyRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const groupRefs = useRef(new Map<string, HTMLDivElement>());
  // Switching pills on an open card: the card's height before the switch
  // and the side the new kind comes from (1: its pill is to the right).
  const switchFrom = useRef<{
    readonly height: number;
    readonly direction: 1 | -1;
  } | null>(null);
  // The kind sliding out, shown over the new one until it has left.
  const [leaving, setLeaving] = useState<string | null>(null);
  const switchMotion = useRef<Animation[]>([]);
  useLayoutEffect(() => {
    const from = switchFrom.current;
    switchFrom.current = null;
    // A fast second click starts from where the first left things.
    for (const running of switchMotion.current) running.cancel();
    switchMotion.current = [];
    const body = cardBodyRef.current;
    const incoming = open ? groupRefs.current.get(open.key) : undefined;
    if (!from || !body || !incoming || typeof body.animate !== 'function')
      return;
    const reduce = drawerReducedMotion();
    const travel = (side: number): string =>
      reduce ? 'none' : `translateX(${String(side * 12)}px)`;
    const easing = drawerEasing(body);
    const enter = { duration: CARD_ENTER_MS, easing };
    const motion: Animation[] = [
      incoming.animate(
        [
          { transform: travel(from.direction), opacity: 0 },
          { transform: 'none', opacity: 1 },
        ],
        enter,
      ),
    ];
    if (labelRef.current)
      motion.push(
        labelRef.current.animate(
          [
            { transform: travel(from.direction / 2), opacity: 0 },
            { transform: 'none', opacity: 1 },
          ],
          enter,
        ),
      );
    const outgoing = leaving ? groupRefs.current.get(leaving) : undefined;
    if (outgoing) {
      const exit = outgoing.animate(
        [
          { transform: 'none', opacity: 1 },
          { transform: travel(-from.direction), opacity: 0 },
        ],
        { duration: CARD_EXIT_MS, easing, fill: 'forwards' },
      );
      exit.onfinish = (): void => setLeaving(null);
      motion.push(exit);
    }
    // The card's height follows the new kind's, on the same curve, so the
    // card never jumps; reduced motion lets it settle at once.
    const height = body.getBoundingClientRect().height;
    if (!reduce && Math.abs(height - from.height) > 0.5)
      motion.push(
        body.animate(
          [
            { height: `${String(from.height)}px`, overflow: 'hidden' },
            { height: `${String(height)}px`, overflow: 'hidden' },
          ],
          enter,
        ),
      );
    switchMotion.current = motion;
    // Only the switch itself drives this; `leaving` is set with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open?.key]);
  useEffect(
    () => (): void => {
      for (const running of switchMotion.current) running.cancel();
    },
    [],
  );
  const bannerPositions = useRef(new Map<HTMLElement, number>());
  const bannerAnimations = useRef(new Map<HTMLElement, Animation>());
  const prepareToggle = (willOpen: boolean, animated: boolean): void => {
    bannerPositions.current.clear();
    const shouldAnimate = animated && !drawerReducedMotion();
    setClosingHeight(
      !willOpen && shouldAnimate
        ? (revealRef.current?.getBoundingClientRect().height ?? 0)
        : 0,
    );
    setAnimate(shouldAnimate);
    const scope = sectionRef.current?.closest('[data-composer-motion-scope]');
    if (!scope || !shouldAnimate) return;
    for (const banner of scope.querySelectorAll<HTMLElement>(
      '[data-composer-notice-stack]',
    )) {
      if (banner.getClientRects().length > 0) {
        bannerPositions.current.set(banner, banner.getBoundingClientRect().top);
      }
    }
  };
  useLayoutEffect(() => {
    for (const animation of bannerAnimations.current.values())
      animation.cancel();
    bannerAnimations.current.clear();
    const destination = expanded ? 0 : closingHeight;
    for (const [banner, top] of bannerPositions.current) {
      if (!banner.isConnected || typeof banner.animate !== 'function') continue;
      const start = Math.max(0, top - banner.getBoundingClientRect().top);
      if (Math.abs(start - destination) < 0.5) continue;
      const animation = banner.animate(
        [
          { transform: `translateY(${start}px)` },
          { transform: `translateY(${destination}px)` },
        ],
        {
          duration: expanded ? CARD_ENTER_MS : CARD_EXIT_MS,
          easing: drawerEasing(banner),
          fill: expanded ? 'none' : 'forwards',
        },
      );
      bannerAnimations.current.set(banner, animation);
    }
    bannerPositions.current.clear();
    if (expanded || closingHeight === 0) return;
    // The banner travels toward its final position inside the reserved space.
    // Once it arrives, release the space and cancel its transform before paint.
    const release = setTimeout(() => setClosingHeight(0), CARD_EXIT_MS);
    return (): void => clearTimeout(release);
  }, [expanded, closingHeight]);
  useEffect(() => {
    const animations = bannerAnimations.current;
    return (): void => {
      for (const animation of animations.values()) animation.cancel();
    };
  }, []);
  // Closing hands focus back to the card's pill before the card turns
  // inert, so keyboard and screen-reader users keep their place.
  const closeCard = (animateClose: boolean): void => {
    if (open) pillRefs.current.get(open.key)?.focus();
    prepareToggle(false, animateClose);
    setSelected(null);
  };
  useEscapeToClose(sectionRef, expanded, () => closeCard(false));
  if (shown.length === 0) return null;
  return (
    <DrawerRowPresentationContext.Provider value="drawer">
      <div
        ref={sectionRef}
        data-testid="composer-work-drawer"
        data-chat-cancel-shortcut-ignore={expanded ? 'true' : undefined}
        // The stack's inset from the composer's edges lives here alone,
        // so the pills and the floating card start on the chat text line.
        className="canopy-composer-work-drawer flex min-w-0 flex-col px-3 pb-2"
      >
        <DrawerReveal
          expanded={expanded}
          animate={animate}
          closingHeight={closingHeight}
          revealRef={revealRef}
        >
          {/* The card's gap to the pills is padding, so it closes with it. */}
          <div className="pb-2">
            <Surface
              as="section"
              variant="base"
              corner="drawer"
              // The rows' 12px corners nest inside the card's 16px corner.
              id={cardId}
              aria-label={shownKind?.label ?? 'Work'}
              className="min-w-0"
            >
              <div
                ref={cardBodyRef}
                className={`${DRAWER_CARD_GROUP_CLASS} flex min-w-0 flex-col p-1`}
              >
                <div className="flex min-h-8 items-center gap-1.5 pl-2.75 pr-1 text-s fg-tertiary">
                  <span
                    ref={labelRef}
                    className="inline-flex items-center gap-1.5"
                  >
                    {shownKind?.label}
                    {shownKind?.key !== 'queued' &&
                    shownKind?.count !== undefined ? (
                      <Count value={shownKind.count} />
                    ) : null}
                  </span>
                  <div className="ml-auto flex items-center gap-0">
                    {/* The card's own actions show on hover, focus or
                          touch; its close button always shows. One mounted
                          instance, hidden for kinds without them, so a Stop
                          all waiting for its confirmation keeps it across a
                          switch or a close. */}
                    {cardControls ? (
                      <span
                        hidden={!shownKind?.controls}
                        className={`flex items-center ${DRAWER_CARD_ACTIONS_CLASS}`}
                      >
                        {cardControls}
                      </span>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="compact"
                      iconOnly
                      aria-label={`Hide ${shownKind?.label.toLowerCase() ?? 'work'}`}
                      data-testid="composer-work-card-close"
                      onClick={(event): void => closeCard(event.detail > 0)}
                    >
                      <MinusIcon />
                    </Button>
                  </div>
                </div>
                <OverlayScrollArea
                  viewportRef={background?.viewportRef ?? sections?.viewportRef}
                  viewportProps={{
                    'data-testid': 'composer-work-drawer-list',
                  }}
                  className="[--background-drawer-list-max:min(18.25rem,calc(35vh+1.5rem))]"
                  // Rounded like its rows, 4px inside the card's corners, so a
                  // row cut by the list's edge while scrolling keeps their
                  // corner.
                  viewport="drawer"
                  viewportClassName="max-h-[var(--background-drawer-list-max)]"
                  edgeFadeSize={6}
                  edgeFadeTopSize={16}
                >
                  {/* The kind sliding out lies over the new one until it
                        has left. */}
                  <div className="relative">
                    {kinds.map(({ key, label, content }) => {
                      const outgoing =
                        leaving === key && shownKind?.key !== key;
                      return (
                        <div
                          key={key}
                          ref={(node: HTMLDivElement | null): void => {
                            if (node) groupRefs.current.set(key, node);
                            else groupRefs.current.delete(key);
                          }}
                          hidden={shownKind?.key !== key && !outgoing}
                          inert={outgoing}
                          aria-hidden={outgoing || undefined}
                          className={
                            outgoing
                              ? 'pointer-events-none absolute inset-x-0 top-0'
                              : undefined
                          }
                          data-work-group={label}
                        >
                          {content}
                        </div>
                      );
                    })}
                  </div>
                </OverlayScrollArea>
              </div>
            </Surface>
          </div>
        </DrawerReveal>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {shown.map(({ key, label, count, glyph, hint, attention }) => {
            const isOpen = open?.key === key;
            return (
              // A pill with no hint renders bare: `disabled` drops the wrapper.
              <Tooltip key={key} label={hint} disabled={hint === undefined}>
                <Button
                  ref={(node: HTMLButtonElement | null): void => {
                    if (node) pillRefs.current.set(key, node);
                    else pillRefs.current.delete(key);
                  }}
                  // Keep every work kind visibly pill-shaped at rest. The
                  // secondary button's aria-expanded fill marks the open kind.
                  variant="secondary"
                  size="compact"
                  leadingIcon={glyph !== undefined}
                  aria-expanded={isOpen}
                  aria-controls={cardId}
                  data-testid="composer-work-pill"
                  data-work-kind={key}
                  onClick={(event): void => {
                    if (isOpen || !expanded) {
                      prepareToggle(!isOpen, event.detail > 0);
                    }
                    // Another pill on an open card: the content slides
                    // toward the new pill's side. Keyboard switches are
                    // instant.
                    if (open && !isOpen && event.detail > 0) {
                      const order = shown.map((kind) => kind.key);
                      switchFrom.current = {
                        height:
                          cardBodyRef.current?.getBoundingClientRect().height ??
                          0,
                        direction:
                          order.indexOf(key) > order.indexOf(open.key) ? 1 : -1,
                      };
                      setLeaving(open.key);
                    } else setLeaving(null);
                    setSelected(isOpen ? null : key);
                  }}
                >
                  {/* The pill's own inset and gap, as every
                        icon-first capsule: the glyph at its default size leads
                        the label, with no slot or spinner override. */}
                  {glyph ? <StatusGlyph state={glyph} /> : null}
                  <span className={attention ? 'fg-warning-strong' : undefined}>
                    {label}
                  </span>
                  {count === undefined ? null : (
                    <span className="fg-quaternary">{count}</span>
                  )}
                </Button>
              </Tooltip>
            );
          })}
        </div>
      </div>
    </DrawerRowPresentationContext.Provider>
  );
}
