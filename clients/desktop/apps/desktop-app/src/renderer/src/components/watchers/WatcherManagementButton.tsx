import { Button } from '@canopy/ui-shared/primitives/Button';
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { AppAdvisorWatcherSummary } from '@canopy/desktop-shared/types';
import {
  ChatComposerToolbarChip,
  DrawerWatcherControl,
  HoverCard,
} from '@canopy/ui-shared';
import { useBotIdentityDirectory } from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { AppAdvisorWatcherIcon, WatcherEyeIcon } from '@canopy/ui-shared/icons';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import {
  formatGitHubRunSampleLabel,
  githubRunSampleOverflow,
  githubWatcherTargetDisplay,
  liveWatcherDestinationTitle,
  triggerTitle,
  watcherDestinationDisplay,
  watcherOwnerDelegateDisplay,
  watcherTargetDisplay,
} from './watcherDisplay';
import { formatRelativeTime } from '@/lib/format';
import { WatcherManagementModal } from './WatcherManagementModal';

export interface WatcherManagementButtonProps {
  watchers: AppAdvisorWatcherSummary[];
  modalTitle: string;
  modalEmptyMessage: string;
  ariaLabel: string;
  actionLabel?: string;
  dataTestId: string;
  icon?: 'eye' | 'bigtop';
  tooltipTitle?: string;
  className?: string;
  appearance?: 'icon' | 'composer-chip' | 'drawer';
  onJumpToChat?: (
    watcher: AppAdvisorWatcherSummary,
  ) => { ok: true } | { ok: false; error: string };
}

const MAX_TOOLTIP_ROWS = 5;
const MAX_TOOLTIP_SAMPLE_RUNS = 3;

