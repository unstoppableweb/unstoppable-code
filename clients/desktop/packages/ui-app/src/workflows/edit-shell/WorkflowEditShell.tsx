'use client';

import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Button,
  ConfirmDialog,
  DetailActionBar,
  DetailMoreItemsContributionProvider,
  LoadingSpinner,
  PageHeader,
  ShareActionButton,
  TabBar,
  Tooltip,
  useDetailMoreItemContributions,
  type ButtonVariant,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  CopyIcon,
  PauseIcon,
  PlayIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { UnsavedChangesDialog } from '../unsaved-changes';
import {
  WorkflowEditMoreMenu,
  type WorkflowEditMenuItem,
} from './WorkflowEditMoreMenu';
import {
  WORKFLOW_EDIT_MENU_ACTIONS,
  WORKFLOW_EDIT_SAVE_STATE_LABELS,
  WORKFLOW_EDIT_SECTION_LABELS,
  WORKFLOW_EDIT_SECTIONS,
  type WorkflowEditActionId,
  type WorkflowEditActionState,
  type WorkflowEditKind,
  type WorkflowEditPlan,
  type WorkflowEditSection,
} from './workflow-edit-model';
import { commitFocusedWorkflowField } from '../designer/WorkflowStepSettings';

type WorkflowEditLabeledActionId = Exclude<WorkflowEditActionId, 'toggle'>;

const DEFAULT_ACTION_LABELS: Readonly<
  Record<WorkflowEditLabeledActionId, string>
> = {
  save: 'Save',
  discard: 'Discard changes',
  run: 'Run',
  share: 'Share',
  duplicate: 'Duplicate',
  delete: 'Delete',
};

const DELETE_FAILED_MESSAGE = 'This could not be deleted.';

export interface WorkflowEditAssistant {
  readonly open: boolean;
  readonly onToggle: () => void;
}

export interface WorkflowEditUnsavedPrompt {
  readonly saving: boolean;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onKeepEditing: () => void;
}

export interface WorkflowEditShellProps {
  readonly kind: WorkflowEditKind;
  readonly name: string;
  readonly nameEditor?: ReactNode;
  readonly description?: string;
  readonly ownerLabel?: string;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly pageBar?: { readonly actionsTarget: HTMLElement | null };
  readonly plan: WorkflowEditPlan;
  readonly section: WorkflowEditSection;
  readonly onSectionChange: (section: WorkflowEditSection) => void;
  readonly renderSection: (section: WorkflowEditSection) => ReactNode;
  readonly targetKey: string;
  readonly assistant?: WorkflowEditAssistant;
  readonly secondaryActions?: ReactNode;
  readonly notices?: ReactNode;
  readonly onSave?: () => void;
  readonly onDiscard?: () => void | Promise<void>;
  readonly onRun?: () => void;
  readonly onShare?: () => void;
  readonly onDuplicate?: () => void;
  readonly onDelete?: () => Promise<void>;
  readonly deleteRequest?: number;
  readonly enabled?: boolean;
  readonly onToggleEnabled?: (next: boolean) => void;
  readonly actionLabels?: Partial<Record<WorkflowEditLabeledActionId, string>>;
  readonly actionTestIds?: Partial<
    Record<WorkflowEditActionId | 'back' | 'name', string>
  >;
  readonly busyActions?: Partial<Record<WorkflowEditActionId, boolean>>;
  readonly unsavedPrompt?: WorkflowEditUnsavedPrompt | null;
  readonly layout?: 'page' | 'fill';
}

interface ActionConfirmation {
  readonly busy: boolean;
  readonly error: string | null;
}

interface VisitedSections {
  readonly key: string;
  readonly sections: readonly WorkflowEditSection[];
}

interface ActionButtonProps {
  readonly state: WorkflowEditActionState;
  readonly label: string;
  readonly testId: string;
  readonly variant: ButtonVariant;
  readonly busy: boolean;
  readonly icon?: ReactNode;
  readonly onClick: () => void;
}

function WorkflowEditActionButton({
  state,
  label,
  testId,
  variant,
  busy,
  icon,
  onClick,
}: ActionButtonProps): JSX.Element {
  const explained = state.disabled && state.reason !== undefined;
  const button = (
    <Button
      variant={variant}
      size="compact"
      data-testid={testId}
      disabled={state.disabled && !explained}
      aria-disabled={explained ? true : undefined}
      aria-description={explained ? state.reason : undefined}
      aria-busy={busy || undefined}
      onClick={(event): void => {
        if (state.disabled) {
          event.preventDefault();
          return;
        }
        onClick();
      }}
    >
      {busy ? <LoadingSpinner className="shrink-0" decorative /> : icon}
      {label}
    </Button>
  );
  if (!explained) return button;
  return <Tooltip label={state.reason}>{button}</Tooltip>;
}

