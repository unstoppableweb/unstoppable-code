'use client';

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  BotWorkItem,
  BotWorkLink,
  BotWorkPersonStatus,
  BotWorkUpdate,
} from '@canopy/protocol/canopy-core';
import {
  ActionMenuRowStyle,
  Button,
  ConfirmDialog,
  DialogModal,
  Disclosure,
  DisclosureChevron,
  DisclosureToggle,
  Divider,
  Fact,
  FactList,
  Inline,
  ListRow,
  ListRowStatic,
  Menu,
  MenuItem,
  MenuItemIcon,
  Stack,
  StatusGlyph,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  FileIcon,
  LinkIcon,
  MoreHorizontalIcon,
  RepeatIcon,
  StopIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_WORK_COPY } from './bot-work-copy';
import { BotWorkDecisionLink } from './BotWorkDecisionLink';
import type { BotWorkDecisionEntry } from './BotWorkPanel';
import {
  botWorkHistory,
  botWorkStatusView,
  botWorkWaitsForDecision,
  formatBotWorkTime,
} from './bot-work-model';

export interface BotWorkItemActions {
  readonly setStatus: (
    item: BotWorkItem,
    status: BotWorkPersonStatus,
  ) => Promise<void>;
  readonly delete: (item: BotWorkItem) => Promise<void>;
  readonly turnOnCheckIns?: () => Promise<void>;
}

export interface BotWorkItemViewProps extends BotWorkDecisionEntry {
  readonly item: BotWorkItem;
  readonly checkInsEnabled: boolean;
  readonly now: number;
  readonly actions?: BotWorkItemActions;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly originLabel: string | null;
  readonly onOpenLink?: (link: BotWorkLink) => void;
  readonly onOpenOrigin?: () => void;
  readonly onClose: () => void;
  readonly testIdPrefix: string;
}

export type BotWorkItemDetailsProps = Pick<
  BotWorkItemViewProps,
  | 'item'
  | 'checkInsEnabled'
  | 'now'
  | 'actions'
  | 'busy'
  | 'problem'
  | 'originLabel'
  | 'onOpenLink'
  | 'onOpenOrigin'
  | 'testIdPrefix'
>;

function linkDescription(link: BotWorkLink): string {
  switch (link.kind) {
    case 'chat':
      return BOT_WORK_COPY.linkChat;
    case 'file':
      return link.path;
    case 'url': {
      try {
        const url = new URL(link.url);
        return url.hostname === 'github.com' && url.pathname.includes('/pull/')
          ? `${BOT_WORK_COPY.linkPullRequest} · ${url.host}`
          : url.host;
      } catch {
        return '';
      }
    }
  }
}

function LinkIconFor({ link }: { readonly link: BotWorkLink }): JSX.Element {
  if (link.kind === 'chat') return <ChatIcon size={16} aria-hidden="true" />;
  if (link.kind === 'file') return <FileIcon size={16} aria-hidden="true" />;
  return <LinkIcon size={16} aria-hidden="true" />;
}

function RelatedRow({
  icon,
  label,
  description,
  onOpen,
  testId,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly description: string | null;
  readonly onOpen: (() => void) | undefined;
  readonly testId: string;
}): JSX.Element {
  const row = {
    icon,
    description: description ? (
      <span
        className={`block wrap-anywhere whitespace-normal ${REPLAY_BLOCK_CLASS}`}
      >
        {description}
      </span>
    ) : undefined,
    'data-testid': testId,
  };
  const text = <span className={REPLAY_BLOCK_CLASS}>{label}</span>;
  return (
    <Tooltip
      label={label}
      description={description}
      className="w-full"
      whenClipped
      replayBlock
    >
      {onOpen ? (
        <ListRow {...row} onClick={onOpen}>
          {text}
        </ListRow>
      ) : (
        <ListRowStatic {...row}>{text}</ListRowStatic>
      )}
    </Tooltip>
  );
}

