import { copyTextToClipboard } from '@/lib/clipboard';
import { openAuthenticatedCloudUrl } from '@/lib/openAuthenticatedCloudPage';
import { toastCategoryLabel } from '@/lib/osNotifications';
import { toastMessageReplayClass } from '@/lib/replayPrivacy';
import { openInWorkspaceContext } from '@/lib/contextScope';
import { brandText } from '@/lib/brand';
import {
  canNavigateToToastWorktree,
  navigateToToastWorktree,
} from '@/lib/toastWorktreeNavigation';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import { useWorktreeNameForId } from '@/lib/worktreeNameForId';
import type {
  PinnedToast,
  Toast,
  ToastLink,
  ToastMeta,
} from '@/stores/toastStore';
import {
  subscribeToastRevocations,
  toastLifetimeMs,
  toastStack,
  useToastStore,
} from '@/stores/toastStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  ReportActionBoundary,
  ReportThisDialog,
  ToastFailureReference,
  ToastFailureReportButton,
  type ToastFailureReport,
} from '@canopy/ui-app/feedback';
import {
  DEFAULT_IN_APP_NOTIFICATION_PLACEMENT,
  NoticeButton,
  NotificationDetailsDialog,
  previewToastMessage,
  ToastActionButton,
  ToastNotice,
  ToastStack,
  ToastStackActivatableCard,
  type InAppNotificationPlacement,
  type ToastStackItem,
} from '@canopy/ui-shared';
import {
  Button,
  CopyDetailsButton,
  CopyLinkButton,
} from '@canopy/ui-shared/components';
import { ExternalIcon } from '@canopy/ui-shared/icons/AppIcons';
import { TOAST_INTENT } from '@canopy/ui-shared/lib';
import type { AppError } from '@canopy/protocol/app-errors';
import type { JSX, MouseEvent, ReactNode } from 'react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { DesktopReportEligibility } from './DesktopReportThisAction';
import { ProjectIcon } from './ProjectIcon';
import { toastTrackpadSwipe } from './toastTrackpadSwipe';
import { useCoworkEntryLabel } from './useCoworkEntryLabel';

const OPEN_LABEL = 'Open';

function noop(): void {}

function ToastLinkActions({ link }: { link: ToastLink }): JSX.Element {
  const handleOpen = (e: MouseEvent<HTMLButtonElement>): void => {
    e.stopPropagation();
    const openLink = (): void => {
      void window.api.browser.openLink({ url: link.url });
    };
    if (link.signedIn === true) openAuthenticatedCloudUrl(link.url, openLink);
    else openLink();
  };

  return (
    <div className="flex items-center gap-2">
      <CopyLinkButton
        url={link.url}
        variant="notice"
        dataTestId="toast-copy-link"
        write={copyTextToClipboard}
      />
      <Button
        size="sm"
        leadingIcon
        onClick={handleOpen}
        data-testid="toast-open-link"
      >
        <ExternalIcon size="sm" aria-hidden="true" />
        {OPEN_LABEL}
      </Button>
    </div>
  );
}

function modalTitleColor(type: Toast['type']): string {
  switch (type) {
    case 'error':
      return 'text-red-600 dark:text-red-400';
    case 'success':
      return 'text-emerald-600 dark:text-emerald-400';
    case 'warning':
      return 'text-amber-600 dark:text-amber-400';
    default:
      return 'text-blue-600 dark:text-blue-400';
  }
}

function modalTitle(type: Toast['type']): string {
  switch (type) {
    case 'error':
      return 'Error';
    case 'success':
      return 'Success';
    case 'warning':
      return 'Warning';
    default:
      return 'Info';
  }
}

function openToastFailureOrigin(toast: Toast, onOpened: () => void): void {
  const origin = toast.failure?.origin;
  if (origin === undefined) return;
  const projectId = toast.meta?.projectId;
  const worktreeId = toast.meta?.worktreeId;
  if (projectId === undefined || worktreeId === undefined) {
    origin.open();
    onOpened();
    return;
  }
  if (!canNavigateToToastWorktree(projectId, worktreeId)) return;
  openInWorkspaceContext(projectId, (): void => {
    origin.open();
    onOpened();
  });
}

function reportedError(toast: PinnedToast): AppError | undefined {
  return toast.failure?.error ?? toast.reference;
}