function useVisitedSections(
  targetKey: string,
  section: WorkflowEditSection,
): readonly WorkflowEditSection[] {
  const [visited, setVisited] = useState<VisitedSections>({
    key: targetKey,
    sections: [section],
  });
  let next = visited;
  if (visited.key !== targetKey) {
    next = { key: targetKey, sections: [section] };
  } else if (!visited.sections.includes(section)) {
    next = { key: targetKey, sections: [...visited.sections, section] };
  }
  if (next !== visited) setVisited(next);
  return next.sections;
}

function workflowEditMenuIcon(
  id: (typeof WORKFLOW_EDIT_MENU_ACTIONS)[number],
  enabled: boolean,
): ReactNode {
  switch (id) {
    case 'toggle':
      return enabled ? <PauseIcon /> : <PlayIcon />;
    case 'duplicate':
      return <CopyIcon />;
    case 'delete':
      return <TrashIcon />;
  }
}

export function WorkflowEditShell({
  kind,
  name,
  nameEditor,
  description,
  ownerLabel,
  backLabel,
  onBack,
  pageBar,
  plan,
  section,
  onSectionChange,
  renderSection,
  targetKey,
  assistant,
  secondaryActions,
  notices,
  onSave,
  onDiscard,
  onRun,
  onShare,
  onDuplicate,
  onDelete,
  deleteRequest,
  enabled = false,
  onToggleEnabled,
  actionLabels,
  actionTestIds,
  busyActions,
  unsavedPrompt = null,
  layout = 'page',
}: WorkflowEditShellProps): JSX.Element {
  const baseId = useId();
  const tabId = (id: WorkflowEditSection): string => `${baseId}-tab-${id}`;
  const panelId = `${baseId}-panel`;
  const rootRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const contributedMore = useDetailMoreItemContributions();
  const visited = useVisitedSections(targetKey, section);
  const [confirmingDelete, setConfirmingDelete] =
    useState<ActionConfirmation | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] =
    useState<ActionConfirmation | null>(null);
  const [editRevision, setEditRevision] = useState(0);
  const [confirmingKey, setConfirmingKey] = useState(targetKey);
  if (confirmingKey !== targetKey) {
    setConfirmingKey(targetKey);
    setConfirmingDelete(null);
    setConfirmingDiscard(null);
  }
  if (unsavedPrompt && confirmingDiscard && !confirmingDiscard.busy)
    setConfirmingDiscard(null);
  const [seenDeleteRequest, setSeenDeleteRequest] = useState(deleteRequest);
  if (deleteRequest !== seenDeleteRequest) {
    setSeenDeleteRequest(deleteRequest);
    if (
      seenDeleteRequest !== undefined &&
      deleteRequest !== undefined &&
      onDelete !== undefined &&
      plan.actions.delete.visible
    )
      setConfirmingDelete({ busy: false, error: null });
  }
  const mountedRef = useRef(true);
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    headingRef.current?.focus();
  }, [targetKey, editRevision]);

  const saveRef = useRef({ state: plan.actions.save, onSave });
  saveRef.current = { state: plan.actions.save, onSave };
  useEffect(() => {
    const view = rootRef.current?.ownerDocument.defaultView ?? window;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const { target } = event;
      if (
        target instanceof view.Element &&
        target.closest('[aria-modal="true"], [role="alertdialog"]') !== null
      ) {
        return;
      }
      if (event.key.toLowerCase() !== 's') return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return;
      }
      if (!saveRef.current.state.visible) return;
      event.preventDefault();
      if (event.repeat) return;
      void (async (): Promise<void> => {
        const field = await commitFocusedWorkflowField(view);
        const { state, onSave: save } = saveRef.current;
        if (!state.disabled) save?.();
        if (field?.isConnected) field.focus();
      })();
    };
    view.addEventListener('keydown', onKeyDown);
    return (): void => view.removeEventListener('keydown', onKeyDown);
  }, []);

  const label = (id: WorkflowEditLabeledActionId): string =>
    actionLabels?.[id] ?? DEFAULT_ACTION_LABELS[id];
  const testId = (id: WorkflowEditActionId | 'back' | 'name'): string =>
    actionTestIds?.[id] ?? `workflow-edit-${id}`;
  const busy = (id: WorkflowEditActionId): boolean =>
    busyActions?.[id] === true;

  const actionButton = (
    id: 'save' | 'discard' | 'run' | 'duplicate',
    handler: (() => void) | undefined,
    variant: ButtonVariant,
    icon?: ReactNode,
  ): ReactNode => {
    const state = plan.actions[id];
    if (!state.visible || !handler) return null;
    return (
      <WorkflowEditActionButton
        state={state}
        label={label(id)}
        testId={testId(id)}
        variant={variant}
        busy={busy(id)}
        icon={icon}
        onClick={handler}
      />
    );
  };

  const confirmDelete = (): void => {
    if (!onDelete) return;
    setConfirmingDelete({ busy: true, error: null });
    Promise.resolve()
      .then(onDelete)
      .then(
        () => {
          if (mountedRef.current) setConfirmingDelete(null);
        },
        (error: unknown) => {
          if (!mountedRef.current) return;
          setConfirmingDelete({
            busy: false,
            error:
              error instanceof Error ? error.message : DELETE_FAILED_MESSAGE,
          });
        },
      );
  };

  const confirmDiscard = async (): Promise<void> => {
    if (!onDiscard || confirmingDiscard?.busy) return;
    setConfirmingDiscard({ busy: true, error: null });
    try {
      await onDiscard();
      if (!mountedRef.current || targetKeyRef.current !== targetKey) return;
      setEditRevision((revision) => revision + 1);
      setConfirmingDiscard(null);
    } catch (error: unknown) {
      if (!mountedRef.current || targetKeyRef.current !== targetKey) return;
      setConfirmingDiscard({
        busy: false,
        error:
          error instanceof Error ? error.message : "Couldn't discard changes.",
      });
    }
  };

  const menuHandlers: Readonly<
    Record<(typeof WORKFLOW_EDIT_MENU_ACTIONS)[number], (() => void) | null>
  > = {
    toggle: onToggleEnabled ? (): void => onToggleEnabled(!enabled) : null,
    duplicate: plan.primary === 'duplicate' ? null : (onDuplicate ?? null),
    delete: onDelete
      ? (): void => setConfirmingDelete({ busy: false, error: null })
      : null,
  };
  const menuItems: WorkflowEditMenuItem[] = [];
  for (const id of WORKFLOW_EDIT_MENU_ACTIONS) {
    const state = plan.actions[id];
    const onSelect = menuHandlers[id];
    if (!state.visible || !onSelect) continue;
    menuItems.push({
      id,
      label: id === 'toggle' ? (enabled ? 'Turn off' : 'Turn on') : label(id),
      icon: workflowEditMenuIcon(id, enabled),
      testId: testId(id),
      state,
      onSelect,
    });
  }
  const menu =
    menuItems.length > 0 || contributedMore.items.length > 0 ? (
      <WorkflowEditMoreMenu
        name={name}
        items={menuItems}
        contributedItems={contributedMore.items}
        size="compact"
      />
    ) : null;
  const run = actionButton(
    'run',
    onRun,
    'secondary',
    <PlayIcon size="sm" aria-hidden="true" />,
  );
  const shareState = plan.actions.share;
  const share =
    shareState.visible && onShare ? (
      <ShareActionButton
        placement="detail"
        size="compact"
        ariaLabel={actionLabels?.share ?? `Share ${name}`}
        dataTestId={testId('share')}
        disabled={shareState.disabled}
        disabledReason={shareState.reason}
        onClick={onShare}
      />
    ) : null;
  const primary =
    plan.primary === 'duplicate'
      ? actionButton('duplicate', onDuplicate, 'primary')
      : actionButton('save', onSave, 'primary');
  const discard = actionButton(
    'discard',
    onDiscard
      ? (): void => setConfirmingDiscard({ busy: false, error: null })
      : undefined,
    'secondary',
  );
  const assistantToggle = assistant ? (
    <Button
      variant="secondary"
      size="compact"
      pressedHover
      aria-pressed={assistant.open}
      data-testid="workflow-edit-assistant"
      onClick={assistant.onToggle}
    >
      <ChatIcon size="sm" aria-hidden="true" />
      Assistant
    </Button>
  ) : null;
  const secondary =
    secondaryActions || assistantToggle || run || discard ? (
      <>
        {secondaryActions}
        {assistantToggle}
        {run}
        {discard}
      </>
    ) : undefined;
  const off =
    plan.actions.toggle.visible && onToggleEnabled !== undefined && !enabled;

  const saveStateLabel =
    pageBar && plan.saveState === 'new'
      ? null
      : WORKFLOW_EDIT_SAVE_STATE_LABELS[plan.saveState];
  const badgeParts: { readonly testId: string; readonly text: string }[] = [
    ...(ownerLabel !== undefined
      ? [{ testId: 'workflow-edit-owner', text: `Owner: ${ownerLabel}` }]
      : []),
    ...(off ? [{ testId: 'workflow-edit-enabled-state', text: 'Off' }] : []),
    ...(saveStateLabel !== null
      ? [{ testId: 'workflow-edit-save-state', text: saveStateLabel }]
      : []),
  ];
  const actionBar = (
    <DetailMoreItemsContributionProvider
      contribute={contributedMore.contribute}
    >
      <DetailActionBar
        dataTestId="workflow-edit-actions"
        more={menu}
        secondary={secondary}
        share={share ?? undefined}
        primary={primary ?? undefined}
      />
    </DetailMoreItemsContributionProvider>
  );

  return (
    <section
      ref={rootRef}
      className={
        layout === 'fill'
          ? 'flex h-full min-h-0 w-full flex-col'
          : 'flex min-h-0 w-full flex-col'
      }
      aria-label={name}
      data-testid="workflow-edit-shell"
      data-kind={kind}
      data-readonly={plan.saveState === 'read-only' ? 'true' : 'false'}
      data-dirty={plan.dirty ? 'true' : 'false'}
    >
      <PageHeader
        className="shrink-0"
        {...(pageBar
          ? {}
          : {
              back: {
                label: backLabel,
                onClick: onBack,
                testId: testId('back'),
              },
            })}
        title={nameEditor ?? <span className={REPLAY_MASK_CLASS}>{name}</span>}
        titleTestId={testId('name')}
        headingRef={headingRef}
        description={description}
        badge={
          badgeParts.length > 0 ? (
            <>
              {badgeParts.map((part, index) => (
                <Fragment key={part.testId}>
                  {index > 0 ? <span aria-hidden="true">·</span> : null}
                  <span data-testid={part.testId}>{part.text}</span>
                </Fragment>
              ))}
            </>
          ) : undefined
        }
        {...(pageBar ? {} : { actions: actionBar })}
        tabs={
          <TabBar
            items={WORKFLOW_EDIT_SECTIONS.map((id) => ({
              id,
              label: WORKFLOW_EDIT_SECTION_LABELS[id],
              dataTestId: `workflow-edit-tab-${id}`,
              tabId: tabId(id),
            }))}
            value={section}
            onChange={(next): void => onSectionChange(next)}
            label={`${name} sections`}
            panelId={panelId}
            dataTestId="workflow-edit-tabs"
          />
        }
      />
      {notices ? (
        <div className="pt-4 flex shrink-0 flex-col gap-2">{notices}</div>
      ) : null}
      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={tabId(section)}
        className={
          layout === 'fill' ? 'flex min-h-0 flex-1 flex-col pt-6' : 'pt-6'
        }
      >
        {WORKFLOW_EDIT_SECTIONS.filter((id) => visited.includes(id)).map(
          (id) => (
            <div
              key={id === 'runs' ? id : `${id}-${editRevision}`}
              data-testid={`workflow-edit-section-${id}`}
              hidden={id !== section}
              className={
                layout === 'fill' && id === section
                  ? 'flex min-h-0 flex-1 flex-col'
                  : undefined
              }
            >
              {renderSection(id)}
            </div>
          ),
        )}
      </div>
      {pageBar?.actionsTarget
        ? createPortal(actionBar, pageBar.actionsTarget)
        : null}
      {confirmingDelete ? (
        <ConfirmDialog
          title={
            <>
              Delete "<span className={REPLAY_MASK_CLASS}>{name}</span>"?
            </>
          }
          message="This cannot be undone."
          confirmLabel={label('delete')}
          busyLabel="Deleting…"
          busy={confirmingDelete.busy}
          errorMessage={confirmingDelete.error}
          errorSource="workflow-delete"
          destructive
          dataTestId="workflow-edit-delete-dialog"
          confirmTestId={`${testId('delete')}-confirm`}
          onCancel={(): void => setConfirmingDelete(null)}
          onConfirm={confirmDelete}
        />
      ) : null}
      {confirmingDiscard && onDiscard && !unsavedPrompt ? (
        <ConfirmDialog
          title="Discard changes?"
          message={
            kind === 'pipeline'
              ? "You'll lose your unsaved workflow edits and stay in the editor."
              : "You'll lose your unsaved edits and stay in the editor."
          }
          confirmLabel={label('discard')}
          confirmDisabled={plan.actions.discard.disabled}
          busy={confirmingDiscard.busy}
          busyLabel="Discarding…"
          errorMessage={confirmingDiscard.error}
          errorSource="workflow-discard"
          destructive
          dataTestId="workflow-edit-discard-dialog"
          restoreFocusRef={headingRef}
          onCancel={(): void => setConfirmingDiscard(null)}
          onConfirm={confirmDiscard}
        />
      ) : null}
      {unsavedPrompt ? (
        <UnsavedChangesDialog
          name={name}
          saving={unsavedPrompt.saving}
          onSave={unsavedPrompt.onSave}
          onDiscard={unsavedPrompt.onDiscard}
          onKeepEditing={unsavedPrompt.onKeepEditing}
        />
      ) : null}
    </section>
  );
}
