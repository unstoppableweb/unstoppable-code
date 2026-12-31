'use client';

import { useId, useRef, useState, type JSX, type ReactNode } from 'react';
import type {
  BotWorkItem,
  BotWorkLink,
  BotWorkPersonStatus,
} from '@canopy/protocol/canopy-core';
import {
  ActionMenuRowStyle,
  Button,
  ConfirmDialog,
  Fact,
  FactList,
  Heading,
  Inline,
  ListRow,
  Menu,
  MenuItem,
  MenuItemIcon,
  Stack,
  StatusGlyph,
  DialogModal,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  CheckIcon,
  FileIcon,
  LinkIcon,
  MoreHorizontalIcon,
  PauseIcon,
  RepeatIcon,
  StopIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_WORK_COPY } from './bot-work-copy';
import {
  botWorkProgress,
  botWorkStatusView,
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

export interface BotWorkItemViewProps {
  readonly item: BotWorkItem;
  readonly checkInsEnabled: boolean;
  readonly canCompleteUnlinked?: boolean;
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
> & { readonly question?: ReactNode };

function linkDescription(link: BotWorkLink): string {
  switch (link.kind) {
    case 'chat':
      return BOT_WORK_COPY.linkChat;
    case 'file':
      return BOT_WORK_COPY.linkFile;
    case 'url': {
      try {
        const url = new URL(link.url);
        return url.hostname === 'github.com' && url.pathname.includes('/pull/')
          ? BOT_WORK_COPY.linkPullRequest
          : url.hostname;
      } catch {
        return '';
      }
    }
  }
}

function linkTrailing(link: BotWorkLink): ReactNode {
  const description = linkDescription(link);
  return description === '' ? undefined : (
    <span className={REPLAY_BLOCK_CLASS}>{description}</span>
  );
}

function LinkIconFor({ link }: { readonly link: BotWorkLink }): JSX.Element {
  if (link.kind === 'chat') return <ChatIcon size={16} aria-hidden="true" />;
  if (link.kind === 'file') return <FileIcon size={16} aria-hidden="true" />;
  return <LinkIcon size={16} aria-hidden="true" />;
}

export function BotWorkItemMenu({
  item,
  actions,
  busy,
  testIdPrefix,
  showPause = false,
  showComplete = false,
}: {
  readonly item: BotWorkItem;
  readonly actions: BotWorkItemActions;
  readonly busy: boolean;
  readonly testIdPrefix: string;
  readonly showPause?: boolean;
  readonly showComplete?: boolean;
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
          {showComplete && (
            <MenuItem
              onClick={(): void => {
                setMenuOpen(false);
                void actions.setStatus(item, 'done');
              }}
              data-testid={`${testIdPrefix}-mark-done`}
            >
              <MenuItemIcon>
                <CheckIcon size="sm" aria-hidden="true" />
              </MenuItemIcon>
              {BOT_WORK_COPY.markDone}
            </MenuItem>
          )}
          {showPause && (
            <MenuItem
              onClick={() => {
                setMenuOpen(false);
                void actions.setStatus(item, 'paused');
              }}
              data-testid={`${testIdPrefix}-pause`}
            >
              <MenuItemIcon>
                <PauseIcon size="sm" aria-hidden="true" />
              </MenuItemIcon>
              {BOT_WORK_COPY.pause}
            </MenuItem>
          )}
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
}: Pick<BotWorkItemViewProps, 'item' | 'now' | 'testIdPrefix'>): JSX.Element {
  const status = botWorkStatusView(item.status);
  return (
    <Inline gap="inline" align="center">
      <StatusGlyph state={status.glyph} size={14} />
      <span data-testid={testIdPrefix + '-item-status'}>{status.word}</span>
      {item.repeats && (
        <RepeatIcon
          size={14}
          title={BOT_WORK_COPY.repeats}
          className="shrink-0 fg-secondary"
          data-testid={testIdPrefix + '-item-repeats'}
        />
      )}
      <span>· {formatBotWorkTime(item.updatedAt, now)}</span>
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
  return (
    <>
      {item.status === 'paused' ? (
        <Button
          variant="ghost"
          size="compact"
          disabled={busy}
          onClick={(): void => {
            void actions.setStatus(item, 'active');
          }}
          data-testid={`${testIdPrefix}-resume`}
        >
          {BOT_WORK_COPY.resume}
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="compact"
          disabled={busy}
          onClick={(): void => {
            void actions.setStatus(item, 'paused');
          }}
          data-testid={`${testIdPrefix}-pause`}
        >
          {BOT_WORK_COPY.pause}
        </Button>
      )}
      {item.status !== 'needs_you' && (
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
      )}
    </>
  );
}

export function BotWorkItemDetails({
  item,
  checkInsEnabled,
  now,
  actions,
  busy,
  problem,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  question,
  testIdPrefix,
}: BotWorkItemDetailsProps): JSX.Element {
  const progress = botWorkProgress(
    item.updates.filter(
      (update, index, updates) =>
        index !== updates.length - 1 ||
        update.detail !== null ||
        (update.title !== item.summary && update.title !== item.title),
    ),
  );
  const [showEarlier, setShowEarlier] = useState(false);
  const updates = showEarlier
    ? [...progress.shown, ...progress.earlier]
    : progress.shown;

  return (
    <Stack gap="item">
      {question !== undefined ? (
        question
      ) : item.status === 'needs_you' ? (
        <p className="text-pretty text-xs fg-secondary">
          {onOpenOrigin && item.origin
            ? "There's no pending question. Open the original chat to follow up."
            : "There's no pending question for this task."}
        </p>
      ) : null}
      {item.summary !== null ||
      item.doneWhen !== null ||
      item.nextStep !== null ||
      (item.nextCheckAt !== null && item.status === 'active') ? (
        <FactList labelWidth="5rem" size="s" labelTone="tertiary">
          {item.summary !== null && (
            <Fact label={BOT_WORK_COPY.progress}>
              <span className={REPLAY_BLOCK_CLASS}>{item.summary}</span>
            </Fact>
          )}
          {item.doneWhen !== null ? (
            <Fact label={BOT_WORK_COPY.doneWhen}>
              <span className={REPLAY_BLOCK_CLASS}>{item.doneWhen}</span>
            </Fact>
          ) : null}
          {item.nextStep !== null ? (
            <Fact label={BOT_WORK_COPY.nextStep}>
              <span className={REPLAY_BLOCK_CLASS}>{item.nextStep}</span>
            </Fact>
          ) : null}
          {item.nextCheckAt !== null && item.status === 'active' ? (
            <Fact label={BOT_WORK_COPY.nextCheck}>
              {checkInsEnabled ? (
                <span data-testid={`${testIdPrefix}-next-check`}>
                  {formatBotWorkTime(item.nextCheckAt, now)}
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
        </FactList>
      ) : null}
      {updates.length > 0 && (
        <Stack as="section" gap="tight">
          <Heading level={4} variant="label">
            Updates
          </Heading>
          <Stack as="ol" gap="inline" data-testid={`${testIdPrefix}-progress`}>
            {updates.map((update) => (
              <li key={update.updateId} className="text-s">
                <div className={`fg-primary ${REPLAY_BLOCK_CLASS}`}>
                  {update.title}
                </div>
                {update.detail !== null ? (
                  <div className={`fg-secondary ${REPLAY_BLOCK_CLASS}`}>
                    {update.detail}
                  </div>
                ) : null}
                <div className="fg-tertiary">
                  {formatBotWorkTime(update.at, now)}
                </div>
              </li>
            ))}
          </Stack>
          {!showEarlier && progress.earlier.length > 0 ? (
            <Button
              variant="secondary"
              size="xs"
              className="self-start"
              onClick={(): void => setShowEarlier(true)}
              data-testid={`${testIdPrefix}-earlier`}
            >
              {BOT_WORK_COPY.earlier(progress.earlier.length)}
            </Button>
          ) : null}
        </Stack>
      )}
      {(item.origin !== null && onOpenOrigin !== undefined) ||
      item.links.length > 0 ? (
        <Stack as="section" gap="tight">
          <Heading level={4} variant="label">
            {BOT_WORK_COPY.related}
          </Heading>
          <div
            className="flex flex-col"
            data-testid={`${testIdPrefix}-related`}
          >
            {item.origin !== null && onOpenOrigin !== undefined ? (
              <ListRow
                size="sm"
                icon={<ChatIcon size={16} aria-hidden="true" />}
                trailing={
                  originLabel === null ? undefined : (
                    <span className={REPLAY_BLOCK_CLASS}>{originLabel}</span>
                  )
                }
                disabled={onOpenOrigin === undefined}
                onClick={onOpenOrigin}
                data-testid={`${testIdPrefix}-origin`}
              >
                {BOT_WORK_COPY.whereStarted}
              </ListRow>
            ) : null}
            {item.links.map((link, index) =>
              link.kind === 'file' ? (
                <div
                  key={`${link.kind}-${String(index)}`}
                  className="flex min-h-8 min-w-0 items-center gap-2 px-2 text-s"
                  data-testid={`${testIdPrefix}-link-${String(index)}`}
                >
                  <FileIcon
                    size={16}
                    aria-hidden="true"
                    className="shrink-0 fg-tertiary"
                  />
                  <span
                    className={`min-w-0 truncate fg-primary ${REPLAY_BLOCK_CLASS}`}
                  >
                    {link.label}
                  </span>
                  <span
                    className={`min-w-0 truncate fg-tertiary ${REPLAY_BLOCK_CLASS}`}
                  >
                    {link.path}
                  </span>
                </div>
              ) : (
                <ListRow
                  key={`${link.kind}-${String(index)}`}
                  size="sm"
                  icon={<LinkIconFor link={link} />}
                  trailing={linkTrailing(link)}
                  disabled={onOpenLink === undefined}
                  onClick={
                    onOpenLink === undefined
                      ? undefined
                      : (): void => onOpenLink(link)
                  }
                  data-testid={`${testIdPrefix}-link-${String(index)}`}
                >
                  <span className={REPLAY_BLOCK_CLASS}>{link.label}</span>
                </ListRow>
              ),
            )}
          </div>
        </Stack>
      ) : null}
      {problem && (
        <p role="status" className="text-pretty text-xs fg-warning">
          {problem}
        </p>
      )}
    </Stack>
  );
}

export function BotWorkItemView({
  canCompleteUnlinked = false,
  onClose,
  ...details
}: BotWorkItemViewProps): JSX.Element {
  const { item, now, actions, busy, testIdPrefix } = details;
  return (
    <DialogModal
      maxWidth="sm"
      dataTestId={testIdPrefix + '-item'}
      onClose={onClose}
      closeButtonDisabled={busy}
      closeOnBackdrop={!busy}
      title={<span className={REPLAY_BLOCK_CLASS}>{item.title}</span>}
      subtitle={
        <BotWorkItemStatusLine
          item={item}
          now={now}
          testIdPrefix={testIdPrefix}
        />
      }
      topRightActions={
        actions !== undefined ? (
          <BotWorkItemMenu
            key={item.itemId}
            showComplete={canCompleteUnlinked}
            item={item}
            actions={actions}
            busy={busy}
            testIdPrefix={testIdPrefix}
          />
        ) : null
      }
      footer={
        actions && isBotWorkItemOpen(item) ? (
          <BotWorkItemButtons
            item={item}
            actions={actions}
            busy={busy}
            testIdPrefix={testIdPrefix}
          />
        ) : null
      }
    >
      <BotWorkItemDetails {...details} />
    </DialogModal>
  );
}
