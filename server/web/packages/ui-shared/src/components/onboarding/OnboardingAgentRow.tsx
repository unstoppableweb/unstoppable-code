import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { Button } from '../../primitives/Button';
import { CopyButton } from '../../primitives/CopyButton';
import { DetailMoreMenuRows, type DetailMoreMenuItem } from '../DetailMoreMenu';
import { MENU_GAP, Menu } from '../../primitives/Menu';
import { InlineMeasuredSkeleton } from '../../primitives/Skeleton';
import { CloseIcon, MoreHorizontalIcon, PlusIcon } from '../../icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { HAIRLINE_INSET_RING_CLASS } from '../../lib/row-chips';
import { drawerEasing, prefersReducedMotion } from './motion';

/** One of a connecting row's quieter ways on, as a row of its ⋯ menu. */
export interface OnboardingAgentOption {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly run: () => void;
}

/** Where a connection stands, as the row draws it. */
export interface OnboardingAgentProgress {
  /** The one line under the name: what to do, or where it stands. */
  readonly status: string;
  /**
   * The step needs the person (a browser, a code, a terminal, a sign-in, a
   * purchase), so the row is lifted onto a card. A step the app does by
   * itself (a download, a check) stays a plain row.
   */
  readonly asks: boolean;
  /** How far it is, 0 to 1; left out while something runs with no count. */
  readonly progress?: number;
  /** The step's action, a button at the trailing edge. */
  readonly action?: { readonly label: string; readonly run: () => void };
  /** A host control in the action's place, such as a purchase button. */
  readonly control?: ReactNode;
  /** A code to type somewhere else, shown under the line with Copy. */
  readonly code?: { readonly value: string };
  /** The step's quieter ways on, in the ⋯ menu above Cancel. */
  readonly more?: readonly OnboardingAgentOption[];
  readonly cancel?: () => void;
  /** What cannot sit in a line, opened under the row (a terminal, a form). */
  readonly expanded?: ReactNode;
  /**
   * A press on the row's header folds it back, as Cancel does. Only for a
   * form: a stray click must not stop a sign-in that is running.
   */
  readonly collapsible?: boolean | undefined;
}

/**
 * True once the row has gone back while its open content still shows on
 * the way out. Content that runs something (a sign-in terminal) stops it
 * then, not when the exit ends: Cancel means stop now.
 */
const AgentRowClosing = createContext(false);

export function useAgentRowClosing(): boolean {
  return useContext(AgentRowClosing);
}

export type OnboardingAgentRowState =
  /** The app is still reading whether this agent is signed in. */
  | { readonly kind: 'checking' }
  | {
      readonly kind: 'idle';
      readonly onConnect: () => void;
      /** What a press does first, said before it starts (a download). */
      readonly line?: string | undefined;
      /**
       * Why it can't connect yet (another sign-in has to finish first): the
       * row is disabled and says so.
       */
      readonly waiting?: string;
    }
  | ({ readonly kind: 'connecting' } & OnboardingAgentProgress)
  | {
      readonly kind: 'failed';
      readonly message: string;
      readonly retry: () => void;
      readonly cancel?: () => void;
    }
  | {
      readonly kind: 'connected';
      /** Who is signed in, or what it has: one quiet line. */
      readonly line?: ReactNode;
      /** Changing the account, disconnecting. */
      readonly menu: readonly DetailMoreMenuItem[];
    };

export interface OnboardingAgentRowProps {
  readonly name: string;
  /** The agent's mark, in the ink around it, in a 24px box. */
  readonly mark: ReactNode;
  /**
   * The connected disc in the agent's own color, for a mark that has one;
   * the others take the contrast fill.
   */
  readonly fill?: string;
  readonly state: OnboardingAgentRowState;
  /**
   * The name is the person's own (an AI gateway's): masked in session
   * replay, left out of click analytics (a click on the row would carry it
   * as the button's text), and the row's labels say `labelName` instead.
   */
  readonly privateName?: boolean;
  /** What the labels call a row with a private name: `AI gateway`. */
  readonly labelName?: string;
  readonly 'data-testid'?: string;
}

