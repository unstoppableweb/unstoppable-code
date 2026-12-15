'use client';

import { backgroundServiceRepairCommand } from '@canopy/ui-shared/lib';
import {
  BACKGROUND_SERVICE_SECURITY_POLICY_HELP_PATH,
  type BackgroundServiceStatus,
  type W5RecoveryStatus,
} from '@canopy/protocol/remote-control/shell';
import type { CanopyClient } from '@canopy/app-core';
import {
  WorktreeRecoveryPanel,
  WorkspaceRecoveryNotice,
  getWorkspaceRecoveryDismissalStore,
  type WorktreeRecoverySnapshot,
} from '@canopy/ui-app/worktree-discard';

import { useMemo, useState, useSyncExternalStore, type JSX } from 'react';
import {
  CopyLinkButton,
  DEFAULT_IN_APP_NOTIFICATION_PLACEMENT,
  NotificationDetailsDialog,
  ToastActionButton,
  ToastNotice,
  ToastStack,
  ToastStackActivatableCard,
  getInAppNotificationContainerClasses,
  previewToastMessage,
  type ToastStackItem,
} from '@canopy/ui-shared';
import {
  TOAST_INTENT,
  toastLifetimeMs,
  type Toast,
  type ToastStore,
  type ToastType,
} from './toast-store';
import {
  ReportActionBoundary,
  ReportThisDialog,
  ToastFailureReference,
  ToastFailureReportButton,
  type ToastFailureReport,
} from '@canopy/ui-app/feedback';
import { useBrand, useBrandOptional } from '@/components/brand-provider';
import {
  usePageToastHost,
  useStandingConditionPins,
} from '@/components/standing-conditions/standing-condition-pins';

/**
 * A condition shown as a card in the same stack until it clears or is closed,
 * such as cloud projects failing to load. Its producer owns it: it is never
 * queued, timed or evicted.
 */
export interface PinnedToast {
  /**
   * The condition's identity. A closed card stays closed while a pinned
   * entry keeps this id; once the condition clears (no entry has the id), it
   * shows again the next time it is pinned.
   */
  readonly id: string;
  readonly type: Extract<ToastType, 'error' | 'warning'>;
  readonly title?: string;
  readonly message: string;
  /** The card's `data-testid`. */
  readonly testId?: string;
  /**
   * Runs when the person closes the card, instead of the host remembering it
   * as closed: the producer clears the condition itself (a send error).
   */
  readonly onDismiss?: () => void;
  /** The card's one action, such as opening the settings that fix it. */
  readonly action?: Toast['action'];
}

export interface ToastHostProps {
  readonly store: ToastStore;
  /** Conditions shown in front of nothing: the queue's toasts land on top. */
  readonly pinned?: readonly PinnedToast[];
  readonly recovery?: W5RecoveryStatus;
  /** Account/auth generation plus Direct Remote Control authority. */
  readonly recoveryScopeKey?: string | null;
  /**
   * The paired computer's background service failure (CAN-7061). Shown with
   * Copy diagnostics and where to act; Try again runs only on that computer.
   */
  readonly backgroundService?: BackgroundServiceStatus;
  readonly recoveryCapability?: boolean;
  readonly recoveryClient?: CanopyClient;
  readonly recoverySnapshot?: WorktreeRecoverySnapshot | null;
  /**
   * The app shell's own stack, shown only while no page stack is mounted.
   * Every other host is a page stack; the first one mounted (the page's own,
   * not a dialog's nested stack) carries the app's standing-condition card
   * (CAN-6361), so it shows exactly once and stays above page toasts.
   */
  readonly appLevel?: boolean;
}

const DISMISS_LABEL = 'Dismiss notification';
const PLACEMENT = DEFAULT_IN_APP_NOTIFICATION_PLACEMENT;

interface StackedToast extends ToastStackItem {
  readonly toast: Toast;
  readonly testId?: string;
  /** Closes the card; a queued toast is dismissed from the store. */
  readonly dismiss?: () => void;
}

// One stack item per store toast, so an unchanged toast keeps its identity
// across store updates and the stack leaves it alone.
const stackedToasts = new WeakMap<Toast, StackedToast>();

function stacked(toast: Toast): StackedToast {
  const cached = stackedToasts.get(toast);
  if (cached !== undefined) return cached;
  const item: StackedToast = {
    id: toast.id,
    intent: TOAST_INTENT[toast.type],
    timeoutMs: toastLifetimeMs(toast),
    toast,
  };
  stackedToasts.set(toast, item);
  return item;
}

/** A toast opened in full: its own copy, so it outlives the toast. */
interface ExpandedToast {
  readonly id: string;
  readonly message: string;
  readonly type: ToastType;
  readonly blockMessageFromReplay?: boolean;
}

