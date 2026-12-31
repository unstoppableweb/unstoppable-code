import { useId, useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  Divider,
  HoverCard,
  Inline,
  ITEM_PREVIEW_OPEN_DELAY_MS,
  PREVIEW_CARD_SURFACE,
  ProjectAvatarBadge,
  SidebarNavRow,
} from '@canopy/ui-shared/components';
import { WarningIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  pendingProjectAppearance,
  type PendingProjectIdentity,
} from '../../org-projects/pendingProjectAppearance';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

interface FailedProjectRowProps {
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
  readonly onDismiss?: () => void;
  readonly project: PendingProjectIdentity;
  readonly message: string;
  readonly retryTestId?: string;
  readonly children?: ReactNode;
  readonly icon?: ReactNode;
  readonly indicator?: ReactNode;
}

export function FailedProjectRow(props: FailedProjectRowProps): JSX.Element {
  return <ProjectStatusRow {...props} />;
}

/** Keep progress and errors in the same slot as a regular project. */
export function ProjectStatusRow({
  icon,
  indicator,
  project,
  message,
  onRetry,
  retrying,
  onDismiss,
  retryTestId,
  children,
}: FailedProjectRowProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const statusId = useId();
  const retryId = useId();
  const dismissId = useId();
  return (
    <>
      <HoverCard
        {...PREVIEW_CARD_SURFACE}
        surfacePadding="flush"
        dataTestId="project-status-preview"
        openDelay={ITEM_PREVIEW_OPEN_DELAY_MS}
        open={open}
        onOpenChange={setOpen}
        dismissOnEscape
        preferRightPlacement
        rightPlacementAlign="start"
        interactive
        containEvents
        surfaceClassName="max-h-[calc(100vh-2rem)] overflow-y-auto"
        triggerWrapperClassName="w-full min-w-0 align-top"
        content={
          <div className="flex select-text flex-col gap-4 p-3 text-xs">
            <div className="flex flex-col gap-2">
              <span
                className={`break-words font-medium fg-primary ${REPLAY_MASK_CLASS}`}
              >
                {project.name}
              </span>
              <Divider aria-hidden tone="subtle" />
              <p
                className={`break-words text-pretty fg-secondary ${REPLAY_MASK_CLASS}`}
              >
                {message}
              </p>
            </div>
            {children}
            {(onDismiss || onRetry) && (
              <Inline justify="end">
                {onDismiss && (
                  <Button
                    variant="secondary"
                    size="xs"
                    id={dismissId}
                    aria-labelledby={`${dismissId} ${titleId}`}
                    data-testid={`sidebar-pending-project-dismiss-${project.id}`}
                    onClick={() => {
                      setOpen(false);
                      onDismiss();
                    }}
                  >
                    Dismiss
                  </Button>
                )}
                {onRetry && (
                  <Button
                    variant="primary"
                    size="xs"
                    id={retryId}
                    aria-labelledby={`${retryId} ${titleId}`}
                    disabled={retrying}
                    data-testid={
                      retryTestId ??
                      `sidebar-pending-project-retry-${project.id}`
                    }
                    onClick={() => {
                      setOpen(false);
                      onRetry();
                    }}
                  >
                    Try again
                  </Button>
                )}
              </Inline>
            )}
          </div>
        }
      >
        <SidebarNavRow
          icon={
            icon ?? (
              <ProjectAvatarBadge
                size="sm"
                {...pendingProjectAppearance(project)}
              />
            )
          }
          aria-describedby={open ? undefined : statusId}
          onClick={() => setOpen(true)}
        >
          <span
            id={titleId}
            className={`min-w-0 flex-1 truncate-fade text-left ${REPLAY_MASK_CLASS}`}
          >
            {project.name}
          </span>
          {indicator ?? (
            <WarningIcon
              size="sm"
              aria-hidden="true"
              className="shrink-0 fg-warning"
            />
          )}
        </SidebarNavRow>
      </HoverCard>
      <span
        id={statusId}
        role="status"
        className={`sr-only ${REPLAY_MASK_CLASS}`}
        data-testid={`sidebar-pending-project-status-${project.id}`}
      >
        {message}
      </span>
    </>
  );
}
