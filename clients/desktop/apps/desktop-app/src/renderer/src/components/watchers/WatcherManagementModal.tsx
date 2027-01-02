import { useBotIdentityDirectory } from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  Stack,
  Fact,
  FactList,
  FieldError,
  Surface,
} from '@canopy/ui-shared/components';
import {
  ChoiceField,
  DialogModal,
  ExecutionActionButton,
  FormField,
  OverlayScrollArea,
  ErrorBanner,
  TextArea,
} from '@canopy/ui-shared/components';
import { useShallow } from 'zustand/react/shallow';
import {
  POSTHOG_REPLAY_BLOCK_CLASS,
  POSTHOG_REPLAY_MASK_CLASS,
} from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import type {
  AppAdvisorWatcherDestination,
  AppAdvisorWatcherSummary,
  AppAdvisorWatcherTarget,
  AppAdvisorWatcherTriggerType,
} from '@canopy/desktop-shared/types';
import {
  WATCHER_DELETED_CHAT_NOT_TOLD,
  WATCHER_MESSAGE_MAY_ARRIVE,
  WATCHER_STOPPED_REMOVAL_QUEUED,
} from '@canopy/desktop-shared/types/local-watchers';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  readWatcherListed,
  useAppAdvisorWatchersStore,
  type AppAdvisorWatchersStore,
} from '@/stores/appAdvisorWatchersStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import {
  formatGitHubRunSampleLabel,
  githubRunSampleOverflow,
  githubWatcherTargetDisplay,
  liveWatcherDestinationTitle,
  triggerTitle,
  watcherDestinationDisplay,
  watcherOwnerDelegateDisplay,
  watcherStatusLabelWithFailure,
  watcherTargetDisplay,
  localWatcherProgressLabel,
  watcherTitleReplayClass,
} from './watcherDisplay';
import { formatRelativeTime } from '@/lib/format';
import { jumpToWatcherSubscriberChat } from './jumpToWatcherSubscriberChat';
import {
  WatcherRecipientPicker,
  type WatcherRecipientGroup,
} from './WatcherRecipientPicker';

export interface WatcherManagementModalAddConfig {
  trigger: AppAdvisorWatcherTriggerType;
  target: AppAdvisorWatcherTarget;
  recipientGroups: WatcherRecipientGroup[];
  heading?: string;
  description?: string;
}

export interface WatcherManagementModalProps {
  title: string;
  emptyMessage: string;
  watchers: AppAdvisorWatcherSummary[];
  onClose: () => void;
  onJumpToChat?: (
    watcher: AppAdvisorWatcherSummary,
  ) => { ok: true } | { ok: false; error: string };
  add?: WatcherManagementModalAddConfig;
  allowEditFollowUp?: boolean;
  ownerDocument?: Document;
}

interface RowJumpError {
  watcherId: string;
  message: string;
}

interface DeleteFailure {
  readonly message: string;
  readonly row?: AppAdvisorWatcherSummary;
  readonly stays: boolean;
}

function settleDeleteFailures(
  failures: ReadonlyMap<string, DeleteFailure>,
  watchers: readonly AppAdvisorWatcherSummary[],
): ReadonlyMap<string, DeleteFailure> {
  const next = new Map(failures);
  let changed = false;
  for (const [id, failure] of Array.from(failures)) {
    const row = watchers.find((watcher) => watcher.id === id);
    if (failure.stays ? !row : row && row !== failure.row) {
      changed = true;
      if (row) next.set(id, { ...failure, row });
      else next.delete(id);
    }
  }
  return changed ? next : failures;
}

const DELETE_FAILED = 'Could not delete watcher.';

function deleteFailureCopy(message: string): {
  error: string;
  details?: string;
} {
  return message === WATCHER_DELETED_CHAT_NOT_TOLD ||
    message === WATCHER_STOPPED_REMOVAL_QUEUED
    ? { error: message }
    : { error: DELETE_FAILED, details: message };
}