function ToastCard({
  toast,
  onDismiss,
  onExpand,
  onReport,
}: {
  readonly toast: Toast;
  readonly onDismiss: () => void;
  readonly onExpand: (toast: ExpandedToast) => void;
  readonly onReport: (report: ToastFailureReport) => void;
}): JSX.Element {
  const { id, link, openTarget, failure } = toast;
  // A failure's button goes to where it happened, as an action would, but the
  // toast stays up when its destination can't open.
  let originOpened = true;
  const action =
    failure === undefined
      ? toast.action
      : {
          label: failure.origin.label,
          run: (): void => {
            originOpened = failure.origin.open() !== false;
          },
        };
  const preview = previewToastMessage(toast.message);
  // The text preview can keep a message that still wraps past the three-line
  // clamp; the clamp reports that, and the card then opens the full message.
  const [clampOverflow, setClampOverflow] = useState(false);
  return (
    // A toast about something opens it; otherwise a message cut short opens
    // in full when the card is clicked.
    <ToastStackActivatableCard
      onActivate={
        openTarget !== undefined
          ? (): void => {
              openTarget();
              onDismiss();
            }
          : preview.truncated || clampOverflow
            ? (): void =>
                onExpand({
                  id,
                  message: toast.message,
                  type: toast.type,
                  blockMessageFromReplay: toast.blockMessageFromReplay,
                })
            : undefined
      }
      activateLabel={
        openTarget !== undefined
          ? 'Open notification'
          : 'Read full notification'
      }
      blurFocusBeforeActivate={openTarget === undefined}
      toastType={toast.type}
    >
      <ToastNotice
        intent={TOAST_INTENT[toast.type]}
        {...(toast.title === undefined ? {} : { title: toast.title })}
        text={preview.text}
        blockTextFromReplay={toast.blockMessageFromReplay === true}
        onOverflowChange={setClampOverflow}
        onDismiss={onDismiss}
        dismissLabel={DISMISS_LABEL}
        footer={
          failure === undefined ? undefined : (
            <ToastFailureReference error={failure.error} />
          )
        }
        actions={
          action === undefined && link === undefined ? undefined : (
            <>
              {/* Copying keeps the toast up so its Copied state shows; the
                  link is only ever copied by this click. */}
              {link === undefined ? null : (
                <CopyLinkButton
                  url={link}
                  variant="notice"
                  dataTestId="toast-copy-link"
                />
              )}
              {failure === undefined ? null : (
                <ToastFailureReportButton
                  error={failure.error}
                  {...(failure.telemetry
                    ? { telemetry: failure.telemetry }
                    : {})}
                  onReport={onReport}
                />
              )}
              {action === undefined ? null : (
                <ToastActionButton
                  data-testid="toast-action"
                  label={action.label}
                  busyLabel={action.busyLabel}
                  actionKey={id}
                  run={action.run}
                  onDone={(): void => {
                    if (originOpened) onDismiss();
                  }}
                />
              )}
            </>
          )
        }
      />
    </ToastStackActivatableCard>
  );
}

function ToastFailureReportDialog({
  report,
  onClose,
}: {
  readonly report: ToastFailureReport;
  readonly onClose: () => void;
}): JSX.Element {
  const brand = useBrand();
  return (
    <ReportThisDialog
      error={report.error}
      appName={brand.displayName}
      {...(report.telemetry ? { telemetry: report.telemetry } : {})}
      onClose={onClose}
    />
  );
}

/**
 * The web portal's notification stack: the shared `ToastStack` in the shared
 * default corner (bottom-right), with the shared `Notice` drawing each toast.
 */
const NO_PINNED: readonly PinnedToast[] = [];

/** A pinned card as a stack item; cached so an unchanged one keeps its identity. */
const stackedPinned = new WeakMap<PinnedToast, StackedToast>();

// Identified computers outlive page toast stores, but never a browser reload.
// SSR must not retain every account/device in the server process's registry.
const recoveryDismissalSession = typeof window === 'undefined' ? null : {};

