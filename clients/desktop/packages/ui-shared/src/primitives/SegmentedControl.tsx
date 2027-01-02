import {
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type FocusEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { useFlipBox } from '../lib/flip-box';
import { SECONDARY_SURFACE_SHELL_CLASS } from '../lib/row-chips';
import { getWindow } from '../lib/window-registry';
import { Tooltip, type TooltipLink } from './Tooltip';
import { useSettingsRowDescriptionId } from './SettingsRowDescription';

export interface SegmentedControlOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly dataTestId?: string;
  readonly icon?: ReactNode;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly tooltip?: ReactNode;
  readonly tooltipLink?: TooltipLink;
  readonly describedBy?: string;
  readonly unavailable?: boolean;
  readonly onUnavailablePress?: () => void;
  readonly disabled?: boolean;
  readonly id?: string;
  readonly controls?: string;
}

export interface SegmentedControlProps<T extends string> {
  readonly value: T | null;
  readonly options: readonly SegmentedControlOption<T>[];
  readonly onChange: (next: T) => void;
  readonly activateSelectedOnNavigation?: boolean;
  readonly label: string;
  readonly semantics?: 'toggle' | 'radio' | 'tabs';
  readonly describedBy?: string;
  readonly width?: 'control' | 'fill' | 'content';
  readonly disabled?: boolean;
  readonly touchTarget?: boolean;
  readonly dataTestId?: string;
  readonly floating?: boolean;
  readonly animateSelection?: boolean;
}

const TRACK_CLASS_NAME =
  'relative inline-flex shrink-0 items-stretch gap-0.5 rounded-full p-0.5';

const TRACK_SURFACE_CLASS_NAME = {
  inline: 'h-7 bg-depth',
  floating:
    'h-8 bg-card shadow-sm *:opacity-60 hover:*:opacity-100 focus-within:*:opacity-100',
} as const;

const TRACK_WIDTH_CLASS_NAME = {
  control: 'min-w-52',
  fill: 'w-full',
  content: 'w-fit max-w-full',
} as const;

const SEGMENT_CORNER_CLASS_NAME = 'rounded-full';

const SEGMENT_PADDING_CLASS_NAME = 'px-3';

const ICON_SEGMENT_PADDING_CLASS_NAME = 'w-6 px-0';

function segmentClassName(
  selected: boolean,
  unavailable: boolean,
  iconOnly: boolean,
): string {
  return `focus-ring relative inline-flex flex-1 basis-0 items-center justify-center gap-1 whitespace-nowrap ${iconOnly ? ICON_SEGMENT_PADDING_CLASS_NAME : SEGMENT_PADDING_CLASS_NAME} text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${SEGMENT_CORNER_CLASS_NAME} ${
    selected ? 'fg-primary' : 'fg-secondary hover:fg-primary'
  }${unavailable ? ' cursor-not-allowed opacity-60' : ''}`;
}

function isHtmlElement(node: Element): node is HTMLElement {
  return 'offsetLeft' in node && 'offsetParent' in node;
}

function offsetLeftWithin(element: HTMLElement, track: HTMLElement): number {
  let left = 0;
  let node: Element | null = element;
  while (node && node !== track && isHtmlElement(node)) {
    left += node.offsetLeft;
    node = node.offsetParent;
  }
  return left;
}

interface SurfacePlacement {
  readonly left: number;
  readonly width: number;
  readonly slide: boolean;
}

function placeSurface(
  track: HTMLElement,
  slide: boolean,
  setSurface: Dispatch<SetStateAction<SurfacePlacement | null>>,
): void {
  const selected = track.querySelector('[data-segment-selected="true"]');
  const next =
    selected && isHtmlElement(selected)
      ? {
          left: offsetLeftWithin(selected, track),
          width: selected.offsetWidth,
          slide,
        }
      : null;
  setSurface((previous) =>
    previous &&
    next &&
    previous.left === next.left &&
    previous.width === next.width
      ? previous
      : next,
  );
}

function optionsLayoutKey(
  options: readonly SegmentedControlOption<string>[],
): string {
  return options
    .map((option) =>
      [option.value, option.label, option.tooltip ? 'tooltip' : ''].join(
        '\u0001',
      ),
    )
    .join('\u0000');
}