/**
 * How a row's parts show its name: the class its visible name takes, and the
 * name its labels use (the same name unless it is private).
 */
const NamePrivacy = createContext<{
  readonly mask: string;
  readonly label: string | null;
}>({ mask: '', label: null });

function useLabelName(name: string): string {
  return useContext(NamePrivacy).label ?? name;
}

/**
 * Press feedback for a whole row: smaller than a control's, as the row is
 * wide (a control's is 98%).
 */
const ROW_PRESS_CLASS =
  'duration-200 ease-drawer active:duration-100 active:scale-99';

const ROW_BOX_CLASS =
  'group/card focus-ring flex min-h-17 w-full min-w-0 items-center gap-4 rounded-lg px-4 py-3.5 text-left transition-[scale] hover:bg-subtle motion-reduce:transition-none';

/** The mark's 36px circle. */
const MARK_CLASS =
  'relative flex size-9 shrink-0 items-center justify-center rounded-full';

/**
 * The card a row is lifted onto when it needs the person: the dialog's left
 * card at a row's size. In dark mode the raised fill and the edge alone.
 */
export const LIFTED_CARD_CLASS = `rounded-lg bg-quaternary shadow-xl ${HAIRLINE_INSET_RING_CLASS} ring-line-secondary [.dark_&]:shadow-none`;

/** The ring outside a connecting mark: 2px clear of the circle, 2px wide. */
const RING = { box: 44, radius: 21, around: 2 * Math.PI * 21 };

/**
 * How the row's parts move. Each piece shows a state change or keeps the
 * list from jumping; all of it is CSS on named properties on the app's curve,
 * and each can be interrupted by the next. Under reduced motion nothing
 * slides or scales; the fades stay.
 */
const LINE_ENTER =
  'transition-[opacity,translate] duration-200 ease-drawer starting:opacity-0 motion-safe:starting:translate-y-1';
const BUTTON_ENTER =
  'transition-[opacity,scale] duration-200 ease-drawer starting:opacity-0 motion-safe:starting:scale-95';
const RING_ENTER =
  'transition-[opacity,scale] duration-300 ease-drawer starting:opacity-0 motion-safe:starting:scale-90';
const FADE = 'transition-opacity duration-200 ease-drawer';
/**
 * A row's name moves between where a lone name sits (centred in the plain
 * row) and where it sits over a line (a connecting or connected row): 10px.
 */
const NAME_MOVE =
  'transition-[translate] duration-200 ease-drawer motion-reduce:transition-none';
const NAME_DOWN = 'motion-safe:translate-y-2.5';
/**
 * How long a row takes to go back: a connecting row folds into the plain
 * row (Cancel), and a connected row lets go of its fill, dot and line
 * (Disconnect), before the plain row takes its place.
 */
const LEAVE_MS = 220;
/** The raised card a connecting row had, fading as the row arrives. */
const ARRIVE_CARD = `pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 ease-drawer starting:opacity-100`;
/**
 * The plain row's name sits 10px lower, centred alone, than a connecting
 * row's with a line under it; it travels that far as the row opens.
 */
const NAME_ENTER =
  'transition-[translate] duration-200 ease-drawer motion-reduce:transition-none motion-safe:starting:translate-y-2.5';
/** A row that has just connected: the filled mark, then the line, then the dot. */
const ARRIVE_MARK =
  'transition-[opacity,scale] duration-300 ease-drawer starting:opacity-0 motion-safe:starting:scale-90';
const ARRIVE_UNDER =
  'absolute inset-0 rounded-full bg-subtle opacity-0 transition-opacity duration-300 ease-drawer starting:opacity-100';
const ARRIVE_DOT =
  'transition-[opacity,scale] delay-150 duration-200 ease-drawer starting:opacity-0 motion-safe:starting:scale-50';

/**
 * The connected disc with a bite for the green dot: a 36px circle minus a
 * 7px circle at (33, 33), each of the two sharp points rounded with a 2px arc
 * that touches both. The bite is cut out, so the row's fill shows through.
 */
