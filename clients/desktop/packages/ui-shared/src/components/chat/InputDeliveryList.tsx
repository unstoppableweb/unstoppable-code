'use client';

import { Stack } from '../../primitives/Stack';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type JSX,
} from 'react';
import {
  chatInputReasonText,
  type ChatInputDeliveryAction,
  type ChatInputDeliveryView,
} from '@canopy/protocol/remote-control/shell';
import { TrashIcon } from '../../icons';
import { Button } from '../../primitives/Button';
import { Tooltip } from '../../primitives/Tooltip';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import {
  AgentSentTitle,
  useAgentSentBotTint,
  type AgentSentReceivingContext,
} from './AgentSentTitle';
import { useAgentSentReceivingContext } from './AgentSentReceivingContext';
import { MessageEditCard } from './MessageEditCard';
import { WatcherFiredTitle } from './WatcherFiredTitle';
import { QueuedWatcherRow } from './QueuedWatcherRow';
import { hostMessagePresentation } from './SteeringRequestTitle';
import {
  MessageEditBadge,
  MessageEditNotice,
  MessageEditSurface,
} from './MessageEditEntry';

const LABELS = {
  // Rows here are input into a live session, almost always a steer into the
  // running turn, so until the provider takes one it reads as steering
  // (CAN-7354). A Bot's handoff to a managed terminal shares this ledger and
  // label; the view has no field that tells it apart.
  sending: 'Steering…',
  pending: 'Steering…',
  cancelling: 'Cancelling',
  editing: 'Editing',
  cancelled: 'Cancelled',
  'picked-up': 'Picked up',
  uncertain: 'Delivery uncertain',
  queued: 'Queued',
};

/**
 * A steer the running turn hasn't taken yet, including one being withdrawn,
 * shows in the gray bubble (CAN-7354). Once it is taken, refused or its turn
 * ends, the row reads as an ordinary message.
 */
function isSteerInFlight(state: ChatInputDeliveryView['state']): boolean {
  return state === 'sending' || state === 'pending' || state === 'cancelling';
}

const DRAFT_REVISION_TIMEOUT_MS = 10_000;
// A Save or Close the host didn't confirm keeps the editor read-only until a
// row update shows whether it was applied, at most this long.
const UNCONFIRMED_OUTCOME_WAIT_MS = 10_000;

/**
 * Why a host refused a delivery row's action, for a surface that can tell
 * (CAN-8838). `stale`: the row changed there since the text's base, so
 * pressing again replaces it. `unconfirmed`: no answer came, so the editor
 * waits for the row to show the outcome. Any other failure keeps the base.
 */
export class InputDeliveryRefusal extends Error {
  override readonly name = 'InputDeliveryRefusal';
  constructor(
    message: string,
    readonly reason: 'stale' | 'unconfirmed',
  ) {
    super(message);
  }
}

/**
 * Rethrows a computer's refusal of a delivery action, typed by its code,
 * for a surface that receives it untyped (web Remote Control, CAN-8921), as
 * the desktop's paired adapter types it (CAN-8838). A stale refusal moves
 * the editor's base. A call that computer never answered (it timed out, or
 * its outcome is unknown, as after a dropped connection) is unconfirmed: it
 * may have run there, so the row decides. Anything else is rethrown as it
 * came.
 */
export function rethrowInputDeliveryRefusal(error: unknown): never {
  if (!(error instanceof Error) || error instanceof InputDeliveryRefusal)
    throw error;
  const code = 'code' in error ? error.code : undefined;
  if (code === 'external.message_changed')
    throw new InputDeliveryRefusal(error.message, 'stale');
  if (code === 'timeout' || ('outcome' in error && error.outcome === 'unknown'))
    throw new InputDeliveryRefusal(
      "That computer didn't confirm the change. Review the message's status.",
      'unconfirmed',
    );
  throw error;
}
// An Edit that settles without opening the row (one that timed out resolves
// too) stops waiting for it after this long.
const EDIT_CLAIM_TIMEOUT_MS = 5_000;

