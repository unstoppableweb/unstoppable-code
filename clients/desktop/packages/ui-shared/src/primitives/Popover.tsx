'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  type JSX,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import {
  Menu,
  MenuPointAnchor,
  type MenuPlacement,
  type MenuPoint,
} from './Menu';
import { OverlayScrollArea } from './OverlayScrollArea';

interface PopoverBaseProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly 'data-testid'?: string;
  readonly id?: string;
  readonly placement?: MenuPlacement;
  readonly gap?: number;
  readonly width?: PopoverWidth;
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly outsidePressBoundaryRef?: RefObject<HTMLElement | null>;
  readonly closeOnOutsidePress?: boolean;
  readonly outsidePressSwallowsClick?: boolean;
  readonly inset?: 'section' | 'flush';
  readonly containEvents?: boolean;
  readonly motion?: 'enter' | 'none';
  readonly children: ReactNode;
}

interface PopoverAtControlProps extends PopoverBaseProps {
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly anchorPoint?: never;
  readonly anchorRect?: never;
  readonly ownerDocument?: Document;
}

interface PopoverAtPointProps extends PopoverBaseProps {
  readonly anchorRef?: never;
  readonly anchorRect?: never;
  readonly anchorPoint: MenuPoint;
  readonly ownerDocument: Document;
}

interface PopoverAtRectProps extends PopoverBaseProps {
  readonly anchorRef?: never;
  readonly anchorPoint?: never;
  readonly anchorRect: PopoverAnchorRect;
  readonly ownerDocument: Document;
}

export interface PopoverAnchorRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export type PopoverProps =
  | PopoverAtControlProps
  | PopoverAtPointProps
  | PopoverAtRectProps;

function stopAtSurface(event: SyntheticEvent): void {
  event.stopPropagation();
}

export type PopoverWidth = 'sm' | 'md' | 'lg' | 'xl' | 'content';

export function Popover(props: PopoverProps): JSX.Element {
  const {
    open,
    onOpenChange,
    placement = 'bottom-left',
    gap,
    width = 'md',
    initialFocusRef,
    returnFocusRef,
    outsidePressBoundaryRef,
    closeOnOutsidePress = true,
    outsidePressSwallowsClick = true,
    inset = 'section',
    containEvents = false,
    motion = 'enter',
    children,
    id,
  } = props;
  const pointAnchorRef = useRef<HTMLSpanElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const anchorRef = props.anchorRef ?? pointAnchorRef;
  const atPoint = props.anchorPoint !== undefined;
  const focusWasInside = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const atAnchorElement = props.anchorRef !== undefined;
  useLayoutEffect((): void => {
    if (!open || atAnchorElement) return;
    const doc =
      props.ownerDocument ??
      (typeof document === 'undefined' ? undefined : document);
    const active = doc?.activeElement;
    const View = doc?.defaultView?.HTMLElement;
    openerRef.current =
      View !== undefined && active instanceof View && active !== doc?.body
        ? active
        : null;
  }, [open, atAnchorElement, props.ownerDocument]);

  useEffect((): (() => void) | void => {
    if (!open) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    const doc = surface.ownerDocument;
    const track = (): void => {
      focusWasInside.current = surface.contains(doc.activeElement);
    };
    doc.addEventListener('focusin', track);
    track();
    return (): void => {
      doc.removeEventListener('focusin', track);
      const active = doc.activeElement;
      const lost =
        active === null || active === doc.body || surface.contains(active);
      if (focusWasInside.current && lost) {
        const opener = openerRef.current;
        (
          returnFocusRef?.current ??
          props.anchorRef?.current ??
          (opener?.isConnected ? opener : null)
        )?.focus({
          preventScroll: true,
        });
      }
      focusWasInside.current = false;
    };
  }, [open, props.anchorRef, returnFocusRef]);

  return (
    <>
      {props.anchorPoint !== undefined && open ? (
        <MenuPointAnchor
          ref={pointAnchorRef}
          x={props.anchorPoint.x}
          y={props.anchorPoint.y}
          ownerDocument={props.ownerDocument}
        />
      ) : null}
      {props.anchorRect !== undefined && open ? (
        <MenuPointAnchor
          ref={pointAnchorRef}
          x={props.anchorRect.left}
          y={props.anchorRect.top}
          width={props.anchorRect.width}
          height={props.anchorRect.height}
          ownerDocument={props.ownerDocument}
        />
      ) : null}
      <Menu
        ref={surfaceRef}
        open={open}
        onOpenChange={onOpenChange}
        anchorRef={anchorRef}
        {...(props.anchorPoint !== undefined
          ? { anchorPoint: props.anchorPoint }
          : {})}
        {...(props.ownerDocument !== undefined
          ? { ownerDocument: props.ownerDocument }
          : {})}
        {...(returnFocusRef ? { returnFocusRef } : {})}
        {...(initialFocusRef ? { initialFocusRef } : {})}
        {...(outsidePressBoundaryRef ? { outsidePressBoundaryRef } : {})}
        {...(gap === undefined ? {} : { gap })}
        closeOnWindowChange={atPoint}
        closeOnOutsidePress={closeOnOutsidePress}
        outsidePressSwallowsClick={outsidePressSwallowsClick}
        placement={placement}
        interaction="manual"
        contentViewportRef={viewportRef}
        trapFocus
        openOnArrowKeys={false}
        motion={motion}
        role="dialog"
        padding="none"
        id={id}
        aria-label={props['aria-label']}
        aria-labelledby={props['aria-labelledby']}
        data-testid={props['data-testid']}
        {...(containEvents
          ? {
              onPointerDown: stopAtSurface,
              onMouseDown: stopAtSurface,
              onMouseUp: stopAtSurface,
              onClick: stopAtSurface,
            }
          : {})}
        className={
          width === 'sm'
            ? 'flex w-56 flex-col overflow-hidden'
            : width === 'lg'
              ? 'flex w-80 flex-col overflow-hidden'
              : width === 'xl'
                ? 'flex w-90 flex-col overflow-hidden'
                : width === 'content'
                  ? 'flex w-max flex-col overflow-hidden'
                  : 'flex w-72 flex-col overflow-hidden'
        }
      >
        <OverlayScrollArea
          viewportRef={viewportRef}
          viewportClassName={
            inset === 'flush' ? 'overscroll-contain' : 'overscroll-contain p-3'
          }
          keyboardScrollLabel={props['aria-label'] ?? 'Details'}
          thumbEndInset={12}
        >
          {children}
        </OverlayScrollArea>
      </Menu>
    </>
  );
}
