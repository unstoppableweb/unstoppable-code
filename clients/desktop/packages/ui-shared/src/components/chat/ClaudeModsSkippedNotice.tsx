import { Fragment, memo, type JSX, type ReactNode } from 'react';
import { marketplaceTitleCase } from '../../lib/plugin-display-name';
import { Notice } from '../../primitives/Notice';
import { NoticeList } from '../NoticeList';

export interface ClaudeModsSkippedMod {
  readonly pluginId: string;
  readonly reason: string;
}

export interface ClaudeModsSkippedNoticeItem extends ClaudeModsSkippedMod {
  readonly actions?: ReactNode;
}

export interface ClaudeModsSkippedNoticeProps {
  readonly mods: readonly ClaudeModsSkippedNoticeItem[];
  readonly dataTestId?: string;
}

type ClaudeModsSkippedReasonCopyKey =
  | 'not-admitted'
  | 'digest-changed'
  | 'kill-switch'
  | 'authority-unreadable'
  | 'install-list-unreadable'
  | 'unreadable';

export const CLAUDE_MODS_SKIPPED_COPY = {
  title: (count: number): string =>
    count === 1
      ? "1 Mod didn't load in this chat"
      : `${count} Mods didn't load in this chat`,
  message: 'Changes apply from your next message.',
  allowedTitle: (count: number): string =>
    count === 1 ? '1 Mod is allowed now' : `${count} Mods are allowed now`,
  allowedMessage: (count: number): string =>
    count === 1
      ? 'It was off earlier in this chat and loads with your next message.'
      : 'They were off earlier in this chat and load with your next message.',
  composerTitle: (count: number): string =>
    count === 1
      ? "1 Mod won't load in this chat"
      : `${count} Mods won't load in this chat`,
  composerMessage: 'Allowed Mods load from your next message.',
  composerAllowedMessage: (count: number): string =>
    count === 1
      ? 'It loads with your next message.'
      : 'They load with your next message.',
  openDetails: 'Open details',
  allowedNextMessage: 'Allowed. It loads with your next message.',
  reasons: {
    'not-admitted': 'Not allowed in Claude chats',
    'digest-changed': 'Changed since you allowed it',
    'kill-switch': 'Every Mod is turned off',
    'authority-unreadable': "This app couldn't read its Mod settings",
    'install-list-unreadable':
      "Claude's list of installed plugins couldn't be read",
    unreadable: "This app couldn't read the plugin",
  } satisfies Record<ClaudeModsSkippedReasonCopyKey, string>,
  sources: {
    'skills-dir': 'From your skills folder',
    synced: 'From your claude.ai account',
    'claude-session': 'Written by Claude in this chat',
  },
} as const;

const INLINE_ALLOW_MARKETPLACES: ReadonlySet<string> = new Set([
  'skills-dir',
  'synced',
  'claude-session',
]);

function splitPluginId(pluginId: string): {
  readonly name: string;
  readonly marketplace: string | null;
} {
  const at = pluginId.lastIndexOf('@');
  if (at <= 0) return { name: pluginId, marketplace: null };
  return { name: pluginId.slice(0, at), marketplace: pluginId.slice(at + 1) };
}

export function readClaudeModsSkippedMods(
  data: unknown,
): ClaudeModsSkippedMod[] {
  if (typeof data !== 'object' || data === null) return [];
  const mods: unknown = Reflect.get(data, 'mods');
  if (!Array.isArray(mods)) return [];
  const result: ClaudeModsSkippedMod[] = [];
  for (const entry of mods) {
    if (typeof entry !== 'object' || entry === null) continue;
    const pluginId: unknown = Reflect.get(entry, 'pluginId');
    const reason: unknown = Reflect.get(entry, 'reason');
    if (typeof pluginId !== 'string' || pluginId.trim() === '') continue;
    if (typeof reason !== 'string') continue;
    result.push({ pluginId, reason });
  }
  return result;
}

export function claudeModsSkippedPluginName(pluginId: string): string {
  const { name } = splitPluginId(pluginId);
  return marketplaceTitleCase(name) || name;
}

export function claudeModsSkippedSourceLabel(pluginId: string): string | null {
  const { marketplace } = splitPluginId(pluginId);
  if (marketplace === 'skills-dir') {
    return CLAUDE_MODS_SKIPPED_COPY.sources['skills-dir'];
  }
  if (marketplace === 'synced') return CLAUDE_MODS_SKIPPED_COPY.sources.synced;
  if (marketplace === 'claude-session') {
    return CLAUDE_MODS_SKIPPED_COPY.sources['claude-session'];
  }
  return null;
}