export interface InputDeliveryListProps {
  receivingContext?: AgentSentReceivingContext;
  /** Host notice outlives a conditionally mounted queue list; empty clears it. */
  onError?: (message: string) => void;
  rows: readonly ChatInputDeliveryView[];
  onFocusedRowRemoved?: () => void;
  onAction: (
    row: ChatInputDeliveryView,
    action: ChatInputDeliveryAction,
    text?: string,
  ) => Promise<void>;
  /**
   * The actions this surface may take, for every row or per row; others
   * aren't offered. Omitted, every action is (a paired computer's chat takes
   * only some, CAN-8532).
   */
  actions?:
    | ReadonlySet<ChatInputDeliveryAction>
    | ((row: ChatInputDeliveryView) => ReadonlySet<ChatInputDeliveryAction>);
  /**
   * A row opened for editing elsewhere takes neither focus nor a draft from
   * this surface until it presses Edit on that row.
   */
  requireLocalEdit?: boolean;
  /**
   * Edit opens a session under a token minted here, which the editor's
   * writes carry (CAN-8815). The row is this surface's while it shows that
   * token, so its draft saves while typing; a reopen elsewhere ends it.
   */
  editTokens?: boolean;
  /**
   * A host's status line for a typed steer the running turn hasn't taken
   * yet, in place of `label` ("Steering…"), such as the first-steer note
   * (CAN-10306). It owns its live region, so its controls stay out of it.
   */
  steeringStatus?: ComponentType<InputDeliverySteeringStatusProps>;
}

export interface InputDeliverySteeringStatusProps {
  readonly rowId: string;
  readonly label: string;
}

interface InputDeliveryRowProps {
  row: ChatInputDeliveryView;
  onAction: InputDeliveryListProps['onAction'];
  receivingContext?: AgentSentReceivingContext;
  /** Reports an action's outcome so the list can outlive a removed row. */
  onActionSettled: (rowId: string, error: string) => void;
  reportErrorInHost: boolean;
  actions?: ReadonlySet<ChatInputDeliveryAction>;
  requireLocalEdit: boolean;
  editTokens: boolean;
  steeringStatus?: ComponentType<InputDeliverySteeringStatusProps>;
}

