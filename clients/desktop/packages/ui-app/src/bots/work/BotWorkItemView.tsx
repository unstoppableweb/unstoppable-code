'use client';

import { useId, useRef, useState, type JSX } from 'react';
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
  Surface,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  BackIcon,
  CloseIcon,
  FileIcon,
  LinkIcon,
  MoreHorizontalIcon,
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

/** What the person can do to an item; absent where the panel is read-only. */
export interface BotWorkItemActions {
  readonly setStatus: (
    item: BotWorkItem,
    status: BotWorkPersonStatus,
  ) => Promise<void>;
  readonly delete: (item: BotWorkItem) => Promise<void>;
  /** Turns the Bot's check-ins on; absent where they can't be turned on here. */
  readonly turnOnCheckIns?: () => Promise<void>;
}

export interface BotWorkItemViewProps {
  readonly item: BotWorkItem;
  readonly checkInsEnabled: boolean;
  readonly now: number;
  readonly actions?: BotWorkItemActions;
  /** A save in flight; the buttons wait for it. */
  readonly busy: boolean;
  /** One line under the actions after a failed or conflicting save. */
  readonly problem: string | null;
  /** The chat the item started in, by name, or null when unknown. */
  readonly originLabel: string | null;
  readonly onOpenLink?: (link: BotWorkLink) => void;
  readonly onOpenOrigin?: () => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly testIdPrefix: string;
}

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

function LinkIconFor({ link }: { readonly link: BotWorkLink }): JSX.Element {
  if (link.kind === 'chat') return <ChatIcon size={16} aria-hidden="true" />;
  if (link.kind === 'file') return <FileIcon size={16} aria-hidden="true" />;
  return <LinkIcon size={16} aria-hidden="true" />;
}

/**
 * One work item: its status, latest result, what finishes it and when it is
 * next checked, its progress newest first, and what it links to. Every text
 * the Bot wrote draws as plain text, never Markdown or HTML, and is kept out
 * of session replay.
 */
export function BotWorkItemView({
  item,
  checkInsEnabled,
  now,
  actions,
  busy,
  problem,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  onBack,
  onClose,
  testIdPrefix,
}: BotWorkItemViewProps): JSX.Element {
  const status = botWorkStatusView(item.status);
  const progress = botWorkProgress(item.updates);
  const [showEarlier, setShowEarlier] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const updates = showEarlier
    ? [...progress.shown, ...progress.earlier]
    : progress.shown;
  const open =
    item.status === 'active' ||
    item.status === 'needs_you' ||
    item.status === 'paused';
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid={`${testIdPrefix}-item`}
    >
      <div className="flex shrink-0 items-center gap-1 px-2 pt-2 pb-1">
        <Tooltip label={BOT_WORK_COPY.back}>
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={BOT_WORK_COPY.back}
            onClick={onBack}
            data-testid={`${testIdPrefix}-back`}
          >
            <BackIcon size={16} aria-hidden="true" />
          </Button>
        </Tooltip>
        <span className="flex-1" />
        {actions !== undefined ? (
          <>
            <span ref={anchorRef} className="inline-flex">
              <Tooltip label={BOT_WORK_COPY.moreActions}>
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
                    setConfirmDelete(true);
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
          </>
        ) : null}
        <Tooltip label={BOT_WORK_COPY.close}>
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={BOT_WORK_COPY.close}
            onClick={onClose}
            data-testid={`${testIdPrefix}-close`}
          >
            <CloseIcon size={16} aria-hidden="true" />
          </Button>
        </Tooltip>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <Stack gap="item">
          <Stack gap="tight">
            <Inline gap="inline" align="center">
              <Heading level={3} variant="title">
                <span className={REPLAY_BLOCK_CLASS}>{item.title}</span>
              </Heading>
              {item.repeats ? (
                <RepeatIcon
                  size={16}
                  title={BOT_WORK_COPY.repeats}
                  className="shrink-0 fg-secondary"
                  data-testid={`${testIdPrefix}-item-repeats`}
                />
              ) : null}
            </Inline>
            <div className="text-s fg-secondary">
              <Inline gap="inline" align="center">
                <StatusGlyph state={status.glyph} size={14} />
                <span data-testid={`${testIdPrefix}-item-status`}>
                  {status.word}
                </span>
              </Inline>
            </div>
          </Stack>
          {item.summary !== null ? (
            <p className={`text-s fg-primary ${REPLAY_BLOCK_CLASS}`}>
              {item.summary}
            </p>
          ) : null}
          {item.doneWhen !== null ||
          item.nextStep !== null ||
          (item.nextCheckAt !== null && item.status === 'active') ? (
            <FactList labelWidth="6rem" size="s" labelTone="tertiary">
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
          <Stack as="section" gap="tight">
            <Heading level={4} variant="label">
              {BOT_WORK_COPY.progress}
            </Heading>
            <Stack
              as="ol"
              gap="inline"
              data-testid={`${testIdPrefix}-progress`}
            >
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
          {item.origin !== null || item.links.length > 0 ? (
            <Stack as="section" gap="tight">
              <Heading level={4} variant="label">
                {BOT_WORK_COPY.related}
              </Heading>
              <div
                className="flex flex-col"
                data-testid={`${testIdPrefix}-related`}
              >
                {item.origin !== null ? (
                  <ListRow
                    size="sm"
                    icon={<ChatIcon size={16} aria-hidden="true" />}
                    trailing={
                      originLabel === null ? undefined : (
                        <span className={REPLAY_BLOCK_CLASS}>
                          {originLabel}
                        </span>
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
                    // A file link shows its path as text: there is no route
                    // yet that opens a path in the Bot's home folder.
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
                      trailing={linkDescription(link)}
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
        </Stack>
      </div>
      {actions !== undefined && open ? (
        <Surface
          variant="section"
          boundary="top"
          gap="tight"
          direction="column"
          padding="compact-toolbar"
          className="shrink-0"
        >
          <div className="flex items-center gap-2">
            {item.status === 'paused' ? (
              <Button
                variant="outline"
                size="sm"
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
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={(): void => {
                  void actions.setStatus(item, 'paused');
                }}
                data-testid={`${testIdPrefix}-pause`}
              >
                {BOT_WORK_COPY.pause}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={(): void => {
                void actions.setStatus(item, 'done');
              }}
              data-testid={`${testIdPrefix}-mark-done`}
            >
              {BOT_WORK_COPY.markDone}
            </Button>
          </div>
          {problem !== null ? (
            <p role="status" className="text-s fg-warning">
              {problem}
            </p>
          ) : null}
        </Surface>
      ) : problem !== null ? (
        <p role="status" className="px-3 py-2 text-s fg-warning">
          {problem}
        </p>
      ) : null}
      {confirmDelete && actions !== undefined ? (
        <ConfirmDialog
          title={BOT_WORK_COPY.deleteTitle}
          message={BOT_WORK_COPY.deleteMessage}
          confirmLabel={BOT_WORK_COPY.delete}
          destructive
          busy={busy}
          onConfirm={(): void => {
            setConfirmDelete(false);
            void actions.delete(item);
          }}
          onCancel={(): void => setConfirmDelete(false)}
          dataTestId={`${testIdPrefix}-delete-confirm`}
        />
      ) : null}
    </div>
  );
}
