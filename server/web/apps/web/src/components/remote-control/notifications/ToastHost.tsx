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

export interface PinnedToast {
  readonly id: string;
  readonly type: Extract<ToastType, 'error' | 'warning'>;
  readonly title?: string;
  readonly message: string;
  readonly testId?: string;
  readonly onDismiss?: () => void;
  readonly action?: Toast['action'];
}

export interface ToastHostProps {
  readonly store: ToastStore;
  readonly pinned?: readonly PinnedToast[];
  readonly recovery?: W5RecoveryStatus;
  readonly recoveryScopeKey?: string | null;
  readonly backgroundService?: BackgroundServiceStatus;
  readonly recoveryCapability?: boolean;
  readonly recoveryClient?: CanopyClient;
  readonly recoverySnapshot?: WorktreeRecoverySnapshot | null;
  readonly appLevel?: boolean;
}

const DISMISS_LABEL = 'Dismiss notification';
const PLACEMENT = DEFAULT_IN_APP_NOTIFICATION_PLACEMENT;

interface StackedToast extends ToastStackItem {
  readonly toast: Toast;
  readonly testId?: string;
  readonly dismiss?: () => void;
}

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
  const { id, link, openTarget, failure, action: ownAction } = toast;
  let opened = true;
  const action =
    failure !== undefined
      ? {
          label: failure.origin.label,
          run: (): void => {
            opened = failure.origin.open() !== false;
          },
        }
      : ownAction === undefined
        ? undefined
        : {
            ...ownAction,
            run: (): unknown => {
              const result = ownAction.run();
              opened = result !== false;
              return result;
            },
          };
  const preview = previewToastMessage(toast.message);
  const [clampOverflow, setClampOverflow] = useState(false);
  return (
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
                    if (opened) onDismiss();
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

const NO_PINNED: readonly PinnedToast[] = [];

const stackedPinned = new WeakMap<PinnedToast, StackedToast>();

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
  const [expanded, setExpanded] = useState<ExpandedToast | null>(null);
  const [report, setReport] = useState<ToastFailureReport | null>(null);
  return (
    <div
      className={getInAppNotificationContainerClasses(PLACEMENT, {
        clearHeader: true,
      })}
    >
      <ToastStack
        data-testid="toast-live-region"
        placement={PLACEMENT}
        toasts={items}
        notices={
          recoveryClient ? (
            <WorktreeRecoveryPanel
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
          ) : null
        }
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
