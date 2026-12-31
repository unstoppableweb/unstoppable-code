import { ControlButton } from './Button';
import type { SpaceRole } from './Stack';
import {
  createContext,
  useState,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { ChevronRightMediumIcon } from '../icons/AppIcons';
import { Heading } from './Heading';

const SUBTITLE_GAP_CLASS: Readonly<Record<SpaceRole, string>> = {
  tight: 'gap-y-1',
  inline: 'gap-y-2',
  item: 'gap-y-3',
  group: 'gap-y-4',
  block: 'gap-y-5',
  section: 'gap-y-6',
  page: 'gap-y-8',
  hero: 'gap-y-10',
};

export type CollapsedIconColor = 'amber' | 'blue' | 'muted';

export const PanelSectionHeaderActionSlotContext =
  createContext<HTMLElement | null>(null);

export type PanelSectionHeaderProps = Record<string, unknown>;

export interface PanelSectionProps {
  icon: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  subtitleInline?: boolean;
  subtitleGap?: SpaceRole;
  children?: ReactNode;
  headerAction?: ReactNode;
  collapsedIconColor?: CollapsedIconColor;
  defaultCollapsed?: boolean;
  collapsible?: boolean;
  keepBodyMountedWhenCollapsed?: boolean;
  expandRequest?: number;
  headerProps?: PanelSectionHeaderProps;
  keyboardDragHandleProps?: ButtonHTMLAttributes<HTMLButtonElement>;
  keyboardDragHandleRef?: Ref<HTMLButtonElement>;
}

function getCollapsedIconColorClass(color: CollapsedIconColor): string {
  return color === 'amber' ? 'fg-warning' : 'fg-secondary';
}

export function PanelSection({
  icon,
  title,
  subtitle,
  subtitleInline = false,
  subtitleGap = 'tight',
  children,
  headerAction,
  collapsedIconColor = 'muted',
  defaultCollapsed = false,
  collapsible = true,
  keepBodyMountedWhenCollapsed = false,
  expandRequest,
  headerProps,
  keyboardDragHandleProps,
  keyboardDragHandleRef,
}: PanelSectionProps): JSX.Element {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [seenExpandRequest, setSeenExpandRequest] = useState(expandRequest);
  if (expandRequest !== seenExpandRequest) {
    setSeenExpandRequest(expandRequest);
    if (expandRequest !== undefined) setCollapsed(false);
  }
  const [headerActionSlot, setHeaderActionSlot] =
    useState<HTMLDivElement | null>(null);

  const iconColorClass =
    collapsible && collapsed
      ? getCollapsedIconColorClass(collapsedIconColor)
      : 'fg-secondary';

  const hasDraggable = headerProps !== undefined;
  const headerSpread: Record<string, unknown> = headerProps ?? {};
  const titleRowClassName = 'flex min-w-0 items-center gap-3 text-left';
  const titleText = typeof title === 'string' ? title : undefined;
  const titleIcon = (
    <span
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
      data-panel-section-icon
    >
      <span
        className={`inline-flex h-4 w-4 shrink-0 items-center justify-center [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0 ${iconColorClass}${
          collapsible ? ' group-hover/section-header:hidden' : ''
        }`}
        data-panel-section-leading-icon
      >
        {icon}
      </span>
      {collapsible && (
        <span
          className="hidden h-4 w-4 shrink-0 items-center justify-center fg-accent group-hover/section-header:inline-flex [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0"
          data-panel-section-hover-chevron
          aria-hidden="true"
        >
          <ChevronRightMediumIcon
            size="sm"
            className={`transition-transform duration-150 ease-out motion-reduce:transition-none ${
              !collapsed ? 'rotate-90' : ''
            }`}
          />
        </span>
      )}
    </span>
  );

  return (
    <section
      className={`rounded-lg bg-tertiary p-3 shadow-sm${collapsible && !collapsed ? ' flex flex-col gap-3' : ''}`}
      data-collapsible={collapsible ? 'true' : 'false'}
    >
      <div
        className={`group/section-header relative grid select-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 ${SUBTITLE_GAP_CLASS[subtitleGap]}${
          collapsible
            ? " cursor-pointer pointer-coarse:isolate pointer-coarse:before:absolute pointer-coarse:before:-inset-3 pointer-coarse:before:-z-10 pointer-coarse:before:content-['']"
            : ''
        }${hasDraggable ? ' active:cursor-grabbing' : ''}`}
        {...headerSpread}
        data-panel-section-header
        onClick={(): void => {
          if (collapsible) setCollapsed((previous) => !previous);
        }}
      >
        {keyboardDragHandleProps != null && (
          <ControlButton
            ref={keyboardDragHandleRef}
            type="button"
            presentation="panel-keyboard-drag"
            {...keyboardDragHandleProps}
          />
        )}
        {collapsible ? (
          <Heading
            level={3}
            variant="title"
            className="col-start-1 row-start-1 flex min-w-0"
          >
            <ControlButton
              type="button"
              presentation="section-heading-toggle"
              appearance={{ placement: 'heading' }}
              data-panel-section-title-row
              aria-expanded={!collapsed}
              onClick={(event): void => {
                event.stopPropagation();
                setCollapsed((previous) => !previous);
              }}
            >
              {titleIcon}
              <span
                className="min-w-0 flex-1 truncate"
                title={titleText}
                data-panel-section-title
              >
                {title}
              </span>
            </ControlButton>
          </Heading>
        ) : (
          <div
            className={`col-start-1 row-start-1 ${titleRowClassName}`}
            data-panel-section-title-row
          >
            {titleIcon}
            <Heading
              level={3}
              variant="title"
              truncate
              className="min-w-0 flex-1"
              title={titleText}
              data-panel-section-title
            >
              {title}
            </Heading>
          </div>
        )}
        <div
          ref={setHeaderActionSlot}
          className="col-start-2 row-start-1 -mr-1 flex h-0 shrink-0 self-center items-center gap-1"
          data-panel-section-controls
        >
          {subtitleInline && subtitle != null && (
            <span
              className="pr-2 whitespace-nowrap text-2xs font-normal fg-secondary"
              data-panel-section-subtitle
            >
              {subtitle}
            </span>
          )}
          {headerAction != null && (
            <div
              className="flex items-center"
              onClick={(e): void => e.stopPropagation()}
              onKeyDown={(e): void => e.stopPropagation()}
              onPointerDown={(e): void => e.stopPropagation()}
              role="presentation"
            >
              {headerAction}
            </div>
          )}
        </div>
        {!subtitleInline && subtitle != null && (
          <div
            className={`col-span-2 row-start-2 min-w-0 text-2xs font-normal fg-secondary ${collapsible ? 'pl-6' : 'pl-7'}`}
            data-panel-section-subtitle
          >
            {subtitle}
          </div>
        )}
        {collapsible && children != null && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute -left-3 -right-3 top-full h-[var(--default-border-width)] translate-y-3 bg-line-tertiary transition-opacity duration-200 ease-out motion-reduce:transition-none ${
              collapsed ? 'opacity-0' : 'opacity-100'
            }`}
            data-panel-section-divider
          />
        )}
      </div>
      {(!collapsible || !collapsed || keepBodyMountedWhenCollapsed) &&
        children != null && (
          <div
            hidden={collapsible && collapsed}
            className={`flex flex-col gap-3${collapsible ? ' pt-3.25' : ' pt-3 empty:hidden'}`}
            data-panel-section-body
          >
            <PanelSectionHeaderActionSlotContext.Provider
              value={headerActionSlot}
            >
              {children}
            </PanelSectionHeaderActionSlotContext.Provider>
          </div>
        )}
    </section>
  );
}