const InputDeliveryRow = memo(function InputDeliveryRow({
  row,
  onAction,
  receivingContext: explicitContext,
  onActionSettled,
  reportErrorInHost,
  actions,
  requireLocalEdit,
  editTokens,
  steeringStatus: SteeringStatus,
}: InputDeliveryRowProps): JSX.Element {
  const offers = (action: ChatInputDeliveryAction): boolean =>
    actions === undefined || actions.has(action);
  const receivingContext = useAgentSentReceivingContext(explicitContext);
  const botTint = useAgentSentBotTint(row.agentSent);
  const agentTitle = row.agentSent ? (
    <AgentSentTitle
      agentSent={row.agentSent}
      receivingContext={receivingContext}
    />
  ) : null;
  // The editor's text and the revision it's based on, set together so a Save
  // or Close never pairs text from one revision with another (CAN-8838).
  const [edit, setEdit] = useState({
    text: row.draft ?? row.text,
    base: row.revision,
  });
  const draft = edit.text;
  const [acting, setBusy] = useState(false);
  // A saved draft bumps the row revision on the host. Hold every action until
  // that revision arrives so none is sent with the one the draft replaced.
  const [draftSave, setDraftSave] = useState<{ revision: number }>();
  const awaitingDraftRevision =
    row.state === 'editing' &&
    draftSave !== undefined &&
    row.revision <= draftSave.revision;
  const busy = acting || awaitingDraftRevision;
  // Text typed after Save or Close is pressed would never be sent.
  const [closing, setClosing] = useState(false);
  // An unconfirmed Save or Close may still be applied there: the revision it
  // was sent at, until the row moves on.
  const [awaitingOutcome, setAwaitingOutcome] = useState<number>();
  useEffect(() => {
    if (awaitingOutcome === undefined) return;
    if (row.revision !== awaitingOutcome || row.state !== 'editing') {
      setAwaitingOutcome(undefined);
      return;
    }
    const timer = setTimeout(
      () => setAwaitingOutcome(undefined),
      UNCONFIRMED_OUTCOME_WAIT_MS,
    );
    return (): void => clearTimeout(timer);
  }, [awaitingOutcome, row.revision, row.state]);
  const [error, setError] = useState('');
  const [resendWarningOpen, setResendWarningOpen] = useState(false);
  useEffect(() => {
    if (!awaitingDraftRevision) return;
    // A host can acknowledge the draft before running it (the Portal answers
    // 202), so a draft that later fails never bumps the revision. Release the
    // wait instead of leaving the row locked.
    const timer = setTimeout(() => {
      setDraftSave(undefined);
      setError('Your draft wasn’t confirmed. Check your edits before saving.');
    }, DRAFT_REVISION_TIMEOUT_MS);
    return (): void => clearTimeout(timer);
  }, [awaitingDraftRevision, draftSave]);
  const pendingAction = useRef(false);
  // An Edit pressed here waits ('pending') until it succeeds ('settled'), and
  // the row is this surface's ('owned') only once it is open after that.
  // Only an owned row takes focus and drafts here: one opened while the Edit
  // is in flight, or after it failed, never is.
  const editClaim = useRef<'pending' | 'settled' | 'owned' | null>(null);
  const editClaimTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Where drafts don't save here, Save and Close send the revision the local
  // text is based on, so a newer draft saved elsewhere refuses them instead
  // of being replaced. It follows the row while nothing is typed here.
  const holdsBase = requireLocalEdit && !offers('save-draft');
  // The sessions this surface's Edits asked for (CAN-8815), one live while
  // the row shows it. An unconfirmed Edit's stays through a retry, as that
  // computer may hold it (CAN-8910). Without one the editor's writes hold
  // their base as above.
  const editTokenSet = useRef<readonly string[]>([]);
  const session = (): string | undefined =>
    editTokens &&
    row.state === 'editing' &&
    row.editToken !== undefined &&
    editTokenSet.current.includes(row.editToken)
      ? row.editToken
      : undefined;
  // Once the row shows one of them, the others can no longer open it.
  useEffect(() => {
    if (row.editToken && editTokenSet.current.includes(row.editToken))
      editTokenSet.current = [row.editToken];
  }, [row.editToken]);
  const owns = (): boolean =>
    editTokens ? session() !== undefined : editClaim.current === 'owned';
  // After a stale Save or Close, only a press sends again: the base moved to
  // the newer draft, which typed text must not reach on its own (CAN-8815).
  const staleHold = useRef(false);
  useEffect(() => {
    if (row.state === 'editing') {
      if (editClaim.current === 'settled') editClaim.current = 'owned';
    } else if (editClaim.current !== 'pending') editClaim.current = null;
  }, [row.state, row.revision]);
  useEffect(() => (): void => clearTimeout(editClaimTimer.current), []);
  const editFocus = useRef<{ allowed: boolean; dispose: () => void } | null>(
    null,
  );
  useEffect(
    () => (): void => {
      editFocus.current?.dispose();
    },
    [],
  );
  const rowRef = useRef<HTMLDivElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const resendButtonRef = useRef<HTMLButtonElement>(null);
  const resendKeepButtonRef = useRef<HTMLButtonElement>(null);
  const returnEditFocus = useRef(false);
  const localDraft = useRef(false);
  const saveRevision = useRef<{ revision: number; draft: string } | undefined>(
    undefined,
  );
  const currentAction = useRef({ row, onAction });
  useEffect(() => {
    currentAction.current = { row, onAction };
  }, [row, onAction]);
  useEffect(() => {
    if (row.state !== 'editing') staleHold.current = false;
    if (row.state !== 'editing' || !localDraft.current) {
      setEdit({ text: row.draft ?? row.text, base: row.revision });
      localDraft.current = false;
      // The adopted draft is the base now: typing on it autosaves again.
      staleHold.current = false;
    } else if (
      // This surface's own draft, shown back (CAN-8815): typed text goes on
      // from it. A draft saved elsewhere never moves the base.
      editTokens &&
      saveRevision.current?.revision === row.revision - 1 &&
      saveRevision.current.draft === row.draft
    ) {
      const base = row.revision;
      setEdit((current) => ({ ...current, base }));
    }
  }, [row.draft, row.text, row.state, row.revision, editTokens]);
  useEffect(() => {
    if (row.state !== 'uncertain') setResendWarningOpen(false);
  }, [row.state]);
  useLayoutEffect(() => {
    if (resendWarningOpen) resendKeepButtonRef.current?.focus();
  }, [resendWarningOpen]);
  const act = async (
    action: ChatInputDeliveryAction,
    text?: string,
  ): Promise<void> => {
    if (pendingAction.current || busy) return;
    if (row.state === 'editing') {
      const element = rowRef.current;
      returnEditFocus.current =
        element?.contains(element.ownerDocument.activeElement) ?? false;
    }
    const minted = editTokens && action === 'edit' ? crypto.randomUUID() : '';
    if (minted)
      editTokenSet.current = [...editTokenSet.current, minted].slice(-4);
    if (action === 'edit') {
      clearTimeout(editClaimTimer.current);
      editClaim.current = 'pending';
      editFocus.current?.dispose();
      const document = rowRef.current?.ownerDocument;
      const attempt = {
        allowed: true,
        dispose: (): void => document?.removeEventListener('focusin', onFocus),
      };
      const onFocus = (): void => {
        attempt.allowed = false;
      };
      editFocus.current = attempt;
      document?.addEventListener('focusin', onFocus);
    }
    pendingAction.current = true;
    setBusy(true);
    setClosing(action === 'save' || action === 'close-editor');
    setError('');
    try {
      const token = action === 'edit' ? minted || undefined : session();
      const closes = action === 'save' || action === 'close-editor';
      await onAction(
        {
          ...row,
          revision:
            closes && (holdsBase || editTokens) ? edit.base : row.revision,
          // Only this surface's session crosses, never one shown from
          // elsewhere.
          editToken: action === 'edit' || closes ? token : undefined,
        },
        action,
        text,
      );
      const opened = currentAction.current.row;
      if (action === 'edit' && editClaim.current === 'pending') {
        if (
          opened.state === 'editing' &&
          (!editTokens || opened.editToken === minted)
        ) {
          // Already open for this Edit: it takes focus now.
          editClaim.current = 'owned';
          // Only where the row's opening didn't focus it already, and only
          // if nothing else took focus since Edit was pressed.
          const input = editorRef.current;
          if (
            input &&
            requireLocalEdit &&
            editFocus.current?.allowed === true
          ) {
            input.focus({ preventScroll: true });
            input.setSelectionRange(input.value.length, input.value.length);
          }
          editFocus.current?.dispose();
          editFocus.current = null;
        } else {
          editClaim.current = 'settled';
          editClaimTimer.current = setTimeout(() => {
            if (editClaim.current === 'settled') editClaim.current = null;
          }, EDIT_CLAIM_TIMEOUT_MS);
        }
      }
      onActionSettled(row.id, '');
    } catch (failure) {
      // Only a stale refusal shows the change, so pressing again replaces it.
      // Any other failure keeps the base: a retry can't pass a newer draft.
      if (
        (action === 'save' || action === 'close-editor') &&
        failure instanceof InputDeliveryRefusal &&
        failure.reason === 'stale' &&
        // An untouched editor that adopted a newer draft meanwhile already
        // shows the change; holding it would stop its autosave.
        (localDraft.current || currentAction.current.row.revision <= edit.base)
      ) {
        const latest = currentAction.current.row.revision;
        staleHold.current = editTokens;
        // Only to the newest row seen now: a row that arrives later can't be
        // told from a draft saved after the refusal, so it never moves the
        // base, and a retry then is refused once more (CAN-8921).
        setEdit((current) =>
          latest > current.base ? { ...current, base: latest } : current,
        );
      }
      if (
        (action === 'save' || action === 'close-editor') &&
        failure instanceof InputDeliveryRefusal &&
        failure.reason === 'unconfirmed'
      )
        setAwaitingOutcome(row.revision);
      if (action === 'edit') {
        // A refused Edit opens nothing here, even a row already open. It
        // never focused the editor (only a confirmed Edit does), so focus
        // stays where the user or another accepted Edit put it (CAN-8845).
        editClaim.current = null;
        // Unconfirmed, that computer may hold it: the row decides, and focus
        // the user moved since stays theirs.
        if (
          !(
            editTokens &&
            failure instanceof InputDeliveryRefusal &&
            failure.reason === 'unconfirmed'
          )
        ) {
          editTokenSet.current = editTokenSet.current.filter(
            (token) => token !== minted,
          );
          // An earlier Edit that computer may still confirm keeps the guard,
          // so focus the user moved since stays theirs (CAN-8910).
          if (editTokenSet.current.length === 0) {
            editFocus.current?.dispose();
            editFocus.current = null;
          }
        }
      }
      const message =
        failure instanceof Error
          ? failure.message
          : 'The message action could not be completed.';
      if (!reportErrorInHost) setError(message);
      onActionSettled(row.id, message);
    } finally {
      pendingAction.current = false;
      setBusy(false);
      setClosing(false);
    }
  };
  useEffect(() => {
    if (
      row.state !== 'editing' ||
      busy ||
      draft === (row.draft ?? row.text) ||
      (actions !== undefined && !actions.has('save-draft')) ||
      (requireLocalEdit && !owns()) ||
      // A draft saved elsewhere moved the row: nothing typed here goes over
      // it (CAN-8815).
      (editTokens && (edit.base !== row.revision || staleHold.current))
    )
      return;
    if (
      saveRevision.current?.revision === row.revision &&
      saveRevision.current.draft === draft
    )
      return;
    const timer = setTimeout(() => {
      if (pendingAction.current) return;
      pendingAction.current = true;
      setBusy(true);
      saveRevision.current = { revision: row.revision, draft };
      const current = currentAction.current;
      void current
        .onAction(
          { ...current.row, editToken: editTokens ? session() : undefined },
          'save-draft',
          draft,
        )
        .then((): void => setDraftSave({ revision: current.row.revision }))
        .catch((failure: unknown) => {
          setError(
            failure instanceof Error
              ? failure.message
              : 'The draft could not be saved.',
          );
        })
        .finally((): void => {
          pendingAction.current = false;
          setBusy(false);
        });
    }, 250);
    return (): void => clearTimeout(timer);
  }, [
    row.state,
    row.revision,
    row.draft,
    row.text,
    draft,
    busy,
    actions,
    requireLocalEdit,
    row.editToken,
    edit.base,
    editTokens,
  ]);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (row.state !== 'editing' || (requireLocalEdit && !owns())) return;
    const attempt = editFocus.current;
    attempt?.dispose();
    editFocus.current = null;
    const input = editorRef.current;
    if (!input || attempt?.allowed === false) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, [row.state, requireLocalEdit, row.editToken]);
  useEffect(() => {
    if (row.state !== 'cancelled' || busy || !returnEditFocus.current) return;
    returnEditFocus.current = false;
    const element = rowRef.current;
    const active = element?.ownerDocument.activeElement;
    // Restore the editor's focus without taking it from a different control
    // the user selected while the canonical mutation was in flight.
    if (
      active === element?.ownerDocument.body ||
      element?.contains(active ?? null)
    ) {
      editButtonRef.current?.focus();
    }
  }, [row.state, busy]);
  const statusLabel =
    row.state === 'cancelled' && row.notDelivered
      ? 'Not delivered'
      : LABELS[row.state];
  const reason = chatInputReasonText(row.reason);
  const detail =
    error ||
    reason ||
    (row.state === 'uncertain'
      ? 'Delivery could not be confirmed. This message will not be resent automatically.'
      : row.state === 'cancelled' && row.notDelivered
        ? 'This message never reached the agent.'
        : '');
  const shownText =
    row.state === 'cancelled' ? (row.draft ?? row.text) : row.text;
  // A generated internal row can be cancelled or resent, never edited.
  const editable =
    ((row.state === 'pending' && row.canWithdraw) ||
      row.state === 'cancelled') &&
    !row.generated &&
    offers('edit');
  const steeringRequest = hostMessagePresentation(shownText);
  // A fired watcher's message reads as the wake row it becomes, not an info
  // bubble (chat-blocks.md, Watchers): its delivery state is the row's status,
  // Cancel or Dismiss take that place on hover, and Resend and Queue stay
  // below. A message with a sender keeps its bubble.
  const watcherWake =
    row.watcherFired !== undefined && !row.agentSent
      ? row.watcherFired
      : undefined;
  const deliveryActions = (
    <>
      {((row.state === 'pending' && row.canWithdraw) ||
        row.state === 'cancelled' ||
        row.state === 'uncertain') &&
        (offers('resend') || offers('queue')) && (
          // The resend warning only follows these actions (it needs the
          // uncertain state), so they share one group.
          <Stack gap="inline">
            <div className="flex flex-wrap justify-end gap-2">
              {(row.state === 'cancelled' || row.state === 'uncertain') &&
                offers('resend') && (
                  <Button
                    ref={
                      row.state === 'uncertain' ? resendButtonRef : undefined
                    }
                    variant="secondary"
                    size="compact"
                    data-testid="input-delivery-resend"
                    disabled={busy}
                    onClick={() => {
                      if (row.state === 'uncertain') {
                        setResendWarningOpen(true);
                      } else {
                        void act('resend');
                      }
                    }}
                  >
                    Resend
                  </Button>
                )}
              {row.state !== 'uncertain' && offers('queue') && (
                <Button
                  variant="secondary"
                  size="compact"
                  data-testid="input-delivery-queue"
                  disabled={busy}
                  onClick={() => void act('queue')}
                >
                  Queue
                </Button>
              )}
            </div>
            {row.state === 'uncertain' && resendWarningOpen && (
              <div
                data-testid="input-delivery-resend-warning"
                className="flex flex-wrap items-center justify-end gap-2 text-3xs fg-secondary"
                role="status"
                aria-live="polite"
              >
                <span>Send again? It may arrive twice.</span>
                <Button
                  variant="secondary"
                  size="compact"
                  data-testid="input-delivery-resend-confirm"
                  disabled={busy}
                  onClick={() => void act('resend')}
                >
                  Send again
                </Button>
                <Button
                  ref={resendKeepButtonRef}
                  variant="secondary"
                  size="compact"
                  data-testid="input-delivery-resend-keep"
                  disabled={busy}
                  onClick={() => {
                    setResendWarningOpen(false);
                    resendButtonRef.current?.focus();
                  }}
                >
                  Keep
                </Button>
              </div>
            )}
          </Stack>
        )}
    </>
  );
  return (
    <div
      ref={rowRef}
      data-testid="input-delivery-row"
      data-input-row-id={row.id}
      className="min-w-0 py-3"
    >
      {row.state === 'editing' ? (
        <Stack gap="item">
          {agentTitle}
          <div className="text-s fg-secondary" role="status" aria-live="polite">
            {LABELS[row.state]}
          </div>
          <MessageEditCard
            inputRef={editorRef}
            inputTestId="input-delivery-editor"
            ariaLabel="Edit pending message"
            value={draft}
            // Text this surface can't save or keep isn't typed into.
            readOnly={
              closing ||
              awaitingOutcome !== undefined ||
              (!offers('save') &&
                !offers('save-draft') &&
                !offers('close-editor'))
            }
            onChange={(text) => {
              localDraft.current = true;
              setEdit((current) => ({ ...current, text }));
            }}
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' &&
                !event.nativeEvent.isComposing &&
                offers('close-editor')
              ) {
                event.preventDefault();
                event.stopPropagation();
                void act('close-editor', draft);
              }
            }}
            actions={
              <>
                {row.editResubmits && offers('resend-original') && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void act('resend-original')}
                  >
                    Cancel edits and resend original
                  </Button>
                )}
                {offers('close-editor') && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void act('close-editor', draft)}
                  >
                    Close
                  </Button>
                )}
                {offers('save') && (
                  <Button
                    variant="primary"
                    disabled={busy || !draft.trim()}
                    onClick={() => void act('save', draft)}
                  >
                    {row.editResubmits ? 'Save and resend' : 'Save'}
                  </Button>
                )}
              </>
            }
            childrenGap="tight"
          >
            {row.attachmentCount > 0 && (
              <div className="text-xs fg-secondary">
                {row.attachmentCount} retained attachment
                {row.attachmentCount === 1 ? '' : 's'}
              </div>
            )}
            {(error || reason) && (
              <p
                className="text-s fg-secondary"
                role={error ? 'alert' : undefined}
              >
                {/* Either can name the other computer's files. */}
                <span className={REPLAY_BLOCK_CLASS}>{error || reason}</span>
              </p>
            )}
          </MessageEditCard>
        </Stack>
      ) : watcherWake ? (
        <QueuedWatcherRow
          dataTestId="input-delivery-bubble"
          watcherFired={watcherWake}
          text={shownText}
          status={
            <span role="status" aria-live="polite">
              {statusLabel}
            </span>
          }
          actions={
            row.state === 'pending' && row.canWithdraw && offers('cancel') ? (
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                data-testid="input-delivery-cancel"
                aria-label="Cancel pending message"
                disabled={busy}
                onClick={() => void act('cancel')}
              >
                <TrashIcon size="sm" aria-hidden="true" />
              </Button>
            ) : (row.state === 'cancelled' || row.state === 'uncertain') &&
              offers('dismiss') ? (
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                data-testid="input-delivery-dismiss"
                aria-label="Dismiss message"
                disabled={busy}
                onClick={() => void act('dismiss')}
              >
                <TrashIcon size="sm" aria-hidden="true" />
              </Button>
            ) : undefined
          }
          footer={
            <div className="flex min-w-0 flex-col gap-1">
              {detail && (
                <p
                  className="pl-9 text-3xs fg-secondary"
                  role={error ? 'alert' : undefined}
                >
                  {error ? (
                    <span className={REPLAY_BLOCK_CLASS}>{error}</span>
                  ) : (
                    detail
                  )}
                </p>
              )}
              {deliveryActions}
            </div>
          }
        />
      ) : (
        <div className="flex justify-end">
          <div className="group relative flex min-w-0 max-w-full flex-col gap-1">
            <MessageEditSurface
              onEdit={
                editable && !busy ? (): Promise<void> => act('edit') : undefined
              }
              data-testid="input-delivery-bubble"
              tone={
                row.watcherFired || steeringRequest?.variant === 'info'
                  ? 'info'
                  : botTint
                    ? 'bot'
                    : isSteerInFlight(row.state)
                      ? 'muted'
                      : 'default'
              }
              botColor={botTint}
            >
              {((row.state === 'pending' && row.canWithdraw) ||
                row.state === 'cancelled') && (
                // On touch each Button's hit area reaches 8px past its 28px
                // disc; `pointer-coarse:gap-4` lets the 44px targets meet
                // without overlapping.
                <div className="absolute -right-2 -top-2 z-10 flex gap-1 transition-colors pointer-coarse:gap-4">
                  {editable && (
                    <MessageEditBadge
                      buttonRef={
                        row.state === 'cancelled' ? editButtonRef : undefined
                      }
                      testId="input-delivery-edit"
                      label={`Edit ${row.state} message`}
                      disabled={busy}
                      onEdit={() => act('edit')}
                    />
                  )}
                  {row.state === 'pending' && offers('cancel') && (
                    <Button
                      variant="secondary"
                      size="compact"
                      iconOnly
                      data-testid="input-delivery-cancel"
                      aria-label="Cancel pending message"
                      disabled={busy}
                      onClick={() => void act('cancel')}
                    >
                      <TrashIcon size="sm" aria-hidden="true" />
                    </Button>
                  )}
                  {row.state === 'cancelled' && offers('dismiss') && (
                    <Tooltip label="Dismiss message">
                      <Button
                        variant="secondary"
                        size="compact"
                        iconOnly
                        data-testid="input-delivery-dismiss"
                        aria-label="Dismiss message"
                        disabled={busy}
                        onClick={() => void act('dismiss')}
                      >
                        <TrashIcon size="sm" aria-hidden="true" />
                      </Button>
                    </Tooltip>
                  )}
                </div>
              )}
              {row.state === 'uncertain' && offers('dismiss') && (
                <div className="absolute -right-2 -top-2 z-10 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:right-0 pointer-coarse:top-0 pointer-coarse:opacity-100">
                  <Tooltip label="Dismiss message">
                    <Button
                      variant="secondary"
                      size="compact"
                      iconOnly
                      data-testid="input-delivery-dismiss"
                      aria-label="Dismiss message"
                      disabled={busy}
                      onClick={() => void act('dismiss')}
                    >
                      <TrashIcon size="sm" aria-hidden="true" />
                    </Button>
                  </Tooltip>
                </div>
              )}
              <Stack gap="tight">
                {SteeringStatus !== undefined &&
                (row.state === 'sending' || row.state === 'pending') ? (
                  <div className="text-3xs fg-secondary">
                    <SteeringStatus rowId={row.id} label={statusLabel} />
                  </div>
                ) : (
                  <div
                    className="text-3xs fg-secondary"
                    role="status"
                    aria-live="polite"
                  >
                    {statusLabel}
                  </div>
                )}
                {/* The title controls keep their own spacing above the text. */}
                <div>
                  {agentTitle}
                  {row.watcherFired ? (
                    <WatcherFiredTitle watcherFired={row.watcherFired} />
                  ) : (
                    steeringRequest?.title
                  )}
                  <div
                    className={`whitespace-pre-wrap break-words ${REPLAY_BLOCK_CLASS}`}
                  >
                    {steeringRequest?.text ?? shownText}
                  </div>
                </div>
                {row.attachmentCount > 0 && (
                  <div className="text-3xs fg-secondary">
                    {row.attachmentCount} retained attachment
                    {row.attachmentCount === 1 ? '' : 's'}
                  </div>
                )}
                {detail && (
                  <p
                    // A refusal can name the other computer's files.
                    className={`text-3xs fg-secondary ${REPLAY_BLOCK_CLASS}`}
                    role={error ? 'alert' : undefined}
                  >
                    {detail}
                  </p>
                )}
              </Stack>
            </MessageEditSurface>
            {deliveryActions}
          </div>
        </div>
      )}
    </div>
  );
});

