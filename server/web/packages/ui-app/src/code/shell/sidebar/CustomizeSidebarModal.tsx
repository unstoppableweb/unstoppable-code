'use client';

import {
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useMemo,
  useState,
} from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  DEFAULT_SIDEBAR_NAV_LAYOUT,
  DEFAULT_SIDEBAR_SECTION_LAYOUT,
  canHideSidebarSection,
  type SidebarNavLayout,
  type SidebarSectionId,
  type SidebarSectionLayout,
} from '@canopy/protocol/sidebar';
import {
  CHAT_UNIT_LABEL_PLURAL,
  WORKSPACE_LABEL_PLURAL,
} from '@canopy/protocol/ui-labels';
import {
  Button,
  DialogModal,
  SIDEBAR_NAV_ICON_CLASSNAME,
  SidebarCustomizeDragFrame,
  SidebarCustomizeDragRow,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { DragHandleIcon } from '@canopy/ui-shared/icons/AppIcons';
import { getSidebarNavItemDefs } from '../sidebar-nav-items';
import { BOTS_COPY } from '../../../bots/bots-copy';
import {
  MORE_DIVIDER_ID,
  buildLayoutFromEntries,
  toEntries,
} from './customize-sidebar-layout';
import { SHARED_WITH_YOU_SECTION_LABEL } from './shared-with-you-label';

/** What Customize sidebar saves: the nav rows and the sections. */
export interface CustomizeSidebarLayout {
  readonly navLayout: SidebarNavLayout;
  readonly sectionLayout: SidebarSectionLayout;
}

export interface CustomizeSidebarModalProps {
  readonly navLayout: SidebarNavLayout;
  readonly sectionLayout: SidebarSectionLayout;
  /**
   * The host's nav visibility policy: a key it doesn't render is left out of
   * the editor, and keeps its stored place on Save.
   */
  readonly isNavKeyShown: (key: string) => boolean;
  /**
   * The name of the host's `shared` section: what it holds differs by host
   * (live collaboration on desktop, shared cloud chats on the web).
   * Omitted: "Shared with you".
   */
  readonly sharedSectionLabel?: string;
  /**
   * Sections this host can render. One it can't is left out of the editor
   * and keeps its stored place on Save. Omitted: every section.
   */
  readonly isSectionAvailable?: (section: SidebarSectionId) => boolean;
  readonly onSave: (layout: CustomizeSidebarLayout) => void;
  readonly onClose: () => void;
}

const SECTION_LABELS: Readonly<Record<SidebarSectionId, string>> = {
  bots: BOTS_COPY.sectionLabel,
  chats: CHAT_UNIT_LABEL_PLURAL,
  shared: SHARED_WITH_YOU_SECTION_LABEL,
  projects: WORKSPACE_LABEL_PLURAL,
};

const SECTION_ROW_PREFIX = 'section:';

const GROUP_HEADING_CLASSNAME = 'px-2 pb-1 text-xs font-normal fg-tertiary';

const everySection = (): boolean => true;

/**
 * One draggable entry. A fixed entry (the More heading) stays a drop target
 * without being a handle itself: rows move across it.
 */
function SortableRow({
  id,
  fixed = false,
  children,
}: {
  readonly id: string;
  readonly fixed?: boolean;
  readonly children: (dragging: boolean) => ReactNode;
}): JSX.Element {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: fixed });
  return (
    <SidebarCustomizeDragFrame
      fixed={fixed}
      dragging={isDragging}
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      {...(fixed ? {} : attributes)}
      {...(fixed ? {} : listeners)}
      // dnd-kit puts the keyboard handle (tabindex, role) on this wrapper, so
      // the focus ring belongs here, shaped like the row inside it.
    >
      {children(isDragging)}
    </SidebarCustomizeDragFrame>
  );
}

function DragHandle({ testId }: { readonly testId: string }): JSX.Element {
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center fg-quaternary"
    >
      <DragHandleIcon size={16} />
    </span>
  );
}

/**
 * The editor's section order with any sections the host can't show placed
 * back where the stored layout had them.
 */
