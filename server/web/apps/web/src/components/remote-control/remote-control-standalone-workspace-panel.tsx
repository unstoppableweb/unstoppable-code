'use client';

import { Heading } from '@canopy/ui-shared/primitives/Heading';
import {
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { DocumentPencilIcon } from '@canopy/ui-shared/icons/AppIcons';
import { FilesIcon, TerminalIcon } from '@canopy/ui-shared/icons';
import { formatByteSize, formatRelativeTime } from '@canopy/ui-shared/lib';
import type {
  RemoteControlWorkspaceItemsState,
  RemoteControlWorkspaceListStatus,
} from './use-remote-control-workspace-items';
import {
  Stack,
  Picker,
  PanelSection,
  PickerFooter,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerState,
  PickerTrigger,
  PickerTriggerChevron,
  Tooltip,
  Surface,
} from '@canopy/ui-shared/components';
import type {
  RemoteControlSessionShellState,
  RemoteControlWorkspaceEntity,
} from './remote-control-types';
import { useBrandOptional } from '@/components/brand-provider';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

interface RemoteControlStandaloneWorkspacePanelProps {
  state: RemoteControlSessionShellState;
  standaloneChatId?: string;
  workspaceItems?: RemoteControlWorkspaceItemsState;
  /** Shared Files surface, supplied when the chat's owning workspace is known. */
  files?: ReactNode;
  dataTestId?: string;
  /**
   * Layout context (CAN-1205). `'rail'` (default) keeps the desktop side-panel
   * sizing and the `hidden lg:flex` visibility gate. `'drawer'` fills its
   * mobile {@link Sheet} container full-height and full-width so the panel —
   * otherwise inaccessible below `lg` — is reachable on mobile. Desktop output
   * is unchanged when the prop is omitted.
   */
  variant?: 'rail' | 'drawer';
}

/**
 * Right-side workspace panel for standalone chats. A bound Cowork project
 * mounts the existing shared Files explorer. Legacy unbound chats retain the
 * workspace picker and read-only Notes, Prompts, and Attachments cards.
 *
 * The display-only cards show real lists when the desktop announces the
 * workspace-items capability. Workspace selection is also read-only.
 */
export function RemoteControlStandaloneWorkspacePanel({
  state,
  standaloneChatId,
  dataTestId = 'remote-control-standalone-workspace-panel',
  variant = 'rail',
  workspaceItems,
  files,
}: RemoteControlStandaloneWorkspacePanelProps): ReactNode {
  const brand = useBrandOptional();
  const brandDisplayName = brand?.displayName ?? 'the desktop app';
  const managedLabel = `Managed in ${brandDisplayName}`;
  const standaloneChat = useMemo(
    () =>
      standaloneChatId
        ? state.standaloneChats.find((c) => c.localId === standaloneChatId)
        : undefined,
    [state.standaloneChats, standaloneChatId],
  );

  // The protocol cache surfaces the per-chat `projectLocalId` that local
  // Canopy uses to route IPC requests, but it does not (yet) carry the
  // user-facing workspace binding for a standalone chat. Show the
  // canonical "—" placeholder when nothing maps to a workspace.
  const currentWorkspace = useMemo<
    RemoteControlWorkspaceEntity | undefined
  >(() => {
    if (!standaloneChat?.projectLocalId) return undefined;
    return state.workspaces.find(
      (w) => w.localId === standaloneChat.projectLocalId,
    );
  }, [state.workspaces, standaloneChat]);

  const isDrawer = variant === 'drawer';
  // In the mobile drawer the panel fills its Sheet container; the fixed
  // panel-width variable and the `hidden lg:flex` gate only apply to the
  // desktop side panel.
  const paneWidth = isDrawer
    ? undefined
    : 'var(--standalone-workspace-panel-width, 25%)';
  const panelClassName = isDrawer
    ? 'relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'
    : 'relative hidden min-h-0 shrink-0 flex-col overflow-hidden lg:flex lg:[width:var(--standalone-workspace-panel-width,25%)]';

  return (
    <Surface
      as="aside"
      variant="pane"
      boundary={isDrawer ? undefined : 'left'}
      extent={isDrawer ? undefined : 'wide-parent'}
      className={panelClassName}
      paneWidth={paneWidth}
      data-testid={dataTestId}
    >
      {files === undefined && (
        <Surface
          variant="section"
          boundary="bottom"
          padding="section-default"
          extent="workspace-toolbar"
          className="relative flex shrink-0 items-center"
        >
          <Heading level={2} variant="label">
            WORKSPACE
          </Heading>
        </Surface>
      )}

      {files === undefined ? (
        <div className="relative min-h-0 flex-1 overflow-auto px-3 py-3">
          <Stack gap="item">
            <WorkspacePickerStub
              workspaces={state.workspaces}
              currentWorkspace={currentWorkspace}
              managedLabel={managedLabel}
            />

            <PanelSection
              icon={<DocumentPencilIcon />}
              title="Notes"
              collapsedIconColor="muted"
            >
              <WorkspaceItemsList
                kind="notes"
                status={workspaceItems?.notes.status ?? 'idle'}
                items={
                  workspaceItems?.notes.items.map(
                    (item): WorkspaceItemsListProps['items'][number] => ({
                      key: item.id,
                      title: item.title,
                      meta: formatRelativeTime(item.updatedAt),
                    }),
                  ) ?? []
                }
                emptyMessage={`No notes yet. Add notes in ${brandDisplayName}.`}
              />
            </PanelSection>

            <PanelSection
              icon={<TerminalIcon />}
              title="Prompts"
              collapsedIconColor="muted"
            >
              <WorkspaceItemsList
                kind="prompts"
                status={workspaceItems?.prompts.status ?? 'idle'}
                items={
                  workspaceItems?.prompts.items.map(
                    (item): WorkspaceItemsListProps['items'][number] => ({
                      key: item.id,
                      title: item.title,
                      meta: formatRelativeTime(item.updatedAt),
                    }),
                  ) ?? []
                }
                emptyMessage={`No prompts yet. Add prompts in ${brandDisplayName}.`}
              />
            </PanelSection>

            <PanelSection
              icon={<FilesIcon />}
              title="Attachments"
              collapsedIconColor="muted"
            >
              <WorkspaceItemsList
                kind="attachments"
                status={workspaceItems?.attachments.status ?? 'idle'}
                items={
                  workspaceItems?.attachments.items.map(
                    (item): WorkspaceItemsListProps['items'][number] => ({
                      key: item.filename,
                      title: item.filename,
                      meta: formatByteSize(item.sizeBytes),
                    }),
                  ) ?? []
                }
                emptyMessage={`No attachments. Attach files in ${brandDisplayName} to surface them here.`}
              />
            </PanelSection>
          </Stack>
        </div>
      ) : (
        files
      )}
    </Surface>
  );
}

interface WorkspacePickerStubProps {
  workspaces: RemoteControlWorkspaceEntity[];
  currentWorkspace: RemoteControlWorkspaceEntity | undefined;
  managedLabel: string;
}

/**
 * Disabled workspace picker rendered at the top of the standalone workspace
 * panel. The portal protocol does not yet expose a `set-project` command for
 * standalone chats, so the picker is visually present but non-interactive.
 * It opens a dropdown panel on click (read-only listing) so users can see
 * the option list and understand it is managed in Canopy.
 */
function WorkspacePickerStub({
  workspaces,
  currentWorkspace,
  managedLabel,
}: WorkspacePickerStubProps): ReactNode {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxId = useId();

  const currentLabel = currentWorkspace?.name ?? '—';
  const hasWorkspaces = workspaces.length > 0;

  return (
    <div className="relative">
      {/* Says where the read-only workspace is managed; the open menu's
          footer says it instead. */}
      <Tooltip label={managedLabel} suppressed={open} className="w-full">
        <PickerTrigger
          ref={triggerRef}
          variant="field"
          className="w-full"
          onClick={() => {
            if (!hasWorkspaces) return;
            setOpen((prev) => !prev);
          }}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-disabled="true"
          data-testid="remote-control-standalone-workspace-picker"
        >
          <span
            className={`min-w-0 flex-1 truncate ${REPLAY_MASK_CLASS}`}
            data-testid="remote-control-standalone-workspace-picker-label"
          >
            {currentLabel}
          </span>
          <PickerTriggerChevron open={open} variant="field" />
        </PickerTrigger>
      </Tooltip>

      {/* Read-only: the portal has no set-project command for standalone
          chats, so every row is aria-disabled and the footer says where the
          workspace is managed. */}
      <Picker
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-left"
        interaction="listbox"
        role="listbox"
        id={listboxId}
        aria-label="Workspace"
        heightLimit={320}
        // As wide as the trigger, like a field-attached select.
        maximumWidth="max(20rem, var(--canopy-picker-trigger-width))"
        data-testid="remote-control-standalone-workspace-picker-dropdown"
      >
        {workspaces.map((workspace) => {
          const isActive = workspace.localId === currentWorkspace?.localId;
          return (
            <PickerOption
              key={workspace.localId}
              role="option"
              aria-selected={isActive}
              aria-disabled="true"
              selected={isActive}
              tone={isActive ? 'primary' : 'secondary'}
              data-testid="remote-control-standalone-workspace-picker-item"
            >
              <PickerOptionContent>
                <PickerOptionLabel>
                  <span className={REPLAY_MASK_CLASS}>{workspace.name}</span>
                </PickerOptionLabel>
              </PickerOptionContent>
              <PickerOptionCheck selected={isActive} />
            </PickerOption>
          );
        })}
        <PickerFooter>
          <PickerState>{managedLabel}</PickerState>
        </PickerFooter>
      </Picker>
    </div>
  );
}

interface EmptySectionHintProps {
  message: string;
  dataTestId?: string;
}

function EmptySectionHint({
  message,
  dataTestId,
}: EmptySectionHintProps): ReactNode {
  return (
    <Surface
      variant="dashed"
      size="small"
      padding="compact"
      data-testid={dataTestId}
    >
      <div className="text-xs fg-secondary">{message}</div>
    </Surface>
  );
}

interface WorkspaceItemsListProps {
  kind: 'notes' | 'prompts' | 'attachments';
  status: RemoteControlWorkspaceListStatus;
  items: { key: string; title: string; meta: string }[];
  emptyMessage: string;
}

function WorkspaceItemsList({
  kind,
  status,
  items,
  emptyMessage,
}: WorkspaceItemsListProps): JSX.Element {
  const prefix = `remote-control-standalone-workspace-${kind}`;
  if (status !== 'idle' && items.length > 0) {
    return (
      <ul className="flex flex-col gap-1.5">
        {items.map(
          (item): ReactNode => (
            <Surface
              key={item.key}
              data-testid={`${prefix}-item`}
              as="li"
              variant="group"
              size="small"
            >
              <div className="px-2 py-1.5">
                <div className="truncate text-xs font-medium fg-primary">
                  {item.title}
                </div>
                <div className="text-2xs fg-secondary">{item.meta}</div>
              </div>
            </Surface>
          ),
        )}
      </ul>
    );
  }
  const suffix = status === 'loading' || status === 'error' ? status : 'empty';
  const message =
    status === 'loading'
      ? `Loading ${kind}…`
      : status === 'error'
        ? `Couldn't load ${kind}.`
        : emptyMessage;
  return (
    <EmptySectionHint message={message} dataTestId={`${prefix}-${suffix}`} />
  );
}