export const InputDeliveryList = memo(function InputDeliveryList({
  rows,
  receivingContext,
  onAction,
  onFocusedRowRemoved,
  onError,
  actions,
  requireLocalEdit = false,
  editTokens = false,
  steeringStatus,
}: InputDeliveryListProps): JSX.Element {
  const focusedRow = useRef<{ id: string; document: Document } | null>(null);
  const [failure, setFailure] = useState<{
    rowId: string;
    message: string;
  } | null>(null);
  const onActionSettled = useCallback(
    (rowId: string, error: string): void => {
      setFailure(error && !onError ? { rowId, message: error } : null);
      onError?.(error);
    },
    [onError],
  );
  const visible = rows.filter(
    (row) => row.state !== 'picked-up' && row.state !== 'queued',
  );
  // A row shows its own error; once the row is gone, the list keeps the
  // explanation so a rejected action never disappears silently.
  const orphanedFailure =
    failure && !visible.some((row) => row.id === failure.rowId)
      ? failure
      : null;
  useLayoutEffect(() => {
    const focused = focusedRow.current;
    if (!focused || visible.some((row) => row.id === focused.id)) return;
    focusedRow.current = null;
    if (focused.document.activeElement === focused.document.body) {
      onFocusedRowRemoved?.();
    }
  }, [visible, onFocusedRowRemoved]);
  const notice = orphanedFailure ? (
    <MessageEditNotice
      message={orphanedFailure.message}
      onDismiss={() => setFailure(null)}
    />
  ) : null;
  if (visible.length === 0) return <>{notice}</>;
  return (
    <Stack
      aria-label="Pending and cancelled messages"
      as="section"
      gap="item"
      onFocusCapture={(event) => {
        const row = event.target.closest<HTMLElement>('[data-input-row-id]');
        if (row?.dataset.inputRowId) {
          focusedRow.current = {
            id: row.dataset.inputRowId,
            document: row.ownerDocument,
          };
        }
      }}
      onBlurCapture={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          focusedRow.current = null;
        }
      }}
    >
      {notice}
      {visible.map((row) => (
        <InputDeliveryRow
          key={row.id}
          row={row}
          onAction={onAction}
          onActionSettled={onActionSettled}
          reportErrorInHost={onError !== undefined}
          receivingContext={receivingContext}
          actions={typeof actions === 'function' ? actions(row) : actions}
          requireLocalEdit={requireLocalEdit}
          editTokens={editTokens}
          steeringStatus={steeringStatus}
        />
      ))}
    </Stack>
  );
});