export function ToastHost({
  store,
  pinned: pagePinned = NO_PINNED,
  recovery,
  recoveryScopeKey = null,
  backgroundService,
  recoveryCapability = false,
  recoveryClient,
  recoverySnapshot,
  appLevel = false,
}: ToastHostProps): JSX.Element {
  const cliName = useBrandOptional()?.cliName;
  const [anonymousRecoveryScope] = useState(() => ({}));
  const dismissalStore = useMemo(
    () =>
      getWorkspaceRecoveryDismissalStore(
        // Unidentified hosts and SSR never share the browser session registry.
        recoveryScopeKey === null || recoveryDismissalSession === null
          ? anonymousRecoveryScope
          : recoveryDismissalSession,
        recoveryScopeKey,
      ),
    [recoveryScopeKey, anonymousRecoveryScope],
  );
  const service = useMemo(
    () =>
      backgroundService
        ? {
            status: backgroundService,
            ...(cliName && {
              repairCommand: backgroundServiceRepairCommand(cliName),
            }),
            // The support silo is served from this origin too.
            helpUrl: BACKGROUND_SERVICE_SECURITY_POLICY_HELP_PATH,
          }
        : undefined,
    [backgroundService, cliName],
  );
  const carriesStanding = usePageToastHost(!appLevel) || appLevel;
  const allStandingPins = useStandingConditionPins();
  const standingPins = carriesStanding ? allStandingPins : NO_PINNED;
  const pinned = useMemo(
    (): readonly PinnedToast[] =>
      standingPins.length === 0
        ? pagePinned
        : pagePinned.length === 0
          ? standingPins
          : [...standingPins, ...pagePinned],
    [standingPins, pagePinned],
  );
  const toasts = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  // Closed conditions, by id, while they are still pinned. A condition that
  // clears leaves this set, so the next time it happens it shows again.
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const live = Array.from(closed).filter((id) =>
    pinned.some((entry) => entry.id === id),
  );
  if (live.length !== closed.size) setClosed(new Set(live));
  const items = useMemo((): readonly StackedToast[] => {
    const conditions = pinned
      .filter((entry) => !closed.has(entry.id))
      .map((entry): StackedToast => {
        const cached = stackedPinned.get(entry);
        if (cached !== undefined) return cached;
        const { onDismiss } = entry;
        const item: StackedToast = {
          id: entry.id,
          intent: TOAST_INTENT[entry.type],
          timeoutMs: 0,
          toast: {
            id: entry.id,
            type: entry.type,
            message: entry.message,
            ...(entry.title === undefined ? {} : { title: entry.title }),
            ...(entry.action === undefined ? {} : { action: entry.action }),
          },
          ...(entry.testId === undefined ? {} : { testId: entry.testId }),
          // A producer that clears its condition on close (`onDismiss`)
          // decides itself when it shows again; any other card stays closed
          // until its condition clears.
          dismiss:
            onDismiss === undefined
              ? (): void => {
                  setClosed((current) => new Set(current).add(entry.id));
                }
              : onDismiss,
        };
        stackedPinned.set(entry, item);
        return item;
      });
    return [...conditions, ...toasts.map(stacked)];
  }, [pinned, closed, toasts]);
  const close = (item: StackedToast): void => {
    if (item.dismiss === undefined) store.dismiss(item.id);
    else item.dismiss();
  };
  // The dialog holds its own copy, so a toast that expires or is dismissed
  // while it is open leaves it readable; only Close or Escape ends it.
  const [expanded, setExpanded] = useState<ExpandedToast | null>(null);
  // Here, not on the card: the form outlives a toast that is evicted, cleared
  // or dismissed while it is open.
  const [report, setReport] = useState<ToastFailureReport | null>(null);
  return (
    <div
      className={getInAppNotificationContainerClasses(PLACEMENT, {
        clearHeader: true,
      })}
    >
      {recoveryClient ? (
        <WorktreeRecoveryPanel
          // One panel per attached computer (CAN-7439): the composite client
          // outlives a switch, so its records and read gap must not carry over.
          key={recoveryScopeKey ?? undefined}
          computerScopeKey={recoveryScopeKey}
          client={recoveryClient}
          dismissalStore={dismissalStore}
          snapshot={recoverySnapshot}
          status={recovery}
          canRecover={recoveryCapability}
          service={service}
        />
      ) : recovery || service ? (
        <WorkspaceRecoveryNotice
          dismissalStore={dismissalStore}
          status={recovery}
          canRecover={recoveryCapability}
          service={service}
        />
      ) : null}
      <ToastStack
        data-testid="toast-live-region"
        placement={PLACEMENT}
        toasts={items}
        onClose={(id): void => {
          const item = items.find((entry) => entry.id === id);
          if (item === undefined) store.dismiss(id);
          else close(item);
        }}
        renderToast={(item): JSX.Element => (
          <div data-testid={item.testId}>
            <ToastCard
              toast={item.toast}
              onDismiss={(): void => close(item)}
              onExpand={setExpanded}
              onReport={setReport}
            />
          </div>
        )}
      />
      {expanded !== null && (
        <NotificationDetailsDialog
          key={expanded.id}
          title="Notification"
          titleId="toast-details-dialog-title"
          message={expanded.message}
          onClose={(): void => setExpanded(null)}
          blockFromReplay={
            expanded.type === 'error' ||
            expanded.blockMessageFromReplay === true
          }
          dataTestId="toast-details-dialog"
          trapFocus
        />
      )}
      {report !== null && (
        <ReportActionBoundary
          key={report.error.referenceId}
          referenceId={report.error.referenceId}
        >
          <ToastFailureReportDialog
            report={report}
            onClose={(): void => setReport(null)}
          />
        </ReportActionBoundary>
      )}
    </div>
  );
}