export function isClaudeModsInlineAllowPluginId(pluginId: string): boolean {
  const { marketplace } = splitPluginId(pluginId);
  return marketplace !== null && INLINE_ALLOW_MARKETPLACES.has(marketplace);
}

export function claudeModsSkippedReasonText(reason: string): string {
  const { reasons } = CLAUDE_MODS_SKIPPED_COPY;
  switch (reason) {
    case 'not-admitted':
      return reasons['not-admitted'];
    case 'digest-changed':
      return reasons['digest-changed'];
    case 'kill-switch':
      return reasons['kill-switch'];
    case 'authority-unreadable':
      return reasons['authority-unreadable'];
    case 'install-list-unreadable':
      return reasons['install-list-unreadable'];
    default:
      return reasons.unreadable;
  }
}

function Separator(): JSX.Element {
  return <span aria-hidden="true"> · </span>;
}

export interface ClaudeModsSkippedRowProps extends ClaudeModsSkippedNoticeItem {
  readonly detail?: ReactNode;
  readonly reasonText?: string | null;
}

export function ClaudeModsSkippedRow({
  pluginId,
  reason,
  actions,
  detail,
  reasonText,
}: ClaudeModsSkippedRowProps): JSX.Element {
  const source = claudeModsSkippedSourceLabel(pluginId);
  const shownReason =
    reasonText === undefined ? claudeModsSkippedReasonText(reason) : reasonText;
  return (
    <span
      role="listitem"
      data-testid="claude-mods-skipped-row"
      data-plugin-id={pluginId}
      className="flex min-w-0 flex-col gap-1 py-1"
    >
      <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 break-words text-pretty">
          <span className="font-medium fg-primary">
            {claudeModsSkippedPluginName(pluginId)}
          </span>
          {source !== null ? (
            <Fragment>
              <Separator />
              {source}
            </Fragment>
          ) : null}
          {shownReason !== null ? (
            <Fragment>
              <Separator />
              {shownReason}
            </Fragment>
          ) : null}
        </span>
        {actions ? (
          <span className="flex shrink-0 flex-wrap items-center gap-2">
            {actions}
          </span>
        ) : null}
      </span>
      {detail ? (
        <span className="block min-w-0 text-pretty">{detail}</span>
      ) : null}
    </span>
  );
}

export interface ClaudeModsSkippedNoticeFrameProps {
  readonly count: number;
  readonly children: ReactNode;
  readonly dataTestId?: string;
  readonly allowed?: boolean;
  readonly placement?: 'transcript' | 'composer';
  readonly onDismiss?: () => void;
}

export function ClaudeModsSkippedNoticeFrame({
  count,
  children,
  dataTestId = 'claude-mods-skipped-notice',
  allowed = false,
  placement = 'transcript',
  onDismiss,
}: ClaudeModsSkippedNoticeFrameProps): JSX.Element {
  const copy = CLAUDE_MODS_SKIPPED_COPY;
  const composer = placement === 'composer';
  const title = allowed
    ? copy.allowedTitle(count)
    : composer
      ? copy.composerTitle(count)
      : copy.title(count);
  const message = allowed
    ? composer
      ? copy.composerAllowedMessage(count)
      : copy.allowedMessage(count)
    : composer
      ? copy.composerMessage
      : copy.message;
  return (
    <Notice
      intent={allowed ? 'positive' : 'neutral'}
      role="none"
      data-testid={dataTestId}
      data-chat-notice=""
      title={title}
      {...(onDismiss ? { onDismiss } : {})}
    >
      {message}
      <NoticeList>{children}</NoticeList>
    </Notice>
  );
}

function ClaudeModsSkippedNoticeComponent({
  mods,
  dataTestId = 'claude-mods-skipped-notice',
}: ClaudeModsSkippedNoticeProps): JSX.Element | null {
  if (mods.length === 0) return null;
  return (
    <ClaudeModsSkippedNoticeFrame count={mods.length} dataTestId={dataTestId}>
      {mods.map((mod, index) => (
        <ClaudeModsSkippedRow
          key={`${mod.pluginId}:${index}`}
          pluginId={mod.pluginId}
          reason={mod.reason}
          {...(mod.actions !== undefined ? { actions: mod.actions } : {})}
        />
      ))}
    </ClaudeModsSkippedNoticeFrame>
  );
}

export const ClaudeModsSkippedNotice = memo(ClaudeModsSkippedNoticeComponent);
