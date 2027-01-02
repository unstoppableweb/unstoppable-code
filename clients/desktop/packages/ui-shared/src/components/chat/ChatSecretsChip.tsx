'use client';

import { useId, useRef, useState, type JSX } from 'react';
import { ChevronDownIcon, KeyIcon } from '../../icons/AppIcons';
import { formatRelativeTime } from '../../lib/format-relative-time';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { Chip } from '../../primitives/Chip';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { Popover } from '../../primitives/Popover';

export interface ChatSecretsChipItem {
  readonly name: string;
  readonly scope?: 'chat' | 'project';
  readonly lastUsedAt: string | null;
}

export type ChatSecretsAmbient =
  | 'live'
  | 'next-message'
  | 'restart'
  | 'restart-pending'
  | 'off'
  | 'none';

export function chatSecretsAmbientLine(
  ambient: ChatSecretsAmbient,
  agentName: string,
): string {
  switch (ambient) {
    case 'live':
      return "In Full access, the agent's commands can print these.";
    case 'next-message':
      return `${agentName}'s own commands get these from your next message.`;
    case 'restart':
      return `${agentName} started before some of these. Restart to apply them to its own commands.`;
    case 'restart-pending':
      return `${agentName} restarts when it's idle, or at your next message.`;
    case 'off':
    case 'none':
      return 'Hidden from the agent and command output.';
  }
}

export interface ChatSecretsChipProps {
  readonly secrets: readonly ChatSecretsChipItem[];
  readonly revoking?: ReadonlySet<string>;
  readonly errorMessage?: string;
  readonly onRevoke: (name: string) => void;
  readonly onOpen?: () => void;
  readonly now?: number;
  readonly ambient?: ChatSecretsAmbient;
  readonly agentName?: string;
  readonly onRestart?: () => void;
  readonly placement?: 'bottom-right' | 'top-right';
}

function usage(item: ChatSecretsChipItem, now: number | undefined): string {
  const scope = item.scope === 'project' ? 'Project' : 'Chat';
  return item.lastUsedAt === null
    ? `${scope} · not used yet`
    : `${scope} · used ${formatRelativeTime(item.lastUsedAt, now)}`;
}

export function ChatSecretsChip({
  secrets,
  revoking,
  errorMessage,
  onRevoke,
  onOpen,
  now,
  ambient = 'none',
  agentName = 'The agent',
  onRestart,
  placement = 'bottom-right',
}: ChatSecretsChipProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const rowId = useId();
  if (secrets.length === 0 && !open) return null;
  const count = secrets.length === 1 ? '1 secret' : `${secrets.length} secrets`;
  const label =
    ambient === 'next-message' && secrets.length > 0
      ? `${count} · from your next message`
      : count;
  return (
    <>
      <span
        ref={anchorRef}
        className="inline-flex"
        data-testid="chat-secrets"
        data-ambient={ambient}
      >
        <Chip
          icon={KeyIcon}
          selected={open}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={(): void => {
            if (!open) onOpen?.();
            setOpen(!open);
          }}
          actionTestId="chat-secrets-chip"
        >
          <span className="inline-flex items-center gap-1">
            {label}
            <ChevronDownIcon size={12} />
          </span>
        </Chip>
      </span>
      <Popover
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement={placement}
        width="lg"
        aria-label="Secrets"
        data-testid="chat-secrets-popover"
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-start gap-2">
            <div
              className="min-w-0 flex-1 text-xs text-pretty fg-tertiary"
              data-testid="chat-secrets-ambient"
            >
              {chatSecretsAmbientLine(ambient, agentName)}
            </div>
            {ambient === 'restart' && onRestart ? (
              <Button
                type="button"
                size="compact"
                variant="secondary"
                onClick={onRestart}
                data-testid="chat-secrets-restart"
              >
                Restart to apply
              </Button>
            ) : null}
          </div>
          {secrets.length === 0 ? (
            <div className="text-s fg-secondary">No secrets.</div>
          ) : (
            <ul className="flex flex-col gap-1">
              {secrets.map((item, index) => (
                <li
                  key={item.name}
                  className="flex items-center gap-2"
                  data-testid="chat-secrets-row"
                >
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span
                      id={`${rowId}-name-${index}`}
                      className={`${REPLAY_BLOCK_CLASS} truncate font-mono text-s fg-primary`}
                    >
                      {item.name}
                    </span>
                    <span className="text-xs fg-tertiary">
                      {usage(item, now)}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    disabled={revoking?.has(item.name) === true}
                    id={`${rowId}-revoke-${index}`}
                    aria-labelledby={`${rowId}-revoke-${index} ${rowId}-name-${index}`}
                    onClick={(): void => onRevoke(item.name)}
                    data-testid="chat-secrets-revoke"
                  >
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {errorMessage !== undefined && (
            <Notice
              errorSource="chat-secrets-revoke"
              intent="destructive"
              data-testid="chat-secrets-error"
            >
              {errorMessage}
            </Notice>
          )}
        </div>
      </Popover>
    </>
  );
}

export function ChatSecretsRestartNotice({
  agentName,
  pending,
  onRestart,
}: {
  readonly agentName: string;
  readonly pending: boolean;
  readonly onRestart: () => void;
}): JSX.Element {
  return (
    <Notice
      intent="attention"
      icon={<KeyIcon size="sm" />}
      shape="composer"
      data-testid="chat-secrets-restart-notice"
      title={pending ? `${agentName} will restart` : 'New secrets'}
      actions={
        pending ? null : (
          <NoticeButton
            variant="primary"
            data-testid="chat-secrets-restart-notice-button"
            onClick={onRestart}
          >
            Restart to apply
          </NoticeButton>
        )
      }
    >
      {pending
        ? "When it's idle or at your next message, so its commands get the new secrets."
        : `${agentName}'s own commands get them after a restart. The conversation is kept.`}
    </Notice>
  );
}
