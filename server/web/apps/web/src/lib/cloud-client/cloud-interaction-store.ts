import type { RemoteControlAskUserQuestionAnswer } from '@canopy/protocol/remote-control/shell';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  CONVERSATION_STREAM_CONNECTING,
  CONVERSATION_STREAM_OPEN,
} from '@/lib/cloud-client/transport/conversation-v2-transport-contract';
import type {
  CloudChatInteraction,
  CloudChatInteractionList,
  CloudInteractionAnswer,
} from '@/lib/cloud/agent-interaction-wire';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  readInteractionsOverWebCore,
  respondToInteractionOverWebCore,
  submitSecretsOverWebCore,
  type WebCoreChatTarget,
} from '@/components/chat/web-core-requests';
import {
  secretSubmitOutcome,
  type SecretSubmitOutcome,
} from '@/lib/cloud-client/secret-submit-outcome';

export interface CloudInteractionSend {
  readonly answer: CloudInteractionAnswer;
  readonly state: 'sending' | 'failed' | 'rejected';
  readonly key: string;
}

export interface CloudSecretSend {
  readonly action: 'provide' | 'decline';
  readonly state: 'sending' | 'failed' | 'rejected';
  readonly message?: string;
}

export interface CloudSecretSubmission {
  readonly action: 'provide' | 'decline';
  readonly values?: Readonly<Record<string, string>>;
}

export interface CloudChatInteractionState extends CloudChatInteractionList {
  readonly sends: Readonly<Record<string, CloudInteractionSend>>;
  readonly secretSends: Readonly<Record<string, CloudSecretSend>>;
  readonly alreadyAnswered: boolean;
  readonly hidden: readonly string[];
}

export interface CloudChatActivity {
  readonly running: boolean;
  readonly attached: boolean;
}

export interface CloudInteractionStore {
  readonly get: (chatId: string) => CloudChatInteractionState | null;
  readonly activity: (chatId: string) => CloudChatActivity;
  readonly stale: (chatId: string) => boolean;
  readonly observe: (chatId: string, activity: CloudChatActivity) => void;
  readonly refresh: (chatId: string) => Promise<void>;
  readonly requestRefresh: (chatId: string) => void;
  readonly onStreamEvent: (
    chatId: string,
    event: string,
    payload: unknown,
  ) => void;
  readonly respond: (
    chatId: string,
    interactionId: string,
    answer: CloudInteractionAnswer,
  ) => Promise<void>;
  readonly submitSecrets: (
    chatId: string,
    interactionId: string,
    submission: CloudSecretSubmission,
  ) => Promise<void>;
  readonly clearAlreadyAnswered: (chatId: string) => void;
  readonly hideForStop: (chatId: string) => () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly reset: () => void;
  readonly epoch: () => number;
  readonly connectWebCore: (
    webCore: () => WebCoreConnection | null,
    targetOf: (chatId: string) => WebCoreChatTarget | null,
  ) => () => void;
}

const IDLE: CloudChatActivity = { running: false, attached: false };

