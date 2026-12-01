import type {
  ChatCoreMutation,
  ChatRuntimeState,
  ChatStateChange,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { isInternalChatRequest } from '@canopy/desktop-shared/lib/internal-chat-row';
import { toArchivedChatSummary } from '../lib/chat-archives';
import { isVisibleOutputRow } from './chat-markers';
import type { CanonicalChatState } from './chat-state-reducer';

type ChatStateProjectionOptions =
  | number
  | {
      now?: number;
      snapshot?: Pick<CanonicalChatState, 'runtimeByChatId'> &
        Partial<Pick<CanonicalChatState, 'tabsFile'>>;
      /** Chats the commit raised; others get no marker-only patch. */
      markerRaisedChatIds?: readonly string[];
    };

/** Project private queue rows out of runtime state sent to outward consumers. */
export function projectChatRuntime(
  runtime: ChatRuntimeState,
): ChatRuntimeState {
  const internalQueuedMessageIds = new Set(
    (runtime.queuedMessages ?? [])
      .filter((message) => isInternalChatRequest(message.request))
      .map((message) => message.id),
  );

  return {
    ...runtime,
    queuedMessageIds: runtime.queuedMessageIds.filter(
      (id) => !internalQueuedMessageIds.has(id),
    ),
    ...(runtime.queuedMessages === undefined
      ? {}
      : {
          queuedMessages: runtime.queuedMessages.filter(
            (message) => !isInternalChatRequest(message.request),
          ),
        }),
  };
}

export function projectChatStateChanges(
  mutations: readonly ChatCoreMutation[],
  options: ChatStateProjectionOptions = {},
): ChatStateChange[] {
  const now =
    typeof options === 'number' ? options : (options.now ?? Date.now());
  const runtimeByChatId =
    typeof options === 'number' ? undefined : options.snapshot?.runtimeByChatId;

  const raisedIds =
    typeof options === 'number' ? undefined : options.markerRaisedChatIds;
  const markerRaised = raisedIds === undefined ? undefined : new Set(raisedIds);

  const snapshotTab = (chatId: string): PersistedChatTab | undefined =>
    typeof options === 'number'
      ? undefined
      : options.snapshot?.tabsFile?.tabs.find(
          (candidate) => candidate.id === chatId,
        );
  // The reducer raises a chat's marker revision (CAN-7866) beyond what the
  // mutation names, so every push carries the committed one: other windows
  // and controllers acknowledge with it.
  const withMarkerRevision = (change: ChatStateChange): ChatStateChange[] => {
    const chatId =
      change.type === 'tab.upserted'
        ? change.tab.id
        : change.type === 'tab.metadata_patched'
          ? change.tabId
          : change.type === 'pending_question.upserted'
            ? change.question.chatId
            : // Only a visible assistant row raises the marker.
              change.type === 'message.upserted' &&
                change.message.role === 'assistant' &&
                change.message.hidden !== true
              ? change.chatId
              : // So does one a transcript replacement commits.
                change.type === 'messages.replaced' &&
                  change.messages.some(isVisibleOutputRow)
                ? change.chatId
                : // A turn's end raises it where the runtime records the end.
                  change.type === 'runtime.patched' &&
                    (change.runtime.turn?.endedTurnIds.length ?? 0) > 0
                  ? change.chatId
                  : undefined;
    const markerRevision =
      chatId === undefined ? undefined : snapshotTab(chatId)?.markerRevision;
    if (markerRevision === undefined) return [change];
    if (change.type === 'tab.upserted')
      return change.tab.markerRevision === markerRevision
        ? [change]
        : [{ ...change, tab: { ...change.tab, markerRevision } }];
    if (change.type === 'tab.metadata_patched')
      return change.patch.markerRevision === markerRevision
        ? [change]
        : [{ ...change, patch: { ...change.patch, markerRevision } }];
    // With the commit's raised chats known, they get the patch below.
    return chatId === undefined || markerRaised !== undefined
      ? [change]
      : [
          change,
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: { markerRevision },
          },
        ];
  };

  const projectChange = (mutation: ChatCoreMutation): ChatStateChange => {
    switch (mutation.type) {
      case 'tab.created': {
        const tab =
          typeof options === 'number'
            ? undefined
            : options.snapshot?.tabsFile?.tabs.find(
                (candidate) => candidate.id === mutation.tab.id,
              );
        return {
          type: 'tab.upserted',
          tab:
            tab &&
            tab.trackedPlanImplementation !==
              mutation.tab.trackedPlanImplementation
              ? {
                  ...mutation.tab,
                  trackedPlanImplementation: tab.trackedPlanImplementation,
                }
              : mutation.tab,
        };
      }
      case 'tab.metadata_patched': {
        const tab =
          typeof options === 'number'
            ? undefined
            : options.snapshot?.tabsFile?.tabs.find(
                (candidate) => candidate.id === mutation.tabId,
              );
        return tab &&
          ('trackedPlanImplementation' in mutation.patch ||
            'trackedPlanId' in mutation.patch ||
            'turnEnds' in mutation.patch)
          ? {
              ...mutation,
              patch: {
                ...mutation.patch,
                trackedPlanImplementation:
                  tab.trackedPlanImplementation ?? null,
              },
            }
          : mutation;
      }
      case 'tab.removed':
        return mutation;
      case 'tab.order_changed':
        return mutation;
      case 'tab.active_changed':
        return mutation;
      case 'message.upserted':
        return mutation;
      case 'message.removed':
        return mutation;
      case 'messages.replaced':
        return mutation;
      case 'pending_question.upserted':
        return mutation;
      case 'pending_question.removed':
        return mutation;
      case 'runtime.patched':
        return {
          ...mutation,
          runtime: projectChatRuntime(
            runtimeByChatId?.[mutation.chatId] ?? mutation.runtime,
          ),
        };
      case 'archive.upserted':
        return {
          type: 'archive.upserted',
          archive: toArchivedChatSummary(mutation.entry, now),
        };
      case 'archive.removed':
        return mutation;
      case 'archive.read_state_changed':
        return mutation;
    }
  };

  const changes = mutations.flatMap((mutation): ChatStateChange[] =>
    withMarkerRevision(projectChange(mutation)),
  );
  // Each chat the commit raised gets its revision once, whichever mutation
  // raised it; a tab change that already carries it needs no patch.
  for (const chatId of markerRaised ?? []) {
    const markerRevision = snapshotTab(chatId)?.markerRevision;
    if (
      markerRevision === undefined ||
      changes.some((change) =>
        change.type === 'tab.upserted'
          ? change.tab.id === chatId &&
            change.tab.markerRevision === markerRevision
          : change.type === 'tab.metadata_patched' &&
            change.tabId === chatId &&
            change.patch.markerRevision === markerRevision,
      )
    )
      continue;
    changes.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { markerRevision },
    });
  }
  return changes;
}