function mergeUnavailableSections(
  edited: readonly SidebarSectionId[],
  stored: readonly SidebarSectionId[],
): SidebarSectionId[] {
  const merged = [...edited];
  for (const [index, section] of stored.entries()) {
    if (merged.includes(section)) continue;
    merged.splice(Math.min(index, merged.length), 0, section);
  }
  return merged;
}

/**
 * Customize sidebar (desktop and web): drag the nav rows to reorder them or
 * move them into the More menu, and reorder, show or hide the rail's
 * sections. Edits stay in the dialog until Save.
 */
export function CustomizeSidebarModal({
  navLayout,
  sectionLayout,
  isNavKeyShown,
  isSectionAvailable = everySection,
  sharedSectionLabel = SHARED_WITH_YOU_SECTION_LABEL,
  onSave,
  onClose,
}: CustomizeSidebarModalProps): JSX.Element {
  const defs = useMemo(() => getSidebarNavItemDefs(), []);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  // Keep edits for hidden entries so a gate flip never resets the draft.
  const [editableEntries, setEditableEntries] = useState(() =>
    toEntries(navLayout.order, navLayout.moreStartIndex),
  );
  const [navBaseline, setNavBaseline] = useState(navLayout);
  const entries = editableEntries.filter(
    (id) => id === MORE_DIVIDER_ID || isNavKeyShown(id),
  );

  const [sectionOrder, setSectionOrder] = useState(sectionLayout.order);
  const [hiddenSections, setHiddenSections] = useState(sectionLayout.hidden);
  const [sectionBaseline, setSectionBaseline] = useState(sectionLayout);
  const shownSectionOrder = sectionOrder.filter((section) =>
    isSectionAvailable(section),
  );

  const handleNavDragEnd = (event: DragEndEvent): void => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setEditableEntries((current) => {
      const from = current.indexOf(String(active.id));
      const to = current.indexOf(String(over.id));
      if (from === -1 || to === -1) return current;
      return arrayMove(current, from, to);
    });
  };

  const handleSectionDragEnd = (event: DragEndEvent): void => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setSectionOrder((current) => {
      const ids = current.map((section) => `${SECTION_ROW_PREFIX}${section}`);
      const from = ids.indexOf(String(active.id));
      const to = ids.indexOf(String(over.id));
      if (from === -1 || to === -1) return current;
      return arrayMove([...current], from, to);
    });
  };

  const setSectionShown = (section: SidebarSectionId, shown: boolean): void =>
    setHiddenSections((current) =>
      shown
        ? current.filter((hidden) => hidden !== section)
        : current.includes(section)
          ? current
          : [...current, section],
    );

  const handleSave = (): void => {
    onSave({
      navLayout: buildLayoutFromEntries(editableEntries, navBaseline),
      sectionLayout: {
        order: mergeUnavailableSections(
          sectionOrder.filter((section) => isSectionAvailable(section)),
          sectionBaseline.order,
        ),
        hidden: hiddenSections,
      },
    });
    onClose();
  };

  const handleReset = (): void => {
    setNavBaseline(DEFAULT_SIDEBAR_NAV_LAYOUT);
    setEditableEntries(
      toEntries(
        DEFAULT_SIDEBAR_NAV_LAYOUT.order,
        DEFAULT_SIDEBAR_NAV_LAYOUT.moreStartIndex,
      ),
    );
    setSectionBaseline(DEFAULT_SIDEBAR_SECTION_LAYOUT);
    setSectionOrder(DEFAULT_SIDEBAR_SECTION_LAYOUT.order);
    setHiddenSections(DEFAULT_SIDEBAR_SECTION_LAYOUT.hidden);
  };

  // The switch sits inside a drag handle: its keys must not start a drag.
  const keepKeysOnSwitch = (event: ReactKeyboardEvent): void => {
    event.stopPropagation();
  };

  const moreStart = entries.indexOf(MORE_DIVIDER_ID);
  const moreMenuEmpty = moreStart === entries.length - 1;

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title="Customize sidebar"
      subtitle="Drag items to reorder them or to move them into the More menu."
      maxWidth="sm"
      headerBorder={false}
      headerSpacing="tight"
      scrollableBody={false}
      dataTestId="customize-sidebar-modal"
    >
      {/* The rows are drawn as the sidebar draws them, so the editor previews
          the result; headings, not a dashed placeholder, mark the groups. */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2 pt-1">
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={handleNavDragEnd}
        >
          <SortableContext
            items={entries}
            strategy={verticalListSortingStrategy}
          >
            <p
              data-testid="customize-sidebar-group-sidebar"
              className={GROUP_HEADING_CLASSNAME}
            >
              Sidebar
            </p>
            <div className="flex flex-col">
              {entries.map((id) => {
                if (id === MORE_DIVIDER_ID) {
                  return (
                    <SortableRow key={id} id={id} fixed>
                      {() => (
                        <p
                          data-testid="customize-sidebar-more-divider"
                          className={`${GROUP_HEADING_CLASSNAME} pt-4`}
                        >
                          More menu
                        </p>
                      )}
                    </SortableRow>
                  );
                }
                const def = Object.entries(defs).find(
                  ([key]) => key === id,
                )?.[1];
                if (!def) return null;
                return (
                  <SortableRow key={id} id={id}>
                    {(dragging) => (
                      <SidebarCustomizeDragRow
                        dragging={dragging}
                        data-testid={`customize-sidebar-row-${id}`}
                      >
                        <span className={SIDEBAR_NAV_ICON_CLASSNAME}>
                          {def.icon}
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          {def.label}
                        </span>
                        <DragHandle
                          testId={`customize-sidebar-row-${id}-handle`}
                        />
                      </SidebarCustomizeDragRow>
                    )}
                  </SortableRow>
                );
              })}
            </div>
            {moreMenuEmpty && (
              <p
                data-testid="customize-sidebar-more-empty"
                className="px-2 py-1.5 text-s fg-quaternary"
              >
                Drag an item here to keep it in the More menu.
              </p>
            )}
          </SortableContext>
        </DndContext>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={handleSectionDragEnd}
        >
          <SortableContext
            items={shownSectionOrder.map(
              (section) => `${SECTION_ROW_PREFIX}${section}`,
            )}
            strategy={verticalListSortingStrategy}
          >
            <p
              data-testid="customize-sidebar-group-sections"
              className={`${GROUP_HEADING_CLASSNAME} pt-4`}
            >
              Sections
            </p>
            <div className="flex flex-col">
              {shownSectionOrder.map((section) => {
                const label =
                  section === 'shared'
                    ? sharedSectionLabel
                    : SECTION_LABELS[section];
                const shown = !hiddenSections.includes(section);
                return (
                  <SortableRow
                    key={section}
                    id={`${SECTION_ROW_PREFIX}${section}`}
                  >
                    {(dragging) => (
                      <SidebarCustomizeDragRow
                        dragging={dragging}
                        data-testid={`customize-sidebar-section-${section}`}
                      >
                        <span
                          className={`min-w-0 flex-1 truncate ${shown ? '' : 'fg-tertiary'}`}
                        >
                          {label}
                        </span>
                        {canHideSidebarSection(section) && (
                          <span
                            className="inline-flex shrink-0"
                            onKeyDown={keepKeysOnSwitch}
                            onPointerDown={(event): void =>
                              event.stopPropagation()
                            }
                          >
                            <ToggleSwitch
                              size="sm"
                              checked={shown}
                              label={`Show ${label}`}
                              onChange={(next): void =>
                                setSectionShown(section, next)
                              }
                              dataTestId={`customize-sidebar-section-${section}-shown`}
                            />
                          </span>
                        )}
                        <DragHandle
                          testId={`customize-sidebar-section-${section}-handle`}
                        />
                      </SidebarCustomizeDragRow>
                    )}
                  </SortableRow>
                );
              })}
            </div>
          </SortableContext>
        </DndContext>
      </div>
      <div className="flex items-center justify-between gap-2 px-6 pb-6 pt-3">
        <Button
          variant="ghost"
          size="compact"
          onClick={handleReset}
          data-testid="customize-sidebar-reset"
        >
          Reset to default
        </Button>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="compact"
            onClick={onClose}
            data-testid="customize-sidebar-cancel"
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="compact"
            onClick={handleSave}
            data-testid="customize-sidebar-save"
          >
            Save
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}