function WithToastReportEligibility({
  toast,
  children,
}: {
  toast: PinnedToast;
  children: (eligible: boolean) => ReactNode;
}): ReactNode {
  return reportedError(toast)?.kind === 'defect' ? (
    <DesktopReportEligibility>{children}</DesktopReportEligibility>
  ) : (
    children(false)
  );
}

function ModalMetaDetails({
  meta,
  onNavigate,
  worktreeName,
}: {
  meta: ToastMeta;
  onNavigate?: () => void;
  worktreeName?: string;
}): JSX.Element | null {
  const hasContent =
    meta.title || meta.category || meta.workspaceName || meta.worktreeId;
  if (!hasContent) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs fg-secondary">
      {meta.title && (
        <span>
          <span className="fg-secondary/60">Title</span>{' '}
          <span
            className={`font-medium fg-primary/80 ${POSTHOG_REPLAY_MASK_CLASS}`}
            data-testid="toast-detail-title"
          >
            {meta.title}
          </span>
        </span>
      )}
      {meta.category && (
        <span>
          <span className="fg-secondary/60">Category</span>{' '}
          <span
            className="font-medium fg-primary/80"
            data-testid="toast-detail-category"
          >
            {toastCategoryLabel(meta.category)}
          </span>
        </span>
      )}
      {meta.workspaceName && (
        <span>
          <span className="fg-secondary/60">Project</span>{' '}
          <span className={`${POSTHOG_REPLAY_MASK_CLASS} fg-primary/80`}>
            {meta.workspaceName}
          </span>
        </span>
      )}
      {meta.worktreeId && (
        <span>
          <span className="fg-secondary/60">Worktree</span>{' '}
          {onNavigate ? (
            <Button variant="link" onClick={onNavigate}>
              <span className={POSTHOG_REPLAY_MASK_CLASS}>{worktreeName}</span>
            </Button>
          ) : (
            <span className={`${POSTHOG_REPLAY_MASK_CLASS} fg-primary/80`}>
              {worktreeName}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

function ToastDetailModal({
  toast,
  onClose,
  onActionDone,
  onReport,
}: {
  toast: Toast;
  onClose: () => void;
  onActionDone: () => void;
  onReport: (report: ToastFailureReport) => void;
}): JSX.Element {
  const projects = useProjectsStore((state) => state.projects);
  const hasHydratedProjects = useProjectsStore(
    (state) => state.hasHydratedProjects,
  );
  const projectId = toast.meta?.projectId;
  const worktreeId = toast.meta?.worktreeId;
  const project = projects.find((entry) => entry.id === projectId);
  const resolvedWorktreeName = useWorktreeNameForId({
    projects,
    projectId,
    worktreeId: worktreeId ?? '',
  });
  const worktreeName =
    project?.type === 'cowork'
      ? worktreeId
      : worktreeId === undefined
        ? undefined
        : resolvedWorktreeName;
  const canNavigateToWorktree =
    projectId !== undefined &&
    worktreeId !== undefined &&
    canNavigateToWorktreeFromSidebarItems(
      projects,
      projectId,
      worktreeId,
      hasHydratedProjects,
    );
  const handleNavigate =
    projectId !== undefined && worktreeId !== undefined && canNavigateToWorktree
      ? (): void => {
          openInWorkspaceContext(projectId, (): void => {
            if (
              navigateToToastWorktree(
                projectId,
                worktreeId,
                toast.meta?.chatId ? toast.onClick : undefined,
              )
            ) {
              onClose();
            }
          });
        }
      : undefined;

  return (
    <NotificationDetailsDialog
      onClose={onClose}
      title={
        <span className={modalTitleColor(toast.type)}>
          {modalTitle(toast.type)}
        </span>
      }
      titleId="toast-detail-modal-title"
      slotGap="item"
      blockFromReplay={
        toastMessageReplayClass(
          toast.type,
          toast.meta?.category,
          toast.meta?.blockMessageFromReplay,
        ) !== ''
      }
      tone={toast.type}
      message={toast.message}
      leading={
        toast.meta && (
          <ModalMetaDetails
            meta={toast.meta}
            onNavigate={handleNavigate}
            worktreeName={worktreeName}
          />
        )
      }
      trailing={
        <>
          {toast.meta?.link && (
            <div className="flex flex-col gap-2">
              <span className="break-all text-xs fg-secondary">
                {toast.meta.link.url}
              </span>
              <ToastLinkActions link={toast.meta.link} />
            </div>
          )}
          {toast.meta?.action && (
            <div className="flex justify-end gap-2">
              {toast.meta.secondaryAction !== undefined && (
                <ToastActionButton
                  data-testid={
                    toast.meta.secondaryAction.testId ??
                    'toast-secondary-action'
                  }
                  label={toast.meta.secondaryAction.label}
                  run={toast.meta.secondaryAction.onClick}
                  onDone={onActionDone}
                />
              )}
              <ToastActionButton
                data-testid="toast-action"
                label={toast.meta.action.label}
                busyLabel={toast.meta.action.busyLabel}
                busy={toast.meta.action.busy === true}
                actionKey={toast.id}
                run={toast.meta.action.onClick}
                onDone={onActionDone}
              />
            </div>
          )}
          {toast.failure && (
            <div className="flex flex-col gap-3">
              <ToastFailureReference error={toast.failure.error} />
              <div className="flex flex-wrap justify-end gap-2">
                <WithToastReportEligibility toast={toast}>
                  {(eligible): ReactNode =>
                    eligible && toast.failure ? (
                      <ToastFailureReportButton
                        error={toast.failure.error}
                        {...(toast.failure.telemetry
                          ? { telemetry: toast.failure.telemetry }
                          : {})}
                        onReport={onReport}
                      />
                    ) : null
                  }
                </WithToastReportEligibility>
                {(projectId === undefined ||
                  worktreeId === undefined ||
                  canNavigateToWorktree) && (
                  <NoticeButton
                    data-testid="toast-failure-origin"
                    onClick={(): void =>
                      openToastFailureOrigin(toast, onActionDone)
                    }
                  >
                    {toast.failure.origin.label}
                  </NoticeButton>
                )}
              </div>
            </div>
          )}
        </>
      }
    />
  );
}

interface StackedToast extends ToastStackItem {
  readonly toast: PinnedToast;
}

const stackedToasts = new WeakMap<PinnedToast, StackedToast>();

function stacked(toast: PinnedToast): StackedToast {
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

function StackToastCard(props: {
  toast: PinnedToast;
  onExpand: () => void;
  onDismiss: () => void;
  onReport: (report: ToastFailureReport) => void;
}): ReactNode {
  return (
    <WithToastReportEligibility toast={props.toast}>
      {(eligible): ReactNode => (
        <StackToastCardBody {...props} canReport={eligible} />
      )}
    </WithToastReportEligibility>
  );
}

function StackToastCardBody({
  toast,
  onExpand,
  onDismiss,
  onReport,
  canReport,
}: {
  toast: PinnedToast;
  onExpand: () => void;
  onDismiss: () => void;
  onReport: (report: ToastFailureReport) => void;
  canReport: boolean;
}): JSX.Element {
  const projects = useProjectsStore((state) => state.projects);
  const hasHydratedProjects = useProjectsStore(
    (state) => state.hasHydratedProjects,
  );
  const meta = toast.meta;
  const projectId = meta?.projectId;
  const worktreeId = meta?.worktreeId;
  const chatId = meta?.chatId;
  const hasWorktreeTarget = projectId !== undefined && worktreeId !== undefined;
  const coworkEntryLabel = useCoworkEntryLabel(projectId, worktreeId, chatId);
  const canNavigateToWorktree =
    hasWorktreeTarget &&
    canNavigateToWorktreeFromSidebarItems(
      projects,
      projectId,
      worktreeId,
      hasHydratedProjects,
    );
  const hasDestination = hasWorktreeTarget
    ? canNavigateToWorktree
    : !!toast.onClick;
  const openDestination = (): void => {
    if (
      projectId !== undefined &&
      worktreeId !== undefined &&
      !canNavigateToWorktreeFromSidebarItems(
        useProjectsStore.getState().projects,
        projectId,
        worktreeId,
        useProjectsStore.getState().hasHydratedProjects,
      )
    ) {
      return;
    }
    if (toast.failure) {
      openToastFailureOrigin(toast, onDismiss);
      return;
    }
    if (toast.onClick) {
      toast.onClick();
      onDismiss();
      return;
    }
    if (projectId === undefined || worktreeId === undefined) return;
    openInWorkspaceContext(projectId, (): void => {
      if (navigateToToastWorktree(projectId, worktreeId) && !toast.pinned)
        onDismiss();
    });
  };
  const knownProject =
    projectId === undefined
      ? undefined
      : projects.find((entry) => entry.id === projectId);
  const project = toast.type === 'info' ? knownProject : undefined;
  const worktree =
    knownProject && knownProject.type !== 'cowork'
      ? knownProject.worktrees.find((entry) => entry.uuid === worktreeId)
      : undefined;
  const worktreeName =
    knownProject === undefined
      ? undefined
      : knownProject.type === 'cowork'
        ? coworkEntryLabel
        : worktree
          ? worktreeNameOf(worktree)
          : undefined;
  const projectName = knownProject?.name || meta?.workspaceName || undefined;
  const contextName =
    projectName !== undefined && worktreeName !== undefined
      ? `${projectName} · ${worktreeName}`
      : (projectName ?? worktreeName);
  const headline =
    contextName ??
    meta?.title ??
    (meta?.category === undefined
      ? undefined
      : toastCategoryLabel(meta.category));
  const message =
    meta?.title && headline !== meta.title
      ? `${meta.title}${/[.:!?…]$/.test(meta.title) ? '' : '.'} ${toast.message}`
      : toast.message;
  const messageContext = meta?.messageContext;
  const preview = previewToastMessage(
    messageContext !== undefined && message.endsWith(messageContext)
      ? message.slice(0, message.length - messageContext.length).trimEnd()
      : message,
  );
  const [clampOverflow, setClampOverflow] = useState(false);
  const truncated =
    preview.truncated || clampOverflow || preview.text !== message;
  const activate =
    hasDestination &&
    (toast.failure === undefined
      ? toast.onClick !== undefined || !truncated
      : !truncated)
      ? openDestination
      : truncated
        ? onExpand
        : undefined;
  const opensDestination = activate === openDestination;
  const link = meta?.link;
  const action = meta?.action;
  const secondaryAction = meta?.secondaryAction;
  const copyDetails = meta?.copyDetails;
  const failure = toast.failure;
  const reported = reportedError(toast);
  const reportedTelemetry = failure?.telemetry ?? toast.referenceTelemetry;
  const actions =
    link === undefined &&
    action === undefined &&
    copyDetails === undefined &&
    !canReport ? undefined : (
      <>
        {link !== undefined && <ToastLinkActions link={link} />}
        {copyDetails !== undefined && (
          <CopyDetailsButton
            details={copyDetails}
            size="sm"
            write={copyTextToClipboard}
            data-testid="toast-copy-details"
          />
        )}
        {canReport && reported !== undefined && (
          <ToastFailureReportButton
            error={reported}
            {...(reportedTelemetry === undefined
              ? {}
              : { telemetry: reportedTelemetry })}
            onReport={onReport}
          />
        )}
        {secondaryAction !== undefined && (
          <ToastActionButton
            data-testid={secondaryAction.testId ?? 'toast-secondary-action'}
            label={secondaryAction.label}
            run={secondaryAction.onClick}
            onDone={secondaryAction.keepOpen === true ? noop : onDismiss}
          />
        )}
        {action !== undefined && (
          <ToastActionButton
            data-testid={action.testId ?? 'toast-action'}
            label={action.label}
            busyLabel={action.busyLabel}
            busy={action.busy === true}
            actionKey={toast.id}
            run={action.onClick}
            onDone={action.keepOpen === true ? noop : onDismiss}
          />
        )}
      </>
    );

  return (
    <ToastStackActivatableCard
      onActivate={activate}
      activateLabel={
        opensDestination ? 'Open notification' : 'Read full notification'
      }
      blurFocusBeforeActivate={!opensDestination}
      toastType={toast.type}
    >
      <ToastNotice
        intent={TOAST_INTENT[toast.type]}
        icon={
          project === undefined ? undefined : (
            <span data-testid="toast-project-icon" className="inline-flex">
              <ProjectIcon
                kind={project.type}
                color={project.color}
                temporary={
                  project.type === 'multi-repo' ? project.temporary : undefined
                }
                repoPath={
                  project.type === 'single-repo' ? project.repoPath : undefined
                }
                size="sm"
              />
            </span>
          )
        }
        title={
          headline === undefined ? undefined : (
            <span
              data-testid="toast-meta-title"
              className={
                headline === contextName ? POSTHOG_REPLAY_MASK_CLASS : undefined
              }
            >
              {projectName !== undefined && worktreeName !== undefined ? (
                <span className="flex min-w-0">
                  <span className="shrink-0">{projectName}</span>
                  <span
                    data-testid="toast-meta-worktree"
                    className="min-w-0 truncate fg-tertiary"
                  >
                    <span aria-hidden="true" className="whitespace-pre">
                      {' · '}
                    </span>
                    {worktreeName}
                  </span>
                </span>
              ) : (
                headline
              )}
            </span>
          )
        }
        text={preview.text}
        blockTextFromReplay={
          toastMessageReplayClass(
            toast.type,
            meta?.category,
            meta?.blockMessageFromReplay,
          ) !== ''
        }
        {...(messageContext === undefined
          ? {}
          : { textContext: messageContext })}
        onOverflowChange={setClampOverflow}
        footer={
          reported === undefined ||
          (toast.hideReference === true && canReport) ? undefined : (
            <ToastFailureReference error={reported} />
          )
        }
        actions={actions}
        onDismiss={onDismiss}
      />
    </ToastStackActivatableCard>
  );
}

function ToastStackHost({
  placement,
  urgentOnly,
  notices,
}: {
  placement: InAppNotificationPlacement;
  urgentOnly: boolean;
  notices: ReactNode;
}): JSX.Element {
  const all = useSyncExternalStore(
    toastStack.subscribe,
    toastStack.getSnapshot,
  );
  const toasts = useMemo(
    () =>
      urgentOnly ? all.filter((toast) => toast.meta?.forceInApp === true) : all,
    [all, urgentOnly],
  );
  const dismissToast = useToastStore((state) => state.dismissToast);
  const expireToast = useToastStore((state) => state.expireToast);
  const [expandedToast, setExpandedToast] = useState<Toast | null>(null);
  useEffect(
    () =>
      subscribeToastRevocations((revoked) => {
        setExpandedToast((current) =>
          current !== null && revoked(current) ? null : current,
        );
      }),
    [],
  );
  const [report, setReport] = useState<ToastFailureReport | null>(null);
  const openReport = (next: ToastFailureReport): void => {
    setExpandedToast(null);
    setReport(next);
  };

  return (
    <>
      <div
        data-testid="toast-stack-host"
        data-canopy-browser-native-overlay={
          toasts.length > 0 ? 'true' : undefined
        }
      >
        <ToastStack
          data-testid="toast-live-region"
          placement={placement}
          toasts={toasts.map(stacked)}
          onClose={expireToast}
          swipeInput={toastTrackpadSwipe}
          notices={notices}
          noticesHidden={urgentOnly}
          renderToast={(item): JSX.Element => (
            <div data-toast-id={item.toast.id} data-testid={item.toast.testId}>
              <StackToastCard
                toast={item.toast}
                onExpand={(): void => setExpandedToast(item.toast)}
                onDismiss={(): void => dismissToast(item.toast.id)}
                onReport={openReport}
              />
            </div>
          )}
        />
      </div>
      {expandedToast && (
        <ToastDetailModal
          toast={expandedToast}
          onClose={(): void => setExpandedToast(null)}
          onActionDone={(): void => {
            const { id, meta } = expandedToast;
            if (meta?.action?.keepOpen !== true) dismissToast(id);
            setExpandedToast((current) =>
              current?.id === id ? null : current,
            );
          }}
          onReport={openReport}
        />
      )}
      {report && (
        <ReportActionBoundary
          key={report.error.referenceId}
          referenceId={report.error.referenceId}
        >
          <DesktopReportEligibility>
            {(eligible): ReactNode =>
              eligible ? (
                <ReportThisDialog
                  error={report.error}
                  appName={brandText.appName}
                  {...(report.telemetry ? { telemetry: report.telemetry } : {})}
                  onClose={(): void => setReport(null)}
                />
              ) : null
            }
          </DesktopReportEligibility>
        </ReportActionBoundary>
      )}
    </>
  );
}

export interface ToastContainerProps {
  placement?: InAppNotificationPlacement;
  urgentOnly?: boolean;
  notices?: ReactNode;
}

export function ToastContainer({
  placement = DEFAULT_IN_APP_NOTIFICATION_PLACEMENT,
  urgentOnly = false,
  notices,
}: ToastContainerProps): JSX.Element {
  return (
    <ToastStackHost
      placement={placement}
      urgentOnly={urgentOnly}
      notices={notices}
    />
  );
}