const NOTCH = { radius: 18, center: 33, dot: 5, gap: 2, round: 2 };

function notchedCirclePath(): string {
  const { radius, center, dot, gap, round } = NOTCH;
  const cut = dot + gap;
  const inner = radius - round;
  const outer = cut + round;
  const apart = Math.hypot(center - radius, center - radius);
  const along = (inner * inner - outer * outer + apart * apart) / (2 * apart);
  const across = Math.sqrt(inner * inner - along * along);
  const unit = (center - radius) / apart;
  const foot = radius + along * unit;
  const [upper, lower] = [
    { x: foot + across * unit, y: foot - across * unit },
    { x: foot - across * unit, y: foot + across * unit },
  ].map((at) => ({
    onCircle: {
      x: radius + ((at.x - radius) * radius) / inner,
      y: radius + ((at.y - radius) * radius) / inner,
    },
    onBite: {
      x: center + ((at.x - center) * cut) / outer,
      y: center + ((at.y - center) * cut) / outer,
    },
  }));
  if (!upper || !lower) return '';
  const at = (point: { readonly x: number; readonly y: number }): string =>
    `${point.x.toFixed(3)} ${point.y.toFixed(3)}`;
  return [
    `M${at(lower.onCircle)}`,
    `A${String(radius)} ${String(radius)} 0 1 1 ${at(upper.onCircle)}`,
    `A${String(round)} ${String(round)} 0 0 1 ${at(upper.onBite)}`,
    `A${String(cut)} ${String(cut)} 0 0 0 ${at(lower.onBite)}`,
    `A${String(round)} ${String(round)} 0 0 1 ${at(lower.onCircle)}`,
    'Z',
  ].join('');
}

const NOTCHED_CIRCLE_PATH = notchedCirclePath();

/**
 * The agents step's list: one column of rows, 4px apart, each with 16px of
 * padding that hangs outside the panel's inset so the marks sit on its edge.
 * Raised rows are at one height: a later card covers the shadow of the card
 * above it, so no card casts a shadow onto another.
 */
export function OnboardingAgentList({
  'aria-label': ariaLabel,
  title,
  children,
}: {
  readonly 'aria-label': string;
  /**
   * The group's subtitle, which also names it; lists after the first are
   * set apart by the parent's gap.
   */
  readonly title?: string;
  readonly children: ReactNode;
}): JSX.Element {
  const titleId = useId();
  return (
    <div
      role="group"
      aria-label={title === undefined ? ariaLabel : undefined}
      aria-labelledby={title === undefined ? undefined : titleId}
      className={`-mx-4 grid shrink-0 grid-cols-1 gap-1 ${title === undefined ? '-mt-4' : ''}`}
    >
      {title !== undefined && (
        <p id={titleId} className="px-4 pb-1 text-xs fg-tertiary">
          {title}
        </p>
      )}
      {children}
    </div>
  );
}

/**
 * One agent in the agents step's list, in every state its connection goes
 * through, without leaving the list:
 * - Not connected, the row is one button: the mark and the name, with a plus
 *   at the trailing edge on hover and focus.
 * - Connecting, a ring outside the mark counts or turns, one line says where
 *   it stands, and the step's button and a ⋯ menu (Cancel) sit at the
 *   trailing edge. A step that needs the person lifts the row onto a card; a
 *   code to type opens under its line.
 * - Connected, the disc takes the contrast fill with a green dot on its
 *   corner, one line says who is signed in, and a press opens its menu.
 *
 * Every plain row is 68px, so the list does not move as rows connect; a row
 * that was taller closes to that from where it was.
 */
