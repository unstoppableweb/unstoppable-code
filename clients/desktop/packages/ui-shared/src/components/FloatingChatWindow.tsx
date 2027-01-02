import { ControlButton } from '../primitives/Button';
import {
  useRef,
  useState,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  CheckIcon,
  CloseMediumIcon,
  EditBigIcon,
  ExternalIcon,
  MinusIcon,
} from '../icons/AppIcons';
import { MenuItem } from '../primitives/MenuItem';
import { Menu } from '../primitives/Menu';
import { PickerTriggerChevron } from '../primitives/PickerParts';
import { TitlebarIconButton } from './TitlebarIconButton';
import { Heading } from '../primitives/Heading';
import { ListRow } from '../primitives/ListRow';

export type FloatingChatWindowSurface = 'panel' | 'card';

export interface FloatingChatSwitcher {
  items: readonly FloatingChatRecentItem[];
  activeId: string | null;
  onSelect: (id: string) => void;
}

export interface FloatingChatWindowSize {
  width: number;
  height: number;
}

export interface FloatingChatWindowResize {
  minWidth: number;
  minHeight: number;
  maxWidth: number;
  maxHeight: number;
  onResize: (size: FloatingChatWindowSize) => void;
  pageZoom?: () => number;
}

export interface FloatingChatWindowProps {
  title: string;
  surface: FloatingChatWindowSurface;
  switcher?: FloatingChatSwitcher;
  resize?: FloatingChatWindowResize;
  onNewChat?: () => void;
  onExpand: () => void;
  onMinimize: () => void;
  onClose?: () => void;
  children: ReactNode;
  dataTestId?: string;
}

const SURFACE_CLASS_NAMES: Record<FloatingChatWindowSurface, string> = {
  panel: 'h-full w-full rounded-2xl',
  card: 'fixed bottom-4 right-4 z-drawer h-160 max-h-[calc(100vh-32px)] w-100 max-w-[calc(100vw-32px)] rounded-2xl shadow-xl',
};

export function FloatingChatWindow({
  title,
  surface,
  onNewChat,
  onExpand,
  onMinimize,
  onClose,
  switcher,
  resize,
  children,
  dataTestId = 'floating-chat-window',
}: FloatingChatWindowProps): JSX.Element {
  return (
    <section
      aria-label={title}
      data-testid={dataTestId}
      data-surface={surface}
      className={`relative flex min-h-0 flex-col overflow-hidden bg-tertiary [--bg-base:var(--bg-tertiary)] [--bg-raised:var(--bg-quaternary)] [--bg-composer:var(--bg-quaternary)] ${SURFACE_CLASS_NAMES[surface]}`}
    >
      <header
        data-testid={`${dataTestId}-header`}
        className="flex h-11 shrink-0 select-none items-center gap-1 pl-4 pr-2"
      >
        {switcher && switcher.items.length > 0 ? (
          <div className="flex min-w-0 flex-1">
            <FloatingChatTitleMenu
              title={title}
              switcher={switcher}
              dataTestId={dataTestId}
            />
          </div>
        ) : (
          <Heading
            level={2}
            variant="sidebar"
            tone="muted"
            truncate
            data-testid={`${dataTestId}-title`}
            className="min-w-0 flex-1"
          >
            {title}
          </Heading>
        )}
        {onNewChat && (
          <TitlebarIconButton
            coarsePointerTarget
            icon={EditBigIcon}
            aria-label="New chat"
            onClick={onNewChat}
          />
        )}
        <TitlebarIconButton
          coarsePointerTarget
          icon={ExternalIcon}
          aria-label="Open full window"
          onClick={onExpand}
        />
        <TitlebarIconButton
          coarsePointerTarget
          icon={MinusIcon}
          aria-label="Minimize"
          onClick={onMinimize}
        />
        {onClose && (
          <TitlebarIconButton
            coarsePointerTarget
            icon={CloseMediumIcon}
            aria-label="Close"
            onClick={onClose}
          />
        )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      <div
        aria-hidden="true"
        data-testid={`${dataTestId}-header-fade`}
        className="pointer-events-none absolute left-0 right-[var(--canopy-scrollbar-rail-size)] top-11 z-30 h-6 bg-gradient-to-b from-base to-transparent"
      />
      {surface === 'panel' && (
        <div
          aria-hidden="true"
          data-testid={`${dataTestId}-edge`}
          className="pointer-events-none absolute inset-0 z-30 rounded-2xl shadow-xl"
        />
      )}
      {resize && (
        <FloatingChatResizeHandles resize={resize} dataTestId={dataTestId} />
      )}
    </section>
  );
}

type ResizeEdge = 'top' | 'left' | 'top-left';

const RESIZE_HANDLE_CLASS_NAMES: Record<ResizeEdge, string> = {
  top: 'inset-x-4 top-0 h-1.5 cursor-ns-resize',
  left: 'inset-y-4 left-0 w-1.5 cursor-ew-resize',
  'top-left': 'left-0 top-0 size-4 cursor-nwse-resize',
};

function FloatingChatResizeHandles({
  resize,
  dataTestId,
}: {
  resize: FloatingChatWindowResize;
  dataTestId: string;
}): JSX.Element {
  const drag = useRef<{
    edge: ResizeEdge;
    x: number;
    y: number;
    width: number;
    height: number;
    zoom: number;
  } | null>(null);
  const frame = useRef<number | null>(null);
  const pending = useRef<FloatingChatWindowSize | null>(null);
  const clamp = (value: number, min: number, max: number): number =>
    Math.round(Math.min(max, Math.max(min, value)));
  const flush = (): void => {
    frame.current = null;
    if (pending.current) resize.onResize(pending.current);
    pending.current = null;
  };
  const start =
    (edge: ResizeEdge) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return;
      const frameElement = event.currentTarget.closest('section');
      if (!frameElement) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const rect = frameElement.getBoundingClientRect();
      const zoom = resize.pageZoom?.() ?? 1;
      drag.current = {
        edge,
        x: event.screenX,
        y: event.screenY,
        width: rect.width,
        height: rect.height,
        zoom: Number.isFinite(zoom) && zoom > 0 ? zoom : 1,
      };
    };
  const move = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const current = drag.current;
    if (!current) return;
    const resizesWidth = current.edge !== 'top';
    const resizesHeight = current.edge !== 'left';
    pending.current = {
      width: resizesWidth
        ? clamp(
            current.width + (current.x - event.screenX) / current.zoom,
            resize.minWidth,
            resize.maxWidth,
          )
        : Math.round(current.width),
      height: resizesHeight
        ? clamp(
            current.height + (current.y - event.screenY) / current.zoom,
            resize.minHeight,
            resize.maxHeight,
          )
        : Math.round(current.height),
    };
    frame.current ??= window.requestAnimationFrame(flush);
  };
  const end = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!drag.current) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (frame.current !== null) {
      window.cancelAnimationFrame(frame.current);
      flush();
    }
  };
  return (
    <>
      {(['top', 'left', 'top-left'] as const).map((edge) => (
        <div
          key={edge}
          aria-hidden="true"
          data-testid={`${dataTestId}-resize-${edge}`}
          className={`absolute z-40 touch-none ${RESIZE_HANDLE_CLASS_NAMES[edge]}`}
          onPointerDown={start(edge)}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
        />
      ))}
    </>
  );
}

