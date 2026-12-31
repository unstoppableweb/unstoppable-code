'use client';

import { Surface } from '@canopy/ui-shared/components';
import type { ReactNode } from 'react';
import {
  Button,
  ChatTab,
  Count,
  ModelProviderIcon,
  ThinkingSpinner,
} from '@canopy/ui-shared/components';
import { ChatIcon, PlusIcon } from '@canopy/ui-shared/icons';
import { CHAT_UNIT_LABEL_PLURAL, chatTabLabel } from '@canopy/protocol';
import type { RemoteControlChatSummaryEntity } from '../remote-control-types';

const PROVIDER_MARK_TYPES: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'ollama',
]);

interface ChatTabBarProps {
  summaries: RemoteControlChatSummaryEntity[];
  selectedChatId: string | null;
  onSelect: (chatId: string | null) => void;
  onCreateNew?: () => void;
  createDisabled?: boolean;
  onCloseChat?: (chatId: string) => void;
  fallbackTitle?: string;
  streamingChatIds?: ReadonlySet<string>;
  unreadChatIds?: ReadonlySet<string>;
  watcherCountsByChatId?: ReadonlyMap<string, number>;
  trailing?: ReactNode;
}

export function ChatTabBar({
  summaries,
  selectedChatId,
  onSelect,
  onCreateNew,
  createDisabled = false,
  onCloseChat,
  fallbackTitle = 'New chat',
  streamingChatIds,
  unreadChatIds,
  watcherCountsByChatId,
  trailing,
}: ChatTabBarProps): ReactNode {
  return (
    <Surface
      variant="quiet-panel"
      boundary="bottom"
      className="flex items-center"
    >
      <div
        role={summaries.length === 0 ? undefined : 'tablist'}
        aria-label={summaries.length === 0 ? undefined : CHAT_UNIT_LABEL_PLURAL}
        className="flex min-w-0 flex-1 overflow-x-auto"
      >
        {summaries.length === 0 ? (
          <ChatTab
            label={fallbackTitle}
            staticPlaceholder
            active
            leading={
              <ChatIcon
                size="sm"
                aria-hidden
                className="shrink-0 fg-secondary"
              />
            }
          />
        ) : (
          summaries.map((summary) => {
            const isActive = summary.chatId === selectedChatId;
            const isStreaming = streamingChatIds?.has(summary.chatId) === true;
            const isUnread = unreadChatIds?.has(summary.chatId) === true;
            const watcherCount =
              watcherCountsByChatId?.get(summary.chatId) ?? 0;
            const leading = isStreaming ? (
              <ThinkingSpinner tone="accent" className="shrink-0" />
            ) : summary.providerType !== undefined &&
              PROVIDER_MARK_TYPES.has(summary.providerType) ? (
              <ModelProviderIcon
                provider={summary.providerType}
                size="xs"
                aria-hidden
                className={`shrink-0 ${isUnread ? 'fg-warning' : 'fg-secondary'}`}
              />
            ) : (
              <ChatIcon
                size="sm"
                aria-hidden
                className={`shrink-0 ${isUnread ? 'fg-warning' : 'fg-secondary'}`}
              />
            );
            return (
              <ChatTab
                key={summary.chatId}
                label={chatTabLabel(summary)}
                active={isActive}
                busy={isStreaming}
                unread={isUnread}
                onSelect={() => onSelect(summary.chatId)}
                onClose={
                  onCloseChat && !isStreaming
                    ? () => onCloseChat(summary.chatId)
                    : undefined
                }
                leading={leading}
                trailing={
                  watcherCount > 0 ? (
                    <span
                      className="inline-flex shrink-0 text-2xs"
                      title={`${watcherCount} armed watcher${watcherCount === 1 ? '' : 's'}`}
                      data-testid="remote-control-chat-tab-watcher-badge"
                    >
                      <Count value={watcherCount} />
                    </span>
                  ) : undefined
                }
                tooltip={chatTabLabel(summary)}
                dataTestId="remote-control-chat-tab"
                dataChatId={summary.chatId}
              />
            );
          })
        )}
      </div>
      {trailing === undefined || trailing === null ? null : (
        <div className="flex shrink-0 items-center px-1">{trailing}</div>
      )}
      {onCreateNew ? (
        <div className="px-1 empty:hidden">
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            onClick={onCreateNew}
            disabled={createDisabled}
            aria-label="New chat tab"
            data-testid="remote-control-chat-new"
          >
            <PlusIcon size="sm" />
          </Button>
        </div>
      ) : null}
    </Surface>
  );
}