export function OnboardingAgentRow({
  name,
  mark,
  fill,
  state,
  privateName = false,
  labelName,
  'data-testid': testId,
}: OnboardingAgentRowProps): JSX.Element {
  // What the row was a moment ago: a press opens the connecting row, and a
  // connection that ends connected arrives. A row that is only drawn again
  // (the step was left and come back to) starts with nothing to play.
  const [last, setLast] = useState(state.kind);
  const [motion, setMotion] = useState<
    'none' | 'entering' | 'arrived' | 'arrived-from-card'
  >('none');
  // The last state with something to go back from, kept for the moment the
  // row goes back: a cancelled connection or a disconnected agent plays its
  // way out in the row it had, then the plain row takes its place.
  const [held, setHeld] = useState<OnboardingAgentRowState>(state);
  useEffect(() => {
    if (state.kind !== 'idle' && state.kind !== 'checking') setHeld(state);
  }, [state]);
  const [leaving, setLeaving] = useState<OnboardingAgentRowState | null>(null);
  if (last !== state.kind) {
    setLast(state.kind);
    const wasRaised =
      held.kind === 'failed' || (held.kind === 'connecting' && held.asks);
    setMotion(
      state.kind === 'connecting' && last === 'idle'
        ? 'entering'
        : state.kind === 'connected' &&
            (last === 'connecting' || last === 'failed')
          ? wasRaised
            ? 'arrived-from-card'
            : 'arrived'
          : 'none',
    );
    setLeaving(
      (state.kind === 'idle' || state.kind === 'checking') &&
        (last === 'connecting' || last === 'failed' || last === 'connected') &&
        !prefersReducedMotion()
        ? held
        : null,
    );
  }
  useEffect(() => {
    if (leaving === null) return undefined;
    const timer = window.setTimeout(() => setLeaving(null), LEAVE_MS);
    return (): void => window.clearTimeout(timer);
  }, [leaving]);
  const shown = leaving ?? state;
  // A taller row (connecting, lifted, with a code) closes from its height to
  // the plain row's, so the rows under it slide up and do not jump. Only the
  // box changes height; the row inside keeps its place at the top.
  const boxRef = useRef<HTMLDivElement | null>(null);
  const heightRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    const before = heightRef.current;
    const own = box.getBoundingClientRect().height;
    heightRef.current = own;
    if (before === null || before <= own + 1 || prefersReducedMotion())
      return undefined;
    const closing = box.animate(
      [{ height: `${String(before)}px` }, { height: `${String(own)}px` }],
      { duration: 200, easing: drawerEasing(box) },
    );
    return (): void => closing.cancel();
  }, [shown.kind]);
  return (
    <NamePrivacy.Provider
      value={
        privateName
          ? { mask: REPLAY_MASK_CLASS, label: labelName ?? 'this agent' }
          : { mask: '', label: null }
      }
    >
      <div
        ref={boxRef}
        className={privateName ? AUTOCAPTURE_IGNORE_CLASS : undefined}
        data-testid={testId}
        data-agent-state={state.kind}
      >
        {shown.kind === 'connecting' || shown.kind === 'failed' ? (
          <ConnectingRow
            name={name}
            mark={mark}
            state={shown}
            entering={motion === 'entering' && leaving === null}
            closing={leaving !== null}
          />
        ) : shown.kind === 'connected' ? (
          <ConnectedRow
            name={name}
            mark={mark}
            fill={fill}
            line={shown.line}
            menu={shown.menu}
            arrived={
              leaving === null &&
              (motion === 'arrived' || motion === 'arrived-from-card')
            }
            fromCard={leaving === null && motion === 'arrived-from-card'}
            departing={leaving !== null}
          />
        ) : (
          <button
            type="button"
            disabled={
              state.kind === 'checking' ||
              (state.kind === 'idle' && state.waiting !== undefined)
            }
            aria-busy={state.kind === 'checking'}
            onClick={state.kind === 'idle' ? state.onConnect : undefined}
            className={`${ROW_BOX_CLASS} ${ROW_PRESS_CLASS} disabled:hover:bg-transparent`}
          >
            <span
              className={`${MARK_CLASS} bg-subtle fg-primary group-hover/card:bg-muted`}
            >
              <span className="flex size-6 items-center justify-center">
                {mark}
              </span>
            </span>
            <span className="block min-w-0 flex-1">
              <span
                className={`block truncate text-s font-medium fg-primary ${privateName ? REPLAY_MASK_CLASS : ''}`}
              >
                {name}
              </span>
              {state.kind === 'checking' && (
                // Measured from a short account line, so the row keeps its
                // shape when the real line arrives.
                <span className="block pt-0.5 text-xs">
                  <InlineMeasuredSkeleton>
                    name@example.com
                  </InlineMeasuredSkeleton>
                </span>
              )}
              {state.kind === 'idle' &&
                (state.waiting ?? state.line) !== undefined && (
                  <span className="block truncate pt-0.5 text-xs fg-tertiary">
                    {state.waiting ?? state.line}
                  </span>
                )}
            </span>
            {state.kind === 'idle' && state.waiting === undefined && (
              // What a press does, shown only on hover and focus, in the
              // column a connected row's ⋯ takes.
              <span className="flex w-7 shrink-0 justify-center opacity-0 fg-primary group-hover/card:opacity-100 group-focus-visible/card:opacity-100">
                <PlusIcon size="sm" aria-hidden="true" />
              </span>
            )}
          </button>
        )}
      </div>
    </NamePrivacy.Provider>
  );
}