const SWITCHER_MENU_MAX_HEIGHT = 360;

function FloatingChatTitleMenu({
  title,
  switcher,
  dataTestId,
}: {
  title: string;
  switcher: FloatingChatSwitcher;
  dataTestId: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const choose = (action: () => void): void => {
    setOpen(false);
    action();
  };
  return (
    <>
      <Heading level={2} variant="sidebar" className="-ml-1.5 flex min-w-0">
        <ControlButton
          ref={triggerRef}
          type="button"
          data-testid={`${dataTestId}-title`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(): void => setOpen((wasOpen) => !wasOpen)}
          presentation="bar-picker"
          appearance={{}}
        >
          <span className="min-w-0 truncate">{title}</span>
          <PickerTriggerChevron open={open} />
        </ControlButton>
      </Heading>
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-left"
        aria-label="Switch chat"
        data-testid={`${dataTestId}-chats`}
        heightLimit={SWITCHER_MENU_MAX_HEIGHT}
        className="w-72 max-w-[calc(100vw-32px)] overflow-y-auto"
      >
        {switcher.items.map((item) => {
          const active = item.id === switcher.activeId;
          return (
            <MenuItem
              key={item.id}
              role="menuitemradio"
              aria-checked={active}
              data-testid={`${dataTestId}-chat`}
              onClick={(): void => choose(() => switcher.onSelect(item.id))}
            >
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              {active ? (
                <CheckIcon size="sm" aria-hidden="true" className="shrink-0" />
              ) : (
                <span className="shrink-0 text-xs fg-tertiary">
                  {item.timeLabel}
                </span>
              )}
            </MenuItem>
          );
        })}
      </Menu>
    </>
  );
}

export interface FloatingChatRecentItem {
  id: string;
  title: string;
  timeLabel: string;
}

export interface FloatingChatRecentListProps {
  items: readonly FloatingChatRecentItem[];
  onSelect: (id: string) => void;
}

export function FloatingChatRecentList({
  items,
  onSelect,
}: FloatingChatRecentListProps): JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <nav
      aria-label="Recent chats"
      data-testid="floating-chat-recent"
      className="flex flex-col text-s"
    >
      <div className="px-2 pb-2">
        <Heading level={3} variant="title">
          Recent chats
        </Heading>
      </div>
      {items.map((item) => (
        <ListRow
          key={item.id}
          data-testid="floating-chat-recent-item"
          onClick={(): void => onSelect(item.id)}
          trailing={item.timeLabel}
        >
          {item.title}
        </ListRow>
      ))}
    </nav>
  );
}
