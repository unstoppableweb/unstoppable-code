import type {
  ChatRuntimeState,
  ChatStateChange,
  ChatTabMetadataPatch,
} from '@canopy/desktop-shared/types';
import type {
  DaemonChatCommit,
  DaemonChatScope,
} from '../canopy-runtime/daemon-chat-commits';

export type DaemonChatStatusChange = 'changed' | 'unclear' | 'unchanged';

const STATUS_FIELDS: ReadonlySet<string> = new Set<keyof ChatTabMetadataPatch>([
  'autoArchive',
  'customTitle',
  'description',
  'pendingPlanExit',
  'providerType',
  'scheduledSendDraft',
  'title',
  'trackedPlanReviewStatus',
  'unread',
  'unreadMarkedManually',
]);

const MESSAGE_CHANGES: ReadonlySet<ChatStateChange['type']> = new Set<
  ChatStateChange['type']
>([
  'message.removed',
  'message.upserted',
  'messages.omitted',
  'messages.replaced',
]);

function runtimeKey(runtime: ChatRuntimeState): string {
  return JSON.stringify({ ...runtime, lastActivityAt: undefined });
}

export interface DaemonChatStatusChanges {
  weigh(commit: DaemonChatCommit): DaemonChatStatusChange;
  forget(scope: DaemonChatScope): void;
}

export function createDaemonChatStatusChanges(): DaemonChatStatusChanges {
  const scopes = new Map<string, Map<string, string>>();
  const keyOf = ({ workspaceId, worktreeId }: DaemonChatScope): string =>
    JSON.stringify([workspaceId, worktreeId]);

  return {
    weigh: (commit): DaemonChatStatusChange => {
      const key = keyOf(commit);
      const runtimes = scopes.get(key) ?? new Map<string, string>();
      scopes.set(key, runtimes);
      const { changes } = commit.event;
      const written = new Set(
        changes.flatMap((change) =>
          MESSAGE_CHANGES.has(change.type) && 'chatId' in change
            ? [change.chatId]
            : [],
        ),
      );
      const weighOne = (change: ChatStateChange): DaemonChatStatusChange => {
        switch (change.type) {
          case 'message.removed':
          case 'message.upserted':
          case 'messages.omitted':
          case 'messages.replaced':
          case 'transcript.updated':
          case 'chat.initiated':
            return 'unchanged';
          case 'delegation.card_state_updated':
            return 'unclear';
          case 'runtime.patched': {
            const next = runtimeKey(change.runtime);
            const known = runtimes.get(change.chatId) === next;
            runtimes.set(change.chatId, next);
            return known && written.has(change.chatId) ? 'unclear' : 'changed';
          }
          case 'tab.metadata_patched': {
            const fields = Object.keys(change.patch);
            return fields.length === 0 ||
              fields.some((field) => STATUS_FIELDS.has(field))
              ? 'changed'
              : 'unclear';
          }
          case 'tab.removed':
            runtimes.delete(change.tabId);
            return 'changed';
          default:
            return 'changed';
        }
      };
      const weighed = new Set(changes.map(weighOne));
      return weighed.has('changed')
        ? 'changed'
        : weighed.has('unclear')
          ? 'unclear'
          : 'unchanged';
    },
    forget: (scope): void => {
      scopes.delete(keyOf(scope));
    },
  };
}
