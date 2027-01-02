import { WorkflowNavFrame } from '@canopy/ui-shared/components';
import { Surface } from '@canopy/ui-shared/components';
import {
  useCallback,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { RailIconButton, useOverlayEscape } from '@canopy/ui-shared';
import { SidebarHiddenLeftWideIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { PipelineNavPreviewController } from './pipelineNavPreviewController';

export interface PipelineDetailNavigation {
  readonly controller: PipelineNavPreviewController;
  readonly expanded: boolean;
  readonly ownerDocument?: Document;
}

function usePreviewOpen(controller: PipelineNavPreviewController): boolean {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  return snapshot.previewOpen;
}

function isHoverPointer(event: PointerEvent<HTMLElement>): boolean {
  return event.pointerType !== 'touch';
}

export function PipelineNavToggleZone({
  navigation,
  navId,
}: {
  navigation: PipelineDetailNavigation;
  navId: string;
}): JSX.Element {
  const { controller, expanded } = navigation;
  const previewOpen = usePreviewOpen(controller);
  const label = expanded ? 'Hide jobs' : 'Show jobs';
  return (
    <Surface
      ref={controller.setTriggerElement}
      variant="section"
      boundary="bottom"
      padding="toolbar-trigger"
      className="flex shrink-0 items-center self-stretch"
      data-testid="pipeline-panel-nav-trigger"
      onPointerEnter={(event): void => {
        if (isHoverPointer(event)) controller.pointerEnterTrigger();
      }}
      onPointerLeave={(event): void => {
        if (isHoverPointer(event)) {
          controller.pointerLeave('trigger', event.relatedTarget);
        }
      }}
      onFocus={(event): void => controller.focusTrigger(event.target)}
      onBlur={(event): void => controller.focusLeave(event.relatedTarget)}
      onKeyDown={(event: KeyboardEvent<HTMLElement>): void => {
        if (event.defaultPrevented) return;
        if (event.key === 'Escape') {
          if (controller.escape()) event.preventDefault();
          return;
        }
        if (
          (event.key === 'Tab' && !event.shiftKey) ||
          event.key === 'ArrowDown'
        ) {
          if (controller.focusFirstPreviewItem()) event.preventDefault();
        }
      }}
    >
      <RailIconButton
        ref={controller.setToggleElement}
        icon={SidebarHiddenLeftWideIcon}
        aria-label={label}
        aria-expanded={expanded || previewOpen}
        aria-controls={expanded || previewOpen ? navId : undefined}
        tooltipLabel=""
        data-testid="pipeline-panel-nav-toggle"
        data-nav-state={
          expanded ? 'expanded' : previewOpen ? 'preview' : 'collapsed'
        }
        onClick={controller.toggleClick}
      />
    </Surface>
  );
}

export function PipelineCollapsibleNav({
  navigation,
  children,
}: {
  navigation: PipelineDetailNavigation;
  children: ReactNode;
}): JSX.Element | null {
  const { controller, expanded, ownerDocument } = navigation;
  const previewOpen = usePreviewOpen(controller);
  const previewing = !expanded && previewOpen;
  useOverlayEscape(previewing, controller.escape, ownerDocument);

  const overlayRef = useCallback(
    (element: HTMLDivElement | null): void => {
      controller.setOverlayElement(element);
    },
    [controller],
  );

  if (!expanded && !previewOpen) return null;
  return (
    <WorkflowNavFrame
      preview={previewing}
      ref={previewing ? overlayRef : undefined}
      data-testid={
        previewing ? 'pipeline-panel-nav-preview' : 'pipeline-panel-nav'
      }
      onPointerEnter={
        previewing
          ? (event): void => {
              if (isHoverPointer(event)) controller.pointerEnterOverlay();
            }
          : undefined
      }
      onPointerLeave={
        previewing
          ? (event): void => {
              if (isHoverPointer(event)) {
                controller.pointerLeave('overlay', event.relatedTarget);
              }
            }
          : undefined
      }
      onBlur={
        previewing
          ? (event): void => controller.focusLeave(event.relatedTarget)
          : undefined
      }
      onKeyDown={
        previewing
          ? (event: KeyboardEvent<HTMLDivElement>): void => {
              if (event.defaultPrevented) return;
              if (event.key === 'Escape') {
                if (controller.escape()) event.preventDefault();
                return;
              }
              if (
                event.key === 'Tab' &&
                event.shiftKey &&
                controller.isFirstPreviewItem(event.target)
              ) {
                event.preventDefault();
                controller.focusToggle();
              }
            }
          : undefined
      }
    >
      {children}
    </WorkflowNavFrame>
  );
}