function ConnectedRow({
  name,
  mark,
  fill,
  line,
  menu,
  arrived,
  fromCard,
  departing,
}: {
  readonly name: string;
  readonly mark: ReactNode;
  readonly fill: string | undefined;
  readonly line: ReactNode;
  readonly menu: readonly DetailMoreMenuItem[];
  readonly arrived: boolean;
  /** It arrives from a raised card, which fades as it does. */
  readonly fromCard: boolean;
  /**
   * It was disconnected: the fill, the dot and the line go, and the name
   * moves to where the plain row has it, before that row replaces it.
   */
  readonly departing: boolean;
}): JSX.Element {
  const labelName = useLabelName(name);
  const nameMask = useContext(NamePrivacy).mask;
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const menuId = useId();
  return (
    <div className="relative">
      {fromCard && (
        <span aria-hidden className={`${ARRIVE_CARD} ${LIFTED_CARD_CLASS}`} />
      )}
      <button
        ref={rowRef}
        type="button"
        inert={departing}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(): void => setOpen((current) => !current)}
        className={`${ROW_BOX_CLASS} ${ROW_PRESS_CLASS} aria-expanded:bg-subtle`}
      >
        <span
          className={`${MARK_CLASS} transition-colors duration-200 ease-drawer ${departing ? 'fg-primary' : fill === undefined ? '[color:var(--bg-base)]' : 'fg-emphasis'}`}
        >
          {arrived && <span aria-hidden className={ARRIVE_UNDER} />}
          {/* The plain circle the fill gives way to on the way out. */}
          <span
            aria-hidden
            className={`absolute inset-0 rounded-full bg-subtle ${FADE} ${departing ? '' : 'opacity-0'}`}
          />
          <svg
            aria-hidden
            viewBox="0 0 36 36"
            className={`absolute inset-0 size-full fg-primary ${arrived ? ARRIVE_MARK : FADE} ${departing ? 'opacity-0' : ''}`}
            style={fill === undefined ? undefined : { color: fill }}
          >
            <path d={NOTCHED_CIRCLE_PATH} fill="currentColor" />
          </svg>
          <span
            className={`relative flex size-6 items-center justify-center ${arrived ? ARRIVE_MARK : ''}`}
          >
            {mark}
          </span>
          {/* Connected: a 10px dot in the success ink, in the bite cut from
              the disc. */}
          <span
            role="img"
            aria-label="Connected"
            className={`pointer-events-none absolute left-7 top-7 flex size-2.5 fg-success ${arrived ? ARRIVE_DOT : 'transition-[opacity,scale] duration-150 ease-drawer'} ${departing ? 'opacity-0 motion-safe:scale-50' : ''}`}
          >
            <svg aria-hidden viewBox="0 0 10 10" className="size-full">
              <circle cx={5} cy={5} r={NOTCH.dot} fill="currentColor" />
            </svg>
          </span>
        </span>
        <span className="block min-w-0 flex-1">
          <span
            className={`block truncate text-s font-medium fg-primary ${nameMask} ${NAME_MOVE} ${departing && line !== undefined && line !== null ? NAME_DOWN : ''}`}
          >
            {name}
          </span>
          {line !== undefined && line !== null && (
            <span
              // Who is signed in is personal: kept out of session replay.
              className={`block truncate pt-0.5 text-xs fg-secondary ${REPLAY_BLOCK_CLASS} ${arrived ? LINE_ENTER : FADE} ${departing ? 'opacity-0' : ''}`}
            >
              {line}
            </span>
          )}
        </span>
        <span
          ref={anchorRef}
          className="flex w-7 shrink-0 justify-center opacity-0 fg-primary group-hover/card:opacity-100 group-focus-visible/card:opacity-100 group-aria-expanded/card:opacity-100"
        >
          <MoreHorizontalIcon size="sm" aria-hidden="true" />
        </span>
      </button>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={`Actions for ${labelName}`}
        className="min-w-44 max-w-64"
      >
        <DetailMoreMenuRows
          items={menu}
          onClose={(): void => {
            setOpen(false);
            rowRef.current?.focus({ preventScroll: true });
          }}
        />
      </Menu>
    </div>
  );
}