export function WatcherManagementButton({
  watchers,
  modalTitle,
  modalEmptyMessage,
  ariaLabel,
  actionLabel,
  dataTestId,
  icon = 'eye',
  tooltipTitle = 'Active watchers',
  className,
  appearance = 'icon',
  onJumpToChat,
}: WatcherManagementButtonProps): JSX.Element | null {
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);

  const visibleTooltipRows = useMemo(
    () => watchers.slice(0, MAX_TOOLTIP_ROWS),
    [watchers],
  );
  const liveDestinationTitles = useChatSidebarStore(
    useShallow((s) =>
      visibleTooltipRows.map((watcher) =>
        liveWatcherDestinationTitle(s.worktrees, watcher.destination),
      ),
    ),
  );
  const botDirectory = useBotIdentityDirectory();
  const botName = (botId: string): string | undefined =>
    botDirectory?.get(botId)?.name;
  const overflowCount = Math.max(0, watchers.length - MAX_TOOLTIP_ROWS);

  useEffect(() => {
    if (watchers.length === 0) {
      setTooltipOpen(false);
      setModalOpen(false);
    }
  }, [watchers.length]);

  const closeModal = useCallback((): void => {
    setModalOpen(false);
  }, []);

  if (watchers.length === 0) return null;

  const openModal = (): void => {
    setTooltipOpen(false);
    setModalOpen(true);
  };

  if (appearance === 'drawer')
    return (
      <>
        <DrawerWatcherControl
          count={watchers.length}
          label={actionLabel}
          ariaLabel={ariaLabel}
          dataTestId={dataTestId}
          heading={tooltipTitle}
          onClick={openModal}
          rows={visibleTooltipRows.map((watcher, index) => {
            const target = watcherTargetDisplay(watcher.target);
            const github = githubWatcherTargetDisplay(watcher.target);
            const sample =
              github?.sample.slice(0, MAX_TOOLTIP_SAMPLE_RUNS) ?? [];
            const owner = watcher.ownerDelegate
              ? watcherOwnerDelegateDisplay(watcher.ownerDelegate)
              : null;
            const more = github
              ? githubRunSampleOverflow(github, sample.length)
              : 0;
            return {
              id: watcher.id,
              name: watcher.label || target.title,
              details: [
                triggerTitle(watcher.trigger),
                `Subscribed chat: ${watcherDestinationDisplay(watcher.destination, liveDestinationTitles[index], botName)}`,
                ...(owner
                  ? [
                      `Delegate: ${owner.name}${owner.detail ? ` · ${owner.detail}` : ''}`,
                    ]
                  : []),
                ...(github?.subtitle ? [github.subtitle] : []),
                ...sample.map(formatGitHubRunSampleLabel),
                ...(more > 0 ? [`+${more} more`] : []),
              ],
            };
          })}
        />
        {modalOpen && (
          <WatcherManagementModal
            title={modalTitle}
            emptyMessage={modalEmptyMessage}
            watchers={watchers}
            onClose={closeModal}
            onJumpToChat={onJumpToChat}
          />
        )}
      </>
    );

  const preview = (
    <div className="flex flex-col gap-1.5 text-xs font-normal fg-primary">
      <div className="text-xs font-normal fg-secondary">{tooltipTitle}</div>
      <ul className="flex flex-col gap-1.5">
        {visibleTooltipRows.map((watcher, index) => {
          const target = watcherTargetDisplay(watcher.target);
          const github = githubWatcherTargetDisplay(watcher.target);
          const sampleRows =
            github?.sample.slice(0, MAX_TOOLTIP_SAMPLE_RUNS) ?? [];
          const sampleOverflow = github
            ? githubRunSampleOverflow(github, sampleRows.length)
            : 0;
          const owner = watcher.ownerDelegate
            ? watcherOwnerDelegateDisplay(watcher.ownerDelegate)
            : null;
          return (
            <li
              key={watcher.id}
              className="flex flex-col gap-0.5 text-xs leading-tight"
            >
              <span className="truncate font-medium fg-primary">
                {watcher.label || target.title}
              </span>
              <span className="truncate text-2xs fg-secondary">
                {triggerTitle(watcher.trigger)}
              </span>
              <span
                className="truncate text-2xs fg-secondary"
                data-testid={`${dataTestId}-destination-${watcher.id}`}
              >
                Subscribed chat:{' '}
                <span className={POSTHOG_REPLAY_MASK_CLASS}>
                  {watcherDestinationDisplay(
                    watcher.destination,
                    liveDestinationTitles[index],
                    botName,
                  )}
                </span>
              </span>
              {owner && (
                <span
                  className="truncate text-2xs fg-secondary"
                  data-testid={`${dataTestId}-owner-${watcher.id}`}
                >
                  Delegate: {owner.name}
                  {owner.detail ? ` · ${owner.detail}` : ''}
                </span>
              )}
              {github ? (
                <>
                  {github.subtitle && (
                    <span className="truncate text-2xs fg-secondary">
                      {github.subtitle}
                    </span>
                  )}
                  {sampleRows.map((run) => (
                    <span
                      key={`${run.repository}#${run.runId}`}
                      className="truncate text-3xs fg-secondary/80"
                    >
                      {formatGitHubRunSampleLabel(run)}
                    </span>
                  ))}
                  {sampleOverflow > 0 && (
                    <span className="text-3xs fg-secondary/80">
                      +{sampleOverflow} more
                    </span>
                  )}
                </>
              ) : (
                <span className="text-3xs fg-secondary/80">
                  {formatRelativeTime(watcher.createdAt)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {overflowCount > 0 && (
        <div className="text-2xs fg-secondary">+{overflowCount} more</div>
      )}
    </div>
  );

  return (
    <>
      <HoverCard
        open={tooltipOpen}
        onOpenChange={setTooltipOpen}
        dataTestId={`${dataTestId}-tooltip`}
        surfacePadding="card"
        surfaceClassName="w-72"
        triggerWrapperClassName="shrink-0"
        content={preview}
      >
        {appearance === 'composer-chip' ? (
          <span
            className="inline-flex shrink-0"
            onClick={(event): void => event.stopPropagation()}
          >
            <ChatComposerToolbarChip
              variant="capsule"
              active
              activeTone="status-active"
              ariaLabel={ariaLabel}
              ariaHasPopup="dialog"
              dataTestId={dataTestId}
              onClick={openModal}
              icon={
                icon === 'bigtop' ? (
                  <AppAdvisorWatcherIcon size="sm" />
                ) : (
                  <WatcherEyeIcon size="sm" />
                )
              }
              {...(watchers.length > 1
                ? {
                    trailing: (
                      <span
                        data-testid={`${dataTestId}-count`}
                        className="tabular-nums"
                      >
                        {watchers.length}
                      </span>
                    ),
                  }
                : {})}
            />
          </span>
        ) : (
          <span className={className}>
            <Button
              variant="ghost"
              size="sm"
              iconOnly={watchers.length === 1}
              aria-label={ariaLabel}
              data-testid={dataTestId}
              onClick={(event): void => {
                event.stopPropagation();
                openModal();
              }}
            >
              {icon === 'bigtop' ? (
                <AppAdvisorWatcherIcon size="sm" />
              ) : (
                <WatcherEyeIcon size="sm" />
              )}
              {watchers.length > 1 && (
                <span data-testid={`${dataTestId}-count`}>
                  {watchers.length}
                </span>
              )}
            </Button>
          </span>
        )}
      </HoverCard>

      {modalOpen && (
        <WatcherManagementModal
          title={modalTitle}
          emptyMessage={modalEmptyMessage}
          watchers={watchers}
          onClose={closeModal}
          onJumpToChat={onJumpToChat}
        />
      )}
    </>
  );
}