export function BotWorkItemMenu({
  item,
  actions,
  busy,
  testIdPrefix,
}: {
  readonly item: BotWorkItem;
  readonly actions: BotWorkItemActions;
  readonly busy: boolean;
  readonly testIdPrefix: string;
}): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleting, setDeleting] = useState<BotWorkItem | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  return (
    <>
      <span ref={anchorRef} className="inline-flex">
        <Tooltip tone="inverse" label={BOT_WORK_COPY.moreActions}>
          <Button
            ref={triggerRef}
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={BOT_WORK_COPY.moreActions}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            disabled={busy}
            onClick={(): void => setMenuOpen((current) => !current)}
            data-testid={`${testIdPrefix}-more`}
          >
            <MoreHorizontalIcon size="sm" aria-hidden="true" />
          </Button>
        </Tooltip>
      </span>
      <Menu
        id={menuId}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        anchorRef={anchorRef}
        returnFocusRef={triggerRef}
        placement="bottom-right"
        interaction="menu"
        aria-label={BOT_WORK_COPY.moreActions}
        data-testid={`${testIdPrefix}-menu`}
        className="min-w-44 max-w-72"
      >
        <ActionMenuRowStyle>
          {item.status !== 'stopped' ? (
            <MenuItem
              onClick={(): void => {
                setMenuOpen(false);
                void actions.setStatus(item, 'stopped');
              }}
              data-testid={`${testIdPrefix}-stop`}
            >
              <MenuItemIcon>
                <StopIcon size="sm" aria-hidden="true" />
              </MenuItemIcon>
              {BOT_WORK_COPY.stop}
            </MenuItem>
          ) : null}
          <MenuItem
            tone="destructive"
            onClick={(): void => {
              setMenuOpen(false);
              setDeleting(item);
            }}
            data-testid={`${testIdPrefix}-delete`}
          >
            <MenuItemIcon>
              <TrashIcon size="sm" aria-hidden="true" />
            </MenuItemIcon>
            {BOT_WORK_COPY.delete}
          </MenuItem>
        </ActionMenuRowStyle>
      </Menu>
      {deleting !== null && deleting.itemId === item.itemId ? (
        <ConfirmDialog
          title={BOT_WORK_COPY.deleteTitle}
          message={BOT_WORK_COPY.deleteMessage}
          confirmLabel={BOT_WORK_COPY.delete}
          destructive
          busy={busy}
          onConfirm={(): void => {
            setDeleting(null);
            void actions.delete(deleting);
          }}
          onCancel={(): void => setDeleting(null)}
          dataTestId={`${testIdPrefix}-delete-confirm`}
        />
      ) : null}
    </>
  );
}

export function isBotWorkItemOpen(item: BotWorkItem): boolean {
  return (
    item.status === 'active' ||
    item.status === 'needs_you' ||
    item.status === 'paused'
  );
}

export function BotWorkItemStatusLine({
  item,
  now,
  testIdPrefix,
  decisionWaits,
  onOpenDecision,
}: Pick<
  BotWorkItemViewProps,
  'item' | 'now' | 'testIdPrefix' | 'decisionWaits' | 'onOpenDecision'
>): JSX.Element {
  const status = botWorkStatusView(item.status);
  const decision = botWorkWaitsForDecision(item, decisionWaits) ? (
    <BotWorkDecisionLink
      onOpen={
        onOpenDecision === undefined
          ? undefined
          : (): void => onOpenDecision(item.itemId)
      }
      testId={testIdPrefix + '-item-decision'}
    />
  ) : null;
  const decisionIsStatus = decision !== null && item.status === 'needs_you';
  return (
    <Inline as="span" wrap>
      <Inline as="span" gap="tight">
        <StatusGlyph state={status.glyph} size={14} />
        {decisionIsStatus ? (
          decision
        ) : (
          <span data-testid={testIdPrefix + '-item-status'}>{status.word}</span>
        )}
        {item.repeats && (
          <RepeatIcon
            size={14}
            title={BOT_WORK_COPY.repeats}
            className="shrink-0 fg-secondary"
            data-testid={testIdPrefix + '-item-repeats'}
          />
        )}
      </Inline>
      <span>· {formatBotWorkTime(item.updatedAt, now)}</span>
      {decision !== null && !decisionIsStatus && (
        <>
          <span aria-hidden="true">·</span>
          {decision}
        </>
      )}
    </Inline>
  );
}

export function BotWorkItemButtons({
  item,
  actions,
  busy,
  testIdPrefix,
}: {
  readonly item: BotWorkItem;
  readonly actions: BotWorkItemActions;
  readonly busy: boolean;
  readonly testIdPrefix: string;
}): JSX.Element {
  const paused = item.status === 'paused';
  return (
    <>
      <Button
        variant="secondary"
        size="compact"
        disabled={busy}
        onClick={(): void => {
          void actions.setStatus(item, paused ? 'active' : 'paused');
        }}
        data-testid={`${testIdPrefix}-${paused ? 'resume' : 'pause'}`}
      >
        {paused ? BOT_WORK_COPY.resume : BOT_WORK_COPY.pause}
      </Button>
      <Button
        variant="primary"
        size="compact"
        disabled={busy}
        onClick={(): void => {
          void actions.setStatus(item, 'done');
        }}
        data-testid={`${testIdPrefix}-mark-done`}
      >
        {BOT_WORK_COPY.markDone}
      </Button>
    </>
  );
}