/** A connecting row's ⋯: the step's other ways on, then Cancel. */
function ConnectingMenu({
  name,
  more = [],
  cancel,
}: {
  readonly name: string;
  readonly more?: readonly OnboardingAgentOption[];
  readonly cancel?: () => void;
}): JSX.Element | null {
  const labelName = useLabelName(name);
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const menuId = useId();
  const items: DetailMoreMenuItem[] = [
    ...more.map((option) => ({
      id: option.id,
      label: option.label,
      icon: option.icon,
      testId: `connecting-menu-${option.id}`,
      onSelect: option.run,
    })),
    ...(cancel === undefined
      ? []
      : [
          {
            id: 'cancel',
            label: 'Cancel',
            icon: <CloseIcon size="md" />,
            testId: 'connecting-menu-cancel',
            onSelect: cancel,
          },
        ]),
  ];
  if (items.length === 0) return null;
  return (
    <>
      <span ref={anchorRef} className="flex">
        <Button
          iconOnly
          size="compact"
          variant="ghost"
          aria-label={`More for ${labelName}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-testid="connecting-menu"
          onClick={(): void => setOpen((current) => !current)}
        >
          <MoreHorizontalIcon
            size="sm"
            aria-hidden="true"
            className="fg-primary"
          />
        </Button>
      </span>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={`More for ${labelName}`}
        className="min-w-44 max-w-64"
      >
        <DetailMoreMenuRows
          items={items}
          onClose={(): void => setOpen(false)}
        />
      </Menu>
    </>
  );
}

function ConnectingRow({
  name,
  mark,
  state,
  entering,
  closing,
}: {
  readonly name: string;
  readonly mark: ReactNode;
  readonly state: Extract<
    OnboardingAgentRowState,
    { readonly kind: 'connecting' | 'failed' }
  >;
  readonly entering: boolean;
  /**
   * It was cancelled: the card fades, the ring and the line go, what opened
   * under it folds away and the name moves to the plain row's place, before
   * that row replaces it.
   */
  readonly closing: boolean;
}): JSX.Element {
  const labelName = useLabelName(name);
  const nameMask = useContext(NamePrivacy).mask;
  const failed = state.kind === 'failed';
  const progress = failed ? undefined : state;
  const asks = failed || progress?.asks === true;
  const turning = !failed && progress?.progress === undefined;
  const arc = RING.around * Math.min(Math.max(progress?.progress ?? 0, 0), 1);
  const code = progress?.code;
  // Whether the row has painted once. A row that was just pressed opens from
  // closed; one only drawn again does not play its arrivals a second time.
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setPainted(true));
    return (): void => window.cancelAnimationFrame(frame);
  }, []);
  const arrives = entering || painted;
  const open = code !== undefined && (painted || !entering) && !closing;
  const unfolded = (painted || !entering) && !closing;
  // The code stays while its part folds away.
  const [keptCode, setKeptCode] = useState(code?.value);
  if (code !== undefined && code.value !== keptCode) setKeptCode(code.value);
  // A row that grows brings itself into the list's view when it is partly
  // in view and cut, so its buttons are never out of sight.
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const card = cardRef.current;
    const area = card?.closest('[data-overlay-scroll-area]');
    if (!card || !area) return undefined;
    let lastHeight = 0;
    const follow = new ResizeObserver(() => {
      const box = card.getBoundingClientRect();
      const grew = box.height - lastHeight;
      lastHeight = box.height;
      if (grew <= 0) return;
      const view = area.getBoundingClientRect();
      const inView = box.top < view.bottom && box.bottom > view.top;
      const cut = box.bottom > view.bottom - 16 || box.top < view.top;
      if (!inView || !cut) return;
      card.scrollIntoView({
        block: 'nearest',
        behavior: grew > 24 && !prefersReducedMotion() ? 'smooth' : 'auto',
      });
    });
    follow.observe(card);
    return (): void => follow.disconnect();
  }, []);
  const action = failed
    ? { label: 'Try again', run: state.retry }
    : progress?.action;
  const line = failed ? state.message : (progress?.status ?? '');
  // A step the app runs by itself (a download) has nothing else on the row
  // to press, so its Cancel stays in sight instead of under ⋯.
  const shownCancel = !failed && !asks ? state.cancel : undefined;
  const collapse =
    progress?.collapsible === true && !closing ? state.cancel : undefined;
  return (
    <div
      ref={cardRef}
      role="group"
      aria-label={`Connecting ${labelName}`}
      data-asks={asks}
      inert={closing}
      className="relative scroll-my-4 rounded-lg"
    >
      <span
        aria-hidden
        className={`pointer-events-none absolute inset-0 ${LIFTED_CARD_CLASS} ${FADE} ${asks && !closing ? '' : 'opacity-0'} ${entering ? 'starting:opacity-0' : ''}`}
      />
      {/* Top-aligned, so the first two lines stay put as the row grows; the
          mark's 2px offset puts it where centring puts it in a 68px row. */}
      <div
        className={`relative flex min-h-17 items-start gap-4 px-4 py-3.5 ${collapse === undefined ? '' : 'cursor-pointer'}`}
        // A pointer shortcut: Cancel in the ⋯ menu does the same from the
        // keyboard. Presses on the row's own controls are theirs, and a
        // click that ends a text selection is a selection, not a fold.
        onClick={
          collapse === undefined
            ? undefined
            : (event): void => {
                if (
                  (event.target instanceof Element &&
                    event.target.closest('button, a, input, [role="menu"]')) ||
                  window.getSelection()?.isCollapsed === false
                )
                  return;
                collapse();
              }
        }
      >
        {/* The ring is drawn, not announced: the line under the name says
            where the connection stands, and is read out as it changes. */}
        <span className={`${MARK_CLASS} mt-0.5 bg-subtle fg-primary`}>
          {!failed && (
            // A faint track, the arc that counts and the arc that turns; the
            // two arcs cross-fade, so a download becoming a wait is one ring
            // changing.
            <span
              aria-hidden
              className={`pointer-events-none absolute -inset-1 ${entering ? RING_ENTER : FADE} ${closing ? 'opacity-0' : ''}`}
            >
              <svg
                viewBox={`0 0 ${String(RING.box)} ${String(RING.box)}`}
                fill="none"
                className="absolute inset-0 size-full -rotate-90"
              >
                <circle
                  cx={RING.box / 2}
                  cy={RING.box / 2}
                  r={RING.radius}
                  stroke="currentColor"
                  strokeWidth={2}
                  className="[color:var(--bg-muted)]"
                />
                <circle
                  cx={RING.box / 2}
                  cy={RING.box / 2}
                  r={RING.radius}
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  className={`transition-[stroke-dasharray,opacity] duration-300 ease-drawer motion-reduce:transition-none ${turning || arc === 0 ? 'opacity-0' : ''}`}
                  style={{
                    strokeDasharray: `${String(arc)} ${String(RING.around - arc)}`,
                  }}
                />
              </svg>
              <svg
                viewBox={`0 0 ${String(RING.box)} ${String(RING.box)}`}
                fill="none"
                className={`absolute inset-0 size-full animate-spin motion-reduce:animate-none ${FADE} ${turning ? '' : 'opacity-0'}`}
                // Hidden, it holds still where it stopped.
                style={{ animationPlayState: turning ? 'running' : 'paused' }}
              >
                <circle
                  cx={RING.box / 2}
                  cy={RING.box / 2}
                  r={RING.radius}
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeDasharray={`${String(RING.around / 4)} ${String((RING.around * 3) / 4)}`}
                />
              </svg>
            </span>
          )}
          <span className="relative flex size-6 items-center justify-center">
            {mark}
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-4">
            <span className="block min-w-0 flex-1">
              <span
                className={`block truncate text-s font-medium fg-primary ${nameMask} ${entering ? NAME_ENTER : NAME_MOVE} ${closing ? NAME_DOWN : ''}`}
              >
                {name}
              </span>
              <span
                key={line}
                role={failed ? 'alert' : undefined}
                aria-live={failed ? undefined : 'polite'}
                className={`block truncate pt-0.5 text-xs ${failed ? 'fg-warning' : 'fg-secondary'} ${arrives && !closing ? LINE_ENTER : FADE} ${closing ? 'opacity-0' : ''}`}
              >
                {line}
              </span>
            </span>
            <span
              className={`flex shrink-0 items-center gap-1 ${FADE} ${closing ? 'opacity-0' : ''}`}
            >
              {progress?.control !== undefined && (
                <span className={`flex ${arrives ? BUTTON_ENTER : ''}`}>
                  {progress.control}
                </span>
              )}
              {action !== undefined && (
                <span
                  key={action.label}
                  className={`flex ${arrives ? BUTTON_ENTER : ''}`}
                >
                  <Button size="compact" variant="primary" onClick={action.run}>
                    {action.label}
                  </Button>
                </span>
              )}
              {shownCancel !== undefined && (
                <Button size="compact" onClick={shownCancel}>
                  Cancel
                </Button>
              )}
              <ConnectingMenu
                name={name}
                more={progress?.more}
                cancel={shownCancel === undefined ? state.cancel : undefined}
              />
            </span>
          </div>
          {/* A code to type opens under the line; the grid row eases between
              no height and the code's, and the rows under it move with it. */}
          <div
            inert={!open}
            className="grid transition-[grid-template-rows] duration-200 ease-drawer motion-reduce:transition-none"
            style={{ gridTemplateRows: open ? '1fr' : '0fr' }}
          >
            <div className="min-h-0 overflow-hidden focus-rings-inset">
              {keptCode !== undefined && (
                <span
                  className={`flex items-center gap-1 pb-0.5 pt-2 text-xs ${FADE} ${open ? '' : 'opacity-0'}`}
                >
                  {/* The code is a live sign-in secret. */}
                  <code
                    className={`rounded-sm bg-muted px-1.5 py-0.5 font-mono tracking-wider fg-primary ${REPLAY_BLOCK_CLASS}`}
                  >
                    {keptCode}
                  </code>
                  <CopyButton
                    value={keptCode}
                    size="compact"
                    glyphSize="xs"
                    ariaLabel="Copy code"
                    dataTestId="connecting-copy"
                  />
                </span>
              )}
            </div>
          </div>
        </div>
      </div>
      {progress?.expanded !== undefined && (
        // What cannot sit in a line opens under the row, and folds away
        // again when the row goes back.
        <div
          inert={!unfolded}
          className="grid transition-[grid-template-rows] duration-200 ease-drawer motion-reduce:transition-none"
          style={{ gridTemplateRows: unfolded ? '1fr' : '0fr' }}
        >
          <div className="min-h-0 overflow-hidden focus-rings-inset">
            <div
              className={`relative flex flex-col gap-3 pl-17 pr-4 ${FADE} ${unfolded ? '' : 'opacity-0'}`}
            >
              <AgentRowClosing.Provider value={closing}>
                {progress.expanded}
              </AgentRowClosing.Provider>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
