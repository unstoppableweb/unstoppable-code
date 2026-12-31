'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import type {
  ButtonHTMLAttributes,
  CSSProperties,
  JSX,
  KeyboardEventHandler,
  PointerEventHandler,
  ReactNode,
} from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  PanelSection,
  type CollapsedIconColor,
  type SpaceRole,
} from '@canopy/ui-shared/components';

export interface SortableSectionProps {
  readonly id: string;
  readonly hiddenWhileMounted?: boolean;
  readonly title: ReactNode;
  readonly icon: ReactNode;
  readonly subtitle?: ReactNode;
  readonly subtitleInline?: boolean;
  readonly subtitleGap?: SpaceRole;
  readonly headerAction?: ReactNode;
  readonly collapsedIconColor?: CollapsedIconColor;
  readonly defaultCollapsed?: boolean;
  readonly collapsible?: boolean;
  readonly keepBodyMountedWhenCollapsed?: boolean;
  readonly expandRequest?: number;
  readonly actionCard?: boolean;
  readonly dataTestId?: string;
  readonly children?: ReactNode;
}

export function isPointerDragListener(
  listener: unknown,
): listener is PointerEventHandler<HTMLDivElement> {
  return typeof listener === 'function';
}

export function isKeyboardDragListener(
  listener: unknown,
): listener is KeyboardEventHandler<HTMLButtonElement> {
  return typeof listener === 'function';
}

export function SortableSection({
  id,
  hiddenWhileMounted = false,
  title,
  icon,
  subtitle,
  subtitleInline,
  subtitleGap,
  headerAction,
  collapsedIconColor,
  defaultCollapsed,
  collapsible,
  keepBodyMountedWhenCollapsed,
  expandRequest,
  actionCard = false,
  dataTestId,
  children,
}: SortableSectionProps): JSX.Element {
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    disabled: { draggable: hiddenWhileMounted, droppable: hiddenWhileMounted },
  });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };
  const sortablePointerDown = listeners?.onPointerDown;
  const pointerDragListener: {
    readonly onPointerDown?: PointerEventHandler<HTMLDivElement>;
  } = isPointerDragListener(sortablePointerDown)
    ? {
        onPointerDown: (event): void => {
          sortablePointerDown(event);
        },
      }
    : {};
  const sortableKeyDown = listeners?.onKeyDown;
  const onKeyDown: KeyboardEventHandler<HTMLButtonElement> | undefined =
    isKeyboardDragListener(sortableKeyDown)
      ? (event): void => {
          sortableKeyDown(event);
        }
      : undefined;
  const keyboardDragHandleProps: ButtonHTMLAttributes<HTMLButtonElement> = {
    ...attributes,
    'aria-label': `Reorder ${id} section`,
    children: `Reorder ${id}`,
    onKeyDown,
  };

  return (
    <div
      ref={setNodeRef}
      hidden={hiddenWhileMounted}
      style={style}
      className="relative"
      data-activity-action-card={actionCard ? 'true' : undefined}
      data-testid={dataTestId ?? `activity-section-${id}`}
      {...(actionCard ? pointerDragListener : {})}
    >
      {actionCard ? (
        <>
          <ControlButton
            ref={setActivatorNodeRef}
            presentation="panel-keyboard-drag"
            {...keyboardDragHandleProps}
          />
          {children}
        </>
      ) : (
        <PanelSection
          icon={icon}
          title={title}
          subtitle={subtitle}
          subtitleInline={subtitleInline}
          subtitleGap={subtitleGap}
          headerAction={headerAction}
          collapsedIconColor={collapsedIconColor}
          defaultCollapsed={defaultCollapsed}
          collapsible={collapsible}
          keepBodyMountedWhenCollapsed={keepBodyMountedWhenCollapsed}
          expandRequest={expandRequest}
          headerProps={pointerDragListener}
          keyboardDragHandleProps={keyboardDragHandleProps}
          keyboardDragHandleRef={setActivatorNodeRef}
        >
          {children}
        </PanelSection>
      )}
    </div>
  );
}