function BotWorkFacts({
  item,
  inDialog = false,
  checkInsEnabled,
  now,
  actions,
  busy,
  problem,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  testIdPrefix,
}: BotWorkItemDetailsProps & { readonly inDialog?: boolean }): JSX.Element {
  const hasSummary = item.summary !== null && item.summary !== item.title;
  const nextCheckAt = item.status === 'active' ? item.nextCheckAt : null;
  const hasOrigin = item.origin !== null && onOpenOrigin !== undefined;
  const hasRelated = hasOrigin || item.links.length > 0;
  const hasFacts =
    hasSummary ||
    item.nextStep !== null ||
    item.doneWhen !== null ||
    nextCheckAt !== null ||
    hasRelated;
  return (
    <>
      {inDialog && (hasFacts || problem) && <Divider />}
      {hasFacts ? (
        <FactList size="s" rowGap={inDialog ? '3' : '2'} labelTone="secondary">
          {hasSummary && (
            <Fact label={BOT_WORK_COPY.progress}>
              <span
                className={`text-pretty wrap-anywhere whitespace-pre-wrap ${REPLAY_BLOCK_CLASS}`}
              >
                {item.summary}
              </span>
            </Fact>
          )}
          {item.nextStep !== null && (
            <Fact label={BOT_WORK_COPY.nextStep}>
              <span
                className={`text-pretty wrap-anywhere ${REPLAY_BLOCK_CLASS}`}
              >
                {item.nextStep}
              </span>
            </Fact>
          )}
          {item.doneWhen !== null && (
            <Fact label={BOT_WORK_COPY.doneWhen}>
              <span
                className={`text-pretty wrap-anywhere ${REPLAY_BLOCK_CLASS}`}
              >
                {item.doneWhen}
              </span>
            </Fact>
          )}
          {nextCheckAt !== null ? (
            <Fact label={BOT_WORK_COPY.nextCheck}>
              {checkInsEnabled ? (
                <span data-testid={`${testIdPrefix}-next-check`}>
                  {formatBotWorkTime(nextCheckAt, now)}
                </span>
              ) : (
                <span className="flex items-center gap-2">
                  <span data-testid={`${testIdPrefix}-check-ins-off`}>
                    {BOT_WORK_COPY.checkInsOff}
                  </span>
                  {actions?.turnOnCheckIns !== undefined ? (
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={busy}
                      onClick={(): void => {
                        void actions.turnOnCheckIns?.();
                      }}
                      data-testid={`${testIdPrefix}-turn-on`}
                    >
                      {BOT_WORK_COPY.turnOn}
                    </Button>
                  ) : null}
                </span>
              )}
            </Fact>
          ) : null}
          {hasRelated && (
            <Fact label={BOT_WORK_COPY.related}>
              <div
                className="-mx-2 -my-1.5 flex flex-col"
                data-testid={`${testIdPrefix}-related`}
              >
                {hasOrigin && (
                  <RelatedRow
                    icon={<ChatIcon size={16} aria-hidden="true" />}
                    label={BOT_WORK_COPY.whereStarted}
                    description={originLabel}
                    onOpen={onOpenOrigin}
                    testId={`${testIdPrefix}-origin`}
                  />
                )}
                {item.links.map((link, index) => {
                  const key = `${testIdPrefix}-link-${String(index)}`;
                  return (
                    <RelatedRow
                      key={key}
                      testId={key}
                      icon={<LinkIconFor link={link} />}
                      label={link.label}
                      description={linkDescription(link)}
                      onOpen={
                        link.kind !== 'file' && onOpenLink
                          ? (): void => onOpenLink(link)
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            </Fact>
          )}
        </FactList>
      ) : null}
      {problem && (
        <p role="status" className="text-pretty text-xs fg-warning">
          {problem}
        </p>
      )}
    </>
  );
}

function BotWorkUpdates({
  updates,
  now,
  testIdPrefix,
}: {
  readonly updates: readonly BotWorkUpdate[];
  readonly now: number;
  readonly testIdPrefix: string;
}): JSX.Element {
  const firstUpdate = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    firstUpdate.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  return (
    <Stack
      as="ol"
      gap="item"
      aria-label={BOT_WORK_COPY.updates}
      data-testid={`${testIdPrefix}-progress`}
    >
      {updates.map((update, index) => (
        <li
          key={update.updateId}
          ref={index === 0 ? firstUpdate : undefined}
          className="text-s"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span
              className={`min-w-0 text-pretty wrap-anywhere fg-primary ${REPLAY_BLOCK_CLASS}`}
            >
              {update.title}
            </span>
            <time dateTime={update.at} className="text-xs fg-tertiary">
              {formatBotWorkTime(update.at, now)}
            </time>
          </div>
          {update.detail !== null && (
            <p
              className={`text-pretty wrap-anywhere whitespace-pre-wrap fg-secondary ${REPLAY_BLOCK_CLASS}`}
            >
              {update.detail}
            </p>
          )}
        </li>
      ))}
    </Stack>
  );
}

export function BotWorkItemDetails(
  props: BotWorkItemDetailsProps,
): JSX.Element {
  const { item, now, testIdPrefix } = props;
  const updates = botWorkHistory(item);
  return (
    <Stack gap="item">
      <BotWorkFacts {...props} />
      {updates.length > 0 && (
        <Disclosure
          label={BOT_WORK_COPY.updates}
          meta={updates.length}
          dataTestId={`${testIdPrefix}-updates`}
        >
          <BotWorkUpdates
            updates={updates}
            now={now}
            testIdPrefix={testIdPrefix}
          />
        </Disclosure>
      )}
    </Stack>
  );
}

export function BotWorkItemView({
  onClose,
  decisionWaits,
  onOpenDecision,
  ...details
}: BotWorkItemViewProps): JSX.Element {
  const { item, now, actions, busy, testIdPrefix } = details;
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const updatesId = useId();
  const updates = botWorkHistory(item);
  const showActions = actions !== undefined && isBotWorkItemOpen(item);
  return (
    <DialogModal
      maxWidth="md"
      maxHeight="min(640px, 100%)"
      headerBorder={false}
      footerDivider
      dataTestId={testIdPrefix + '-item'}
      onClose={onClose}
      closeButtonDisabled={busy}
      closeOnBackdrop={!busy}
      title={
        <span className={`text-pretty wrap-anywhere ${REPLAY_BLOCK_CLASS}`}>
          {item.title}
        </span>
      }
      subtitle={
        <BotWorkItemStatusLine
          item={item}
          now={now}
          testIdPrefix={testIdPrefix}
          {...(decisionWaits === undefined ? {} : { decisionWaits })}
          {...(onOpenDecision === undefined ? {} : { onOpenDecision })}
        />
      }
      topRightActions={
        actions !== undefined ? (
          <BotWorkItemMenu
            key={item.itemId}
            item={item}
            actions={actions}
            busy={busy}
            testIdPrefix={testIdPrefix}
          />
        ) : null
      }
      footer={
        updates.length > 0 || showActions ? (
          <Inline className="w-full" justify="between" wrap>
            {updates.length > 0 && (
              <DisclosureToggle
                variant="tool-count"
                open={updatesOpen}
                {...(updatesOpen ? { bodyId: updatesId } : {})}
                onClick={(): void => setUpdatesOpen((open) => !open)}
                data-testid={`${testIdPrefix}-updates-toggle`}
              >
                <Inline as="span" gap="tight">
                  <DisclosureChevron
                    direction={updatesOpen ? 'down' : 'right'}
                    size="sm"
                    animated
                  />
                  {BOT_WORK_COPY.updates}
                  <span className="tabular-nums fg-tertiary">
                    {updates.length}
                  </span>
                </Inline>
              </DisclosureToggle>
            )}
            {showActions && (
              <Inline className="ml-auto">
                <BotWorkItemButtons
                  item={item}
                  actions={actions}
                  busy={busy}
                  testIdPrefix={testIdPrefix}
                />
              </Inline>
            )}
          </Inline>
        ) : null
      }
    >
      <BotWorkFacts {...details} inDialog />
      {updatesOpen && updates.length > 0 && (
        <Stack gap="group" id={updatesId}>
          <Divider />
          <BotWorkUpdates
            updates={updates}
            now={now}
            testIdPrefix={testIdPrefix}
          />
        </Stack>
      )}
    </DialogModal>
  );
}