export function WatcherManagementModal({
  title,
  emptyMessage,
  watchers,
  onClose,
  onJumpToChat,
  add,
  allowEditFollowUp = false,
  ownerDocument,
}: WatcherManagementModalProps): JSX.Element {
  const botDirectory = useBotIdentityDirectory();
  const modalDocument = ownerDocument ?? document;
  const deleteErrors = useAppAdvisorWatchersStore((s) => s.deleteErrors);
  const deleteWatcher = useAppAdvisorWatchersStore(
    (s): AppAdvisorWatchersStore['deleteWatcher'] => s.deleteWatcher,
  );
  const createWatcher = useAppAdvisorWatchersStore(
    (s): AppAdvisorWatchersStore['createWatcher'] => s.createWatcher,
  );
  const updateWatcherFollowUp = useAppAdvisorWatchersStore(
    (s): AppAdvisorWatchersStore['updateWatcherFollowUp'] =>
      s.updateWatcherFollowUp,
  );
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(
    null,
  );
  const confirmingDeleteRef = useRef(confirmingDeleteId);
  confirmingDeleteRef.current = confirmingDeleteId;
  const [notifySubscriber, setNotifySubscriber] = useState(false);
  const [jumpError, setJumpError] = useState<RowJumpError | null>(null);
  const watchersRef = useRef(watchers);
  watchersRef.current = watchers;
  const [deleteFailures, setDeleteFailures] = useState<
    ReadonlyMap<string, DeleteFailure>
  >(() => new Map());
  const unlistedDeleteFailures = Array.from(deleteFailures).filter(
    ([watcherId, { stays }]) =>
      !stays && !watchers.some((watcher) => watcher.id === watcherId),
  );
  const clearDeleteFailure = useCallback((watcherId: string): void => {
    setDeleteFailures((current) => {
      if (!current.has(watcherId)) return current;
      const next = new Map(current);
      next.delete(watcherId);
      return next;
    });
  }, []);
  useEffect(() => {
    setDeleteFailures((current) => settleDeleteFailures(current, watchers));
  }, [watchers]);
  const askedFailuresRef = useRef(new WeakSet<DeleteFailure>());
  useEffect(() => {
    for (const [watcherId, failure] of Array.from(deleteFailures)) {
      if (!failure.row || failure.stays) continue;
      if (askedFailuresRef.current.has(failure)) continue;
      askedFailuresRef.current.add(failure);
      void readWatcherListed(failure.row).then((listed) => {
        if (listed !== true) return;
        setDeleteFailures((current) =>
          current.get(watcherId) === failure &&
          watchersRef.current.some(({ id }) => id === watcherId)
            ? new Map(current).set(watcherId, { ...failure, stays: true })
            : current,
        );
      });
    }
  }, [deleteFailures]);
  const liveDestinationTitles = useChatSidebarStore(
    useShallow((s) =>
      watchers.map((watcher) =>
        liveWatcherDestinationTitle(s.worktrees, watcher.destination),
      ),
    ),
  );

  const [addRecipient, setAddRecipient] =
    useState<AppAdvisorWatcherDestination | null>(null);
  const [addFollowUp, setAddFollowUp] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [addBusy, setAddBusy] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState(false);

  const handleAdd = useCallback(async (): Promise<void> => {
    if (!add) return;
    if (!addRecipient) {
      setAddError('Select a chat to notify.');
      return;
    }
    setAddBusy(true);
    setAddError(null);
    const trimmed = addFollowUp.trim();
    const result = await createWatcher({
      destination: addRecipient,
      watcher: {
        trigger: add.trigger,
        target: add.target,
        followUpInstruction: trimmed.length > 0 ? trimmed : undefined,
      },
    });
    setAddBusy(false);
    if (result.ok) {
      setAddRecipient(null);
      setAddFollowUp('');
      setAddError(null);
    } else {
      setAddError(result.error);
    }
  }, [add, addRecipient, addFollowUp, createWatcher]);

  const handleStartEdit = useCallback(
    (watcher: AppAdvisorWatcherSummary): void => {
      setEditingId(watcher.id);
      setEditText(watcher.followUpInstruction ?? '');
      setEditError(null);
    },
    [],
  );

  const handleSaveEdit = useCallback(async (): Promise<void> => {
    if (!editingId) return;
    setEditBusy(true);
    setEditError(null);
    const result = await updateWatcherFollowUp(editingId, editText);
    setEditBusy(false);
    if (result.ok) {
      setEditingId(null);
      setEditText('');
    } else {
      setEditError(result.error);
    }
  }, [editingId, editText, updateWatcherFollowUp]);
  const modalChatId = useMemo(() => {
    const chatIds = new Set(
      watchers
        .map((watcher) => watcher.destination.chatId)
        .filter((chatId): chatId is string => typeof chatId === 'string'),
    );
    return chatIds.size === 1 ? Array.from(chatIds)[0] : undefined;
  }, [watchers]);

  useCurrentUiStateReporter('appAdvisor.watchersModal', {
    open: true,
    watcherCount: watchers.length,
    confirmingDelete: confirmingDeleteId !== null,
    ...(modalChatId ? { chatId: modalChatId } : {}),
  });

  useEffect(() => {
    if (
      confirmingDeleteId &&
      !watchers.some((watcher) => watcher.id === confirmingDeleteId)
    ) {
      setConfirmingDeleteId(null);
      setNotifySubscriber(false);
    }
    if (jumpError && !watchers.some((w) => w.id === jumpError.watcherId)) {
      setJumpError(null);
    }
    if (editingId && !watchers.some((w) => w.id === editingId)) {
      setEditingId(null);
      setEditText('');
      setEditError(null);
    }
  }, [watchers, confirmingDeleteId, jumpError, editingId]);

  const handleDeleteClick = useCallback(
    (watcherId: string): void => {
      if (confirmingDeleteId !== watcherId) {
        setConfirmingDeleteId(watcherId);
        setNotifySubscriber(false);
        return;
      }
      const requestedNotify =
        notifySubscriber &&
        !watchersRef.current.find(({ id }) => id === watcherId)?.waiting;
      clearDeleteFailure(watcherId);
      void deleteWatcher(watcherId, {
        notifySubscriber: requestedNotify,
      }).then((result) => {
        if (!result.ok) {
          const row = watchersRef.current.find(({ id }) => id === watcherId);
          const failure: DeleteFailure = {
            message: result.error,
            ...(row ? { row } : {}),
            stays: false,
          };
          setDeleteFailures((current) =>
            new Map(current).set(watcherId, failure),
          );
          return;
        }
        if (confirmingDeleteRef.current === watcherId) {
          setConfirmingDeleteId(null);
          setNotifySubscriber(false);
        }
      });
    },
    [clearDeleteFailure, confirmingDeleteId, deleteWatcher, notifySubscriber],
  );

  const handleCancelDelete = useCallback((): void => {
    setConfirmingDeleteId(null);
    setNotifySubscriber(false);
  }, []);

  const handleJumpClick = useCallback(
    (watcher: AppAdvisorWatcherSummary): void => {
      const result = onJumpToChat
        ? onJumpToChat(watcher)
        : jumpToWatcherSubscriberChat(watcher);
      if (result.ok) {
        setJumpError(null);
        onClose();
      } else {
        setJumpError({ watcherId: watcher.id, message: result.error });
      }
    },
    [onClose, onJumpToChat],
  );

  return (
    <DialogModal
      inset="flush"
      title={title}
      onClose={onClose}
      ownerDocument={modalDocument}
      dataTestId="watcher-management-modal"
      maxWidth="md"
      maxHeight="70vh"
      headerAlignment="center"
      placement="center"
      scrollableBody={false}
      trapFocus
    >
      <OverlayScrollArea
        className="flex-1"
        viewportClassName="overscroll-contain"
      >
        <div className="p-2">
          {add && (
            <Surface
              variant="section"
              boundary="muted-bottom"
              padding="compact"
              gap="inline"
              data-testid="watcher-management-add-section"
            >
              <Stack gap="tight">
                <div className="text-xs font-medium fg-secondary">
                  {add.heading ?? 'Add a watcher'}
                </div>
                {add.description && (
                  <p className="text-2xs fg-secondary">{add.description}</p>
                )}
              </Stack>
              <Stack gap="inline">
                <div className="flex items-center gap-2">
                  <span className="w-20 shrink-0 text-2xs fg-secondary">
                    Notify
                  </span>
                  <WatcherRecipientPicker
                    groups={add.recipientGroups}
                    value={addRecipient}
                    onChange={(destination): void => {
                      setAddRecipient(destination);
                      setAddError(null);
                    }}
                    dataTestId="watcher-management-add-recipient"
                  />
                </div>
                <TextArea
                  aria-label="Follow-up instruction (optional)"
                  value={addFollowUp}
                  onChange={(event): void => setAddFollowUp(event.target.value)}
                  placeholder="Optional follow-up instruction for the notified chat…"
                  rows={2}
                  data-testid="watcher-management-add-followup"
                />
                <div className="flex items-center justify-between gap-2">
                  {addError ? (
                    <FieldError
                      id="watcher-management-add-error"
                      announce
                      data-testid="watcher-management-add-error"
                    >
                      {addError}
                    </FieldError>
                  ) : (
                    <span />
                  )}
                  <ExecutionActionButton
                    disabled={addBusy || !addRecipient}
                    onClick={(): void => {
                      void handleAdd();
                    }}
                    dataTestId="watcher-management-add-submit"
                    label={addBusy ? 'Adding…' : 'Add watcher'}
                    ariaLabel="Add watcher"
                    variant="primary"
                    stopKeyDownPropagation={false}
                  />
                </div>
              </Stack>
            </Surface>
          )}
          <div className="flex min-h-0 flex-col">
            {unlistedDeleteFailures.map(([watcherId, { message }]) => (
              <ErrorBanner
                key={watcherId}
                errorSource="watcher-management-modal"
                testId={`watcher-management-delete-failure-${watcherId}`}
                {...deleteFailureCopy(message)}
                onDismiss={(): void => clearDeleteFailure(watcherId)}
                dismissTestId={`watcher-management-delete-failure-dismiss-${watcherId}`}
              />
            ))}
            {watchers.length === 0 ? (
              <p
                className="text-s fg-secondary"
                data-testid="watcher-management-empty"
              >
                {emptyMessage}
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {watchers.map((watcher, index) => {
                  const target = watcherTargetDisplay(watcher.target);
                  const github = githubWatcherTargetDisplay(watcher.target);
                  const destinationLabel = watcherDestinationDisplay(
                    watcher.destination,
                    liveDestinationTitles[index],
                    (botId) => botDirectory?.get(botId)?.name,
                  );
                  const owner = watcher.ownerDelegate
                    ? watcherOwnerDelegateDisplay(watcher.ownerDelegate)
                    : null;
                  const isConfirming = confirmingDeleteId === watcher.id;
                  const waiting = watcher.waiting === true;
                  const canEditFollowUp = allowEditFollowUp && !waiting;
                  const deleteError =
                    deleteFailures.get(watcher.id)?.message ??
                    deleteErrors[watcher.id];
                  const rowJumpError =
                    jumpError?.watcherId === watcher.id
                      ? jumpError.message
                      : null;
                  return (
                    <Surface
                      key={watcher.id}
                      data-testid={`watcher-management-row-${watcher.id}`}
                      as="li"
                      variant="subtle"
                      padding="compact"
                    >
                      <Stack gap="item" className="min-w-0">
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                          <Stack gap="tight">
                            <div>
                              <div
                                className={`${watcherTitleReplayClass(watcher.target)} break-words text-s font-normal fg-primary`}
                              >
                                {watcher.label || target.title}
                              </div>
                              <div className="mt-0.5 break-words text-xs fg-tertiary">
                                {triggerTitle(watcher.trigger)}
                              </div>
                            </div>
                            {watcher.localProgress && (
                              <div
                                className="text-xs fg-secondary"
                                data-testid={`local-watcher-progress-${watcher.id}`}
                              >
                                {localWatcherProgressLabel(watcher)}
                              </div>
                            )}
                          </Stack>
                          <FactList
                            labelWidth="6.5rem"
                            columnGap="3"
                            rowGap="1"
                          >
                            <Fact label="Watching">
                              <span className="inline-flex flex-wrap items-baseline gap-1">
                                <span
                                  className={`${watcherTitleReplayClass(watcher.target)} font-medium`}
                                >
                                  {target.title}
                                </span>
                                {target.subtitle && (
                                  <span className="fg-secondary">
                                    · {target.subtitle}
                                  </span>
                                )}
                              </span>
                            </Fact>
                            <Fact
                              label="Subscribed chat"
                              dataTestId={`watcher-management-destination-${watcher.id}`}
                            >
                              <span className={POSTHOG_REPLAY_MASK_CLASS}>
                                {destinationLabel}
                              </span>
                            </Fact>
                            {owner && (
                              <Fact
                                label="Helper agent"
                                dataTestId={`watcher-management-owner-${watcher.id}`}
                              >
                                {owner.name}
                                {owner.detail && (
                                  <span className="fg-secondary">
                                    {` · ${owner.detail}`}
                                  </span>
                                )}
                              </Fact>
                            )}
                            <Fact label="Created">
                              {formatRelativeTime(watcher.createdAt)}
                            </Fact>
                            <Fact
                              label="Status"
                              dataTestId={`watcher-management-status-${watcher.id}`}
                            >
                              {watcherStatusLabelWithFailure(watcher)}
                            </Fact>
                            {(waiting ||
                              watcher.status === 'delivery_failed') &&
                              watcher.deliveryError && (
                                <Fact
                                  label="Delivery error"
                                  valueTone="destructive"
                                  dataTestId={`watcher-management-delivery-error-${watcher.id}`}
                                >
                                  <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
                                    {watcher.deliveryError}
                                  </span>
                                </Fact>
                              )}
                          </FactList>
                          {github &&
                            (github.filters.length > 0 ||
                              github.sample.length > 0) && (
                              <div
                                className="flex flex-col gap-1"
                                data-testid={`watcher-management-github-${watcher.id}`}
                              >
                                {github.filters.length > 0 && (
                                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs">
                                    {github.filters.map((filter) => (
                                      <span key={filter.label}>
                                        <span className="fg-secondary">
                                          {filter.label}:
                                        </span>{' '}
                                        <span className="fg-primary">
                                          {filter.value}
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {github.sample.length > 0 && (
                                  <ul className="flex flex-col gap-0.5">
                                    {github.sample.map((run) => (
                                      <li
                                        key={`${run.repository}#${run.runId}`}
                                        className="truncate text-2xs fg-secondary"
                                      >
                                        {formatGitHubRunSampleLabel(run)}
                                      </li>
                                    ))}
                                    {githubRunSampleOverflow(
                                      github,
                                      github.sample.length,
                                    ) > 0 && (
                                      <li className="text-2xs fg-secondary/80">
                                        +
                                        {githubRunSampleOverflow(
                                          github,
                                          github.sample.length,
                                        )}{' '}
                                        more
                                      </li>
                                    )}
                                  </ul>
                                )}
                              </div>
                            )}
                          {(watcher.followUpInstruction || canEditFollowUp) && (
                            <div className="text-xs">
                              {canEditFollowUp && editingId === watcher.id ? (
                                <Stack gap="tight">
                                  <FormField label="Follow-up instruction">
                                    {(control) => (
                                      <TextArea
                                        {...control}
                                        value={editText}
                                        onChange={(event): void =>
                                          setEditText(event.target.value)
                                        }
                                        rows={2}
                                        placeholder="Instruction for the notified chat…"
                                        data-testid={`watcher-management-edit-followup-${watcher.id}`}
                                      />
                                    )}
                                  </FormField>
                                  {editError && (
                                    <FieldError
                                      id={`watcher-management-edit-error-${watcher.id}`}
                                      announce
                                      data-testid={`watcher-management-edit-error-${watcher.id}`}
                                    >
                                      {editError}
                                    </FieldError>
                                  )}
                                  <div className="flex items-center gap-2">
                                    <ExecutionActionButton
                                      disabled={editBusy}
                                      onClick={(): void => {
                                        void handleSaveEdit();
                                      }}
                                      dataTestId={`watcher-management-edit-save-${watcher.id}`}
                                      label={editBusy ? 'Saving…' : 'Save'}
                                      ariaLabel="Save"
                                      variant="primary"
                                      stopKeyDownPropagation={false}
                                    />
                                    <ExecutionActionButton
                                      onClick={(): void => {
                                        setEditingId(null);
                                        setEditText('');
                                        setEditError(null);
                                      }}
                                      label="Cancel"
                                      ariaLabel="Cancel"
                                      variant="text"
                                      stopKeyDownPropagation={false}
                                    />
                                  </div>
                                </Stack>
                              ) : (
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="fg-secondary">
                                      Follow-up
                                    </span>{' '}
                                    <span
                                      className={`${POSTHOG_REPLAY_BLOCK_CLASS} break-words fg-primary`}
                                    >
                                      {watcher.followUpInstruction || 'None'}
                                    </span>
                                  </div>
                                  {canEditFollowUp && (
                                    <ExecutionActionButton
                                      onClick={(): void =>
                                        handleStartEdit(watcher)
                                      }
                                      dataTestId={`watcher-management-edit-followup-button-${watcher.id}`}
                                      label="Edit"
                                      ariaLabel="Edit"
                                      variant="text"
                                      stopKeyDownPropagation={false}
                                    />
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="flex min-w-0 flex-col items-end gap-1">
                          <div className="-mr-2.5 flex flex-wrap items-center gap-0">
                            <ExecutionActionButton
                              onClick={(): void => handleJumpClick(watcher)}
                              dataTestId={`watcher-management-jump-${watcher.id}`}
                              label="Jump to chat"
                              ariaLabel="Jump to chat"
                              variant="text"
                              stopKeyDownPropagation={false}
                            />
                            {isConfirming ? (
                              <ExecutionActionButton
                                onClick={(): void =>
                                  handleDeleteClick(watcher.id)
                                }
                                dataTestId={`watcher-management-confirm-delete-${watcher.id}`}
                                label="Confirm delete"
                                ariaLabel="Confirm delete"
                                variant="destructive"
                                stopKeyDownPropagation={false}
                              />
                            ) : (
                              <ExecutionActionButton
                                onClick={(): void =>
                                  handleDeleteClick(watcher.id)
                                }
                                dataTestId={`watcher-management-delete-${watcher.id}`}
                                label="Delete"
                                ariaLabel="Delete"
                                variant="text"
                                stopKeyDownPropagation={false}
                              />
                            )}
                          </div>
                          {isConfirming && (
                            <div className="flex flex-col items-end gap-0.5">
                              {!waiting && (
                                <ChoiceField
                                  label="Notify subscribing chat"
                                  checked={notifySubscriber}
                                  data-testid={`watcher-management-notify-${watcher.id}`}
                                  onChange={(event): void =>
                                    setNotifySubscriber(event.target.checked)
                                  }
                                />
                              )}
                              <span className="max-w-64 text-right text-3xs fg-secondary">
                                {waiting
                                  ? `Delete this watcher? ${WATCHER_MESSAGE_MAY_ARRIVE}`
                                  : 'Sends a final watcher-deleted message to the chat that subscribed to this watcher.'}
                              </span>
                              <ExecutionActionButton
                                onClick={handleCancelDelete}
                                label="Cancel"
                                ariaLabel="Cancel"
                                variant="text"
                                stopKeyDownPropagation={false}
                              />
                            </div>
                          )}
                          {deleteError && (
                            <ErrorBanner
                              errorSource="watcher-management-modal"
                              className=""
                              testId={`watcher-management-delete-error-${watcher.id}`}
                              error={deleteFailureCopy(deleteError).error}
                            />
                          )}
                          {rowJumpError && (
                            <ErrorBanner
                              errorSource="watcher-management-modal-row-jump"
                              className=""
                              testId={`watcher-management-jump-error-${watcher.id}`}
                              error={rowJumpError}
                            />
                          )}
                        </div>
                      </Stack>
                    </Surface>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </OverlayScrollArea>
    </DialogModal>
  );
}