type Fetch = (
  path: string,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;

function interactionsPath(chatId: string): string {
  return `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}/interactions`;
}

export function createCloudInteractionStore(
  fetchBackend: Fetch = fetchBackendUrl,
): CloudInteractionStore {
  let byChat = new Map<string, CloudChatInteractionState>();
  let webCore: () => WebCoreConnection | null = () => null;
  let targetOf: (chatId: string) => WebCoreChatTarget | null = () => null;
  const waitingOnline = new Map<string, () => void>();
  const rereadOnline = (
    connection: WebCoreConnection,
    chatId: string,
  ): void => {
    if (waitingOnline.has(chatId)) return;
    const stop = connection.subscribe(() => {
      if (connection.getSnapshot().state !== 'online') return;
      waitingOnline.get(chatId)?.();
      store.requestRefresh(chatId);
    });
    waitingOnline.set(chatId, () => {
      stop();
      waitingOnline.delete(chatId);
    });
  };
  const served = (
    chatId: string,
  ): readonly [WebCoreConnection, WebCoreChatTarget] | null => {
    const connection = webCore();
    const target = connection === null ? null : targetOf(chatId);
    return connection === null || target === null ? null : [connection, target];
  };
  let activityByChat = new Map<string, CloudChatActivity>();
  const generation = new Map<string, number>();
  let epoch = 0;
  const requested = new Map<string, boolean>();
  const reconnecting = new Set<string>();
  const readFailed = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const mark = (set: Set<string>, chatId: string, on: boolean): void => {
    if (set.has(chatId) === on) return;
    if (on) set.add(chatId);
    else set.delete(chatId);
    notify();
  };
  const update = (
    chatId: string,
    change: (current: CloudChatInteractionState) => CloudChatInteractionState,
  ): void => {
    const current = byChat.get(chatId) ?? {
      interactions: [],
      canAnswerQuestions: false,
      canApprove: false,
      sends: {},
      secretSends: {},
      alreadyAnswered: false,
      hidden: [],
    };
    byChat = new Map(byChat).set(chatId, change(current));
    notify();
  };
  const bump = (chatId: string): number => {
    const next = (generation.get(chatId) ?? 0) + 1;
    generation.set(chatId, next);
    return next;
  };
  const withoutSend = (
    sends: Readonly<Record<string, CloudInteractionSend>>,
    interactionId: string,
  ): Record<string, CloudInteractionSend> => {
    const next = { ...sends };
    delete next[interactionId];
    return next;
  };

  const store: CloudInteractionStore = {
    get: (chatId) => byChat.get(chatId) ?? null,
    activity: (chatId) => activityByChat.get(chatId) ?? IDLE,
    stale: (chatId) => reconnecting.has(chatId) || readFailed.has(chatId),
    observe(chatId, activity) {
      const current = activityByChat.get(chatId) ?? IDLE;
      if (
        current.running === activity.running &&
        current.attached === activity.attached
      )
        return;
      activityByChat = new Map(activityByChat).set(chatId, activity);
      notify();
    },
    async refresh(chatId) {
      const startedEpoch = epoch;
      const started = bump(chatId);
      const isLatest = (): boolean =>
        epoch === startedEpoch && generation.get(chatId) === started;
      let list: CloudChatInteractionList;
      const over = served(chatId);
      try {
        const answered =
          over === null
            ? undefined
            : await readInteractionsOverWebCore(...over);
        if (answered !== undefined) list = answered;
        else {
          const response = await fetchBackend(interactionsPath(chatId));
          if (!response.ok)
            throw new Error(`Interaction read failed with ${response.status}`);
          list = await response.json();
        }
      } catch (error) {
        if (isLatest()) mark(readFailed, chatId, true);
        if (over !== null && over[0].getSnapshot().state !== 'online')
          rereadOnline(over[0], chatId);
        throw error;
      }
      if (!isLatest()) return;
      mark(readFailed, chatId, false);
      const live = new Set(list.interactions.map((item) => item.id));
      update(chatId, (current) => ({
        ...current,
        interactions: list.interactions,
        canAnswerQuestions: list.canAnswerQuestions,
        canApprove: list.canApprove,
        sends: Object.fromEntries(
          Object.entries(current.sends).filter(([id]) => live.has(id)),
        ),
        secretSends: Object.fromEntries(
          Object.entries(current.secretSends).filter(([id]) => live.has(id)),
        ),
        hidden: current.hidden.filter((id) => live.has(id)),
      }));
    },
    requestRefresh(chatId) {
      if (requested.has(chatId)) {
        requested.set(chatId, true);
        return;
      }
      requested.set(chatId, false);
      const startedEpoch = epoch;
      void store
        .refresh(chatId)
        .catch(() => undefined)
        .then(() => {
          if (epoch !== startedEpoch) return;
          const again = requested.get(chatId) === true;
          requested.delete(chatId);
          if (again) store.requestRefresh(chatId);
        });
    },
    onStreamEvent(chatId, event, payload) {
      if (
        event === CONVERSATION_STREAM_CONNECTING ||
        event === CONVERSATION_STREAM_OPEN
      ) {
        mark(reconnecting, chatId, event === CONVERSATION_STREAM_CONNECTING);
        if (event === CONVERSATION_STREAM_OPEN) store.requestRefresh(chatId);
        return;
      }
      if (
        event !== 'interaction.requested' &&
        event !== 'approval.requested' &&
        event !== 'interaction.resolved'
      )
        return;
      const settledId =
        event === 'interaction.resolved' &&
        typeof payload === 'object' &&
        payload !== null
          ? Reflect.get(payload, 'interactionId')
          : undefined;
      if (typeof settledId === 'string') {
        bump(chatId);
        if (byChat.get(chatId)?.interactions.some(({ id }) => id === settledId))
          update(chatId, (current) => ({
            ...current,
            interactions: current.interactions.filter(
              ({ id }) => id !== settledId,
            ),
            sends: withoutSend(current.sends, settledId),
          }));
      }
      store.requestRefresh(chatId);
    },
    async respond(chatId, interactionId, answer) {
      const earlier = byChat.get(chatId)?.sends[interactionId];
      if (earlier?.state === 'sending') return;
      if (
        earlier?.state === 'failed' &&
        JSON.stringify(earlier.answer) !== JSON.stringify(answer)
      )
        return;
      const sent = answer;
      const key =
        earlier?.state === 'failed' ? earlier.key : crypto.randomUUID();
      const startedEpoch = epoch;
      bump(chatId);
      update(chatId, (current) => ({
        ...current,
        sends: {
          ...current.sends,
          [interactionId]: { answer: sent, state: 'sending', key },
        },
        alreadyAnswered: false,
      }));
      let status: number;
      const over = served(chatId);
      try {
        status =
          over === null
            ? (
                await fetchBackend(
                  `${interactionsPath(chatId)}/${encodeURIComponent(interactionId)}/respond`,
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(sent),
                  },
                )
              ).status
            : await respondToInteractionOverWebCore(
                ...over,
                interactionId,
                sent,
                key,
              );
      } catch {
        status = 0;
      }
      if (epoch !== startedEpoch) return;
      const settled = status >= 200 && status < 300;
      const gone = status === 409 || status === 404;
      if (settled || gone) bump(chatId);
      update(chatId, (current) =>
        settled || gone
          ? {
              ...current,
              interactions: current.interactions.filter(
                (item: CloudChatInteraction) => item.id !== interactionId,
              ),
              sends: withoutSend(current.sends, interactionId),
              alreadyAnswered: status === 409,
            }
          : {
              ...current,
              sends: {
                ...current.sends,
                [interactionId]: {
                  answer: sent,
                  state: status >= 400 && status < 500 ? 'rejected' : 'failed',
                  key,
                },
              },
            },
      );
      if (settled || gone) await store.refresh(chatId).catch(() => undefined);
    },
    async submitSecrets(chatId, interactionId, submission) {
      if (byChat.get(chatId)?.secretSends[interactionId]?.state === 'sending')
        return;
      const startedEpoch = epoch;
      bump(chatId);
      update(chatId, (current) => ({
        ...current,
        secretSends: {
          ...current.secretSends,
          [interactionId]: { action: submission.action, state: 'sending' },
        },
        alreadyAnswered: false,
      }));
      const body = {
        submissionId: crypto.randomUUID(),
        action: submission.action,
        ...(submission.action === 'provide' && submission.values !== undefined
          ? { values: submission.values }
          : {}),
      };
      let outcome: SecretSubmitOutcome;
      const over = served(chatId);
      try {
        outcome =
          over === null
            ? await secretSubmitOutcome(
                await fetchBackend(
                  `${interactionsPath(chatId)}/${encodeURIComponent(interactionId)}/secrets`,
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                  },
                ),
              )
            : await submitSecretsOverWebCore(...over, interactionId, body);
      } catch {
        outcome = { status: 0 };
      }
      if (epoch !== startedEpoch) return;
      const { status } = outcome;
      const settled = status >= 200 && status < 300;
      const gone = status === 409 || status === 404;
      if (settled || gone) bump(chatId);
      update(chatId, (current) => {
        const secretSends = { ...current.secretSends };
        delete secretSends[interactionId];
        return settled || gone
          ? {
              ...current,
              interactions: current.interactions.filter(
                (item: CloudChatInteraction) => item.id !== interactionId,
              ),
              secretSends,
              alreadyAnswered: status === 409,
            }
          : {
              ...current,
              secretSends: {
                ...secretSends,
                [interactionId]: {
                  action: submission.action,
                  state: status >= 400 && status < 500 ? 'rejected' : 'failed',
                  ...(outcome.message === undefined
                    ? {}
                    : { message: outcome.message }),
                },
              },
            };
      });
      if (settled || gone) await store.refresh(chatId).catch(() => undefined);
    },
    clearAlreadyAnswered(chatId) {
      if (!byChat.get(chatId)?.alreadyAnswered) return;
      update(chatId, (current) => ({ ...current, alreadyAnswered: false }));
    },
    epoch: () => epoch,
    connectWebCore(nextWebCore, nextTargetOf) {
      webCore = nextWebCore;
      targetOf = nextTargetOf;
      return () => {
        if (webCore !== nextWebCore) return;
        webCore = () => null;
        targetOf = () => null;
      };
    },
    hideForStop(chatId) {
      const startedEpoch = epoch;
      const alreadyHidden = new Set(store.get(chatId)?.hidden);
      const ids = (store.get(chatId)?.interactions ?? [])
        .map((item) => item.id)
        .filter((id) => !alreadyHidden.has(id));
      if (ids.length > 0)
        update(chatId, (current) => ({
          ...current,
          hidden: [...current.hidden, ...ids],
        }));
      return () => {
        if (epoch !== startedEpoch || ids.length === 0) return;
        update(chatId, (current) => ({
          ...current,
          hidden: current.hidden.filter((id) => !ids.includes(id)),
        }));
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      epoch += 1;
      for (const stop of [...waitingOnline.values()]) stop();
      byChat = new Map();
      generation.clear();
      requested.clear();
      reconnecting.clear();
      readFailed.clear();
      notify();
    },
  };
  return store;
}

export const cloudInteractionStore: CloudInteractionStore =
  createCloudInteractionStore();

export function questionAnswerOf(
  questions: readonly { readonly id?: string; readonly question: string }[],
  answers: readonly RemoteControlAskUserQuestionAnswer[],
): CloudInteractionAnswer {
  return {
    kind: 'answer',
    answers: answers.map((answer) => ({
      questionId:
        answer.questionId ??
        questions.find((question) => question.question === answer.question)
          ?.id ??
        '',
      question: answer.question,
      selectedOptions: answer.selectedOptions,
      ...(answer.freeformText === undefined
        ? {}
        : { freeformText: answer.freeformText }),
    })),
  };
}