const SURFACE_SLIDE = {
  durationMs: 200,
  easing: 'cubic-bezier(0, 0, 0.2, 1)',
} as const;

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  activateSelectedOnNavigation = false,
  label,
  semantics = 'toggle',
  describedBy,
  width = 'control',
  disabled,
  touchTarget = false,
  dataTestId,
  floating = false,
  animateSelection = true,
}: SegmentedControlProps<T>): JSX.Element {
  const rowDescriptionId = useSettingsRowDescriptionId();
  const trackRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLSpanElement>(null);
  const [focusedValue, setFocusedValue] = useState<T | null>(null);
  const [surface, setSurface] = useState<SurfacePlacement | null>(null);
  useFlipBox(surfaceRef, { ...SURFACE_SLIDE, snap: surface?.slide !== true });
  const layoutKey = optionsLayoutKey(options);
  const measuredValueRef = useRef(value);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    placeSurface(
      track,
      animateSelection && measuredValueRef.current !== value,
      setSurface,
    );
    measuredValueRef.current = value;
  }, [value, layoutKey, animateSelection]);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return undefined;
    const view = getWindow(track);
    if (typeof view.ResizeObserver !== 'function') return undefined;
    const observer = new view.ResizeObserver(() =>
      placeSurface(track, false, setSurface),
    );
    observer.observe(track);
    for (const segment of track.querySelectorAll('[data-segment-index]')) {
      observer.observe(segment);
    }
    return (): void => observer.disconnect();
  }, [layoutKey]);

  const tabs = semantics === 'tabs';
  const radio = semantics === 'radio';
  const roving = tabs || radio;
  const enabledOptions = options.filter((option) => option.disabled !== true);
  const entryValue = enabledOptions.some((option) => option.value === value)
    ? value
    : enabledOptions[0]?.value;
  const tabbableValue = enabledOptions.some(
    (option) => option.value === focusedValue,
  )
    ? focusedValue
    : entryValue;
  const onTrackBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setFocusedValue(null);
    }
  };
  const onRovingKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    segmentValue: T,
  ): void => {
    const count = enabledOptions.length;
    const index = enabledOptions.findIndex(
      (option) => option.value === segmentValue,
    );
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
        next = (index + 1) % count;
        break;
      case 'ArrowLeft':
        next = (index - 1 + count) % count;
        break;
      case 'ArrowDown':
        if (!radio) return;
        next = (index + 1) % count;
        break;
      case 'ArrowUp':
        if (!radio) return;
        next = (index - 1 + count) % count;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = count - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const option = enabledOptions[next];
    if (option === undefined) return;
    const segments = trackRef.current?.querySelectorAll<HTMLButtonElement>(
      '[data-segment-index]',
    );
    segments?.[options.indexOf(option)]?.focus();
    if (
      option.unavailable !== true &&
      (option.value !== value || activateSelectedOnNavigation)
    ) {
      onChange(option.value);
    }
  };
  return (
    <div
      ref={trackRef}
      role={tabs ? 'tablist' : radio ? 'radiogroup' : 'group'}
      aria-label={label}
      aria-describedby={
        [describedBy, rowDescriptionId].filter(Boolean).join(' ') || undefined
      }
      onBlur={roving ? onTrackBlur : undefined}
      data-testid={dataTestId}
      className={`${TRACK_CLASS_NAME} ${TRACK_SURFACE_CLASS_NAME[floating ? 'floating' : 'inline']} ${TRACK_WIDTH_CLASS_NAME[width]}${touchTarget ? ' pointer-coarse:h-auto' : ''}`.trim()}
    >
      {surface && (
        <span
          ref={surfaceRef}
          aria-hidden="true"
          data-testid={dataTestId ? `${dataTestId}-indicator` : undefined}
          className={`absolute inset-y-0.5 origin-top-left ${SEGMENT_CORNER_CLASS_NAME} ${SECONDARY_SURFACE_SHELL_CLASS}`}
          style={{ left: surface.left, width: surface.width }}
        />
      )}
      {options.map((option, index) => {
        const selected = option.value === value;
        const unavailable = option.unavailable === true;
        const iconOnly = option.icon !== undefined;
        const semanticProps = tabs
          ? {
              role: 'tab',
              'aria-selected': selected,
              id: option.id,
              'aria-controls': option.controls,
            }
          : radio
            ? { role: 'radio', 'aria-checked': selected }
            : { 'aria-pressed': selected };
        const segment = (
          <button
            key={option.value}
            type="button"
            {...semanticProps}
            aria-label={iconOnly ? option.label : undefined}
            aria-describedby={option.describedBy}
            aria-disabled={unavailable || undefined}
            disabled={disabled || option.disabled}
            data-segment-selected={selected}
            data-segment-index={index}
            {...(roving
              ? {
                  tabIndex: option.value === tabbableValue ? 0 : -1,
                  onFocus: (): void => setFocusedValue(option.value),
                  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>): void =>
                    onRovingKeyDown(event, option.value),
                }
              : {})}
            data-testid={option.dataTestId}
            onClick={(): void => {
              if (unavailable) option.onUnavailablePress?.();
              else onChange(option.value);
            }}
            className={`${segmentClassName(selected, unavailable, iconOnly)} ${touchTarget ? 'pointer-coarse:min-h-11 pointer-coarse:min-w-11' : "before:absolute before:inset-0 before:content-[''] pointer-coarse:before:-inset-y-2.5"}`}
          >
            {iconOnly ? (
              option.icon
            ) : (
              <>
                {option.leading}
                {option.label}
                {option.trailing}
              </>
            )}
          </button>
        );
        return option.tooltip ? (
          <Tooltip
            key={option.value}
            label={option.tooltip}
            link={option.tooltipLink}
            showOnTouch={unavailable}
          >
            {segment}
          </Tooltip>
        ) : (
          segment
        );
      })}
    </div>
  );
}
