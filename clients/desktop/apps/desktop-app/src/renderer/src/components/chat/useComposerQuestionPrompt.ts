import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type {
  RemoteControlAskUserQuestion,
  RemoteControlAskUserQuestionAnswer,
} from '@canopy/protocol/remote-control/shell';
import type { CanopyCapabilities } from '@canopy/app-core';
import { useChatSurfaceScope } from '@/stores/chat/surface-store';
import { useChatStore } from '@/stores/chatStore';
import { QuestionAnswerRefusedError } from '@/stores/chat/slices/questions';
import { PairedQuestionAnswerRefusedError } from '@/stores/chat/paired-computer';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import {
  useQuestionPrompt,
  type QuestionPromptState,
} from '@canopy/ui-shared/components/chat/useQuestionPrompt';

export interface ComposerPendingQuestion {
  readonly requestId: string;
  readonly questions: readonly RemoteControlAskUserQuestion[];
}

export interface ComposerQuestionDelivery {
  readonly answer: (
    requestId: string,
    answers: RemoteControlAskUserQuestionAnswer[],
  ) => Promise<unknown>;
  readonly dismiss: (requestId: string) => Promise<unknown>;
}

export interface ComposerQuestionPrompt {
  readonly prompt: QuestionPromptState;
  readonly busy: 'answer' | 'dismiss' | null;
  readonly errorKind: 'submit' | 'dismiss' | null;
  readonly errorReason: string | undefined;
  readonly disconnected: boolean;
  readonly plainTextQuestion: boolean;
  readonly readOnlyHint: string | undefined;
  readonly skip: () => void;
  readonly retry: () => void;
}

export function isPlainTextQuestionPrompt(
  projectId: string | undefined,
  requestId: string | undefined,
): boolean {
  return (
    (projectId !== undefined && isPairedComputerId(projectId)) ||
    (requestId !== undefined && isPairedComputerId(requestId))
  );
}

const NO_QUESTIONS: readonly RemoteControlAskUserQuestion[] = [];

export interface ComposerActiveQuestion {
  readonly pending: ComposerPendingQuestion | undefined;
  readonly delivery: ComposerQuestionDelivery | undefined;
}

export function selectComposerQuestion(
  appAdvisor: ComposerPendingQuestion | undefined,
  appAdvisorDelivery: ComposerQuestionDelivery,
  chat: ComposerPendingQuestion | undefined,
): ComposerActiveQuestion {
  return appAdvisor
    ? { pending: appAdvisor, delivery: appAdvisorDelivery }
    : { pending: chat, delivery: undefined };
}

interface FailedDelivery {
  readonly requestId: string;
  readonly kind: 'submit' | 'dismiss';
  readonly send: () => Promise<unknown>;
  readonly refusal?: string | undefined;
  readonly reason?: string | undefined;
  readonly secret?: boolean;
}

type Failures = ReadonlyMap<string, FailedDelivery>;

const MAX_SHARED_FAILURES = 32;
const NO_FAILURES: Failures = new Map();
const NO_LIVE_REQUESTS: ReadonlySet<string> = new Set();

function withFailure(
  known: Failures,
  requestId: string,
  failed: FailedDelivery | undefined,
): Failures {
  if (!failed && !known.has(requestId)) return known;
  const next = new Map(known);
  next.delete(requestId);
  if (failed) next.set(requestId, failed);
  return next;
}

let sharedFailures = NO_FAILURES;
const failureListeners = new Set<() => void>();

function shareFailure(requestId: string, failed?: FailedDelivery): void {
  const next = withFailure(sharedFailures, requestId, failed);
  if (next === sharedFailures) return;
  sharedFailures = new Map([...next].slice(-MAX_SHARED_FAILURES));
  failureListeners.forEach((listener) => listener());
}

function subscribeFailures(listener: () => void): () => void {
  failureListeners.add(listener);
  return (): void => {
    failureListeners.delete(listener);
  };
}

const readFailures = (): Failures => sharedFailures;

function useFailures(liveRequestIds: ReadonlySet<string>): {
  readonly failureOf: (requestId: string) => FailedDelivery | null;
  readonly noteFailure: (requestId: string, failed?: FailedDelivery) => void;
} {
  const shared = useSyncExternalStore(
    subscribeFailures,
    readFailures,
    readFailures,
  );
  const [own, setOwn] = useState(NO_FAILURES);
  const live = useRef(NO_LIVE_REQUESTS);
  useEffect(() => {
    live.current = liveRequestIds;
    setOwn((previous) => {
      const kept = [...previous].filter(([id]) => liveRequestIds.has(id));
      return kept.length === previous.size ? previous : new Map(kept);
    });
    return (): void => {
      live.current = NO_LIVE_REQUESTS;
    };
  }, [liveRequestIds]);

  const noteFailure = useCallback(
    (requestId: string, failed?: FailedDelivery): void => {
      const endsWithPrompt =
        failed?.secret === true || failed?.refusal !== undefined;
      const kept =
        endsWithPrompt && live.current.has(requestId) ? failed : undefined;
      shareFailure(requestId, endsWithPrompt ? undefined : failed);
      setOwn((previous) => withFailure(previous, requestId, kept));
    },
    [],
  );
  return {
    failureOf: (requestId) =>
      own.get(requestId) ?? shared.get(requestId) ?? null,
    noteFailure,
  };
}

const ANSWER_ELSEWHERE_HINT = 'Answer on the paired computer.';

export function useComposerQuestionPrompt(
  pending: ComposerPendingQuestion | undefined,
  onDeliveryChange: (requestId: string, retained: boolean) => void,
  delivery: ComposerQuestionDelivery | undefined,
  liveRequestIds: ReadonlySet<string>,
  projectId: string | undefined,
  capabilities: Pick<
    CanopyCapabilities,
    'chatQuestionAnswer' | 'chatSecretAnswers'
  >,
): ComposerQuestionPrompt {
  const answerChatQuestion = useChatStore((s) => s.answerMcpQuestionAndWait);
  const dismissChatQuestion = useChatStore((s) => s.dismissMcpQuestionAndWait);
  const dismissQuestion = delivery?.dismiss ?? dismissChatQuestion;
  const disconnected = useChatSurfaceScope()?.disconnected === true;
  const [busy, setBusy] = useState<'answer' | 'dismiss' | null>(null);
  const { failureOf, noteFailure } = useFailures(liveRequestIds);
  const requestId = pending?.requestId ?? '';
  const activeFailure = failureOf(requestId);
  const errorKind = activeFailure?.kind ?? null;

  const deliver = useCallback(
    (attempt: FailedDelivery): void => {
      setBusy(attempt.kind === 'submit' ? 'answer' : 'dismiss');
      noteFailure(attempt.requestId);
      onDeliveryChange(attempt.requestId, true);
      void attempt
        .send()
        .then(() => onDeliveryChange(attempt.requestId, false))
        .catch((error: unknown) =>
          noteFailure(attempt.requestId, {
            ...attempt,
            refusal:
              error instanceof PairedQuestionAnswerRefusedError
                ? error.message
                : undefined,
            reason:
              error instanceof QuestionAnswerRefusedError
                ? error.reason
                : undefined,
          }),
        )
        .finally(() => setBusy(null));
    },
    [noteFailure, onDeliveryChange],
  );

  const submit = useCallback(
    (answers: RemoteControlAskUserQuestionAnswer[]): void => {
      if (!requestId) return;
      deliver({
        requestId,
        kind: 'submit',
        secret:
          pending?.questions.some((question) => question.secret === true) ===
          true,
        send: () =>
          delivery !== undefined
            ? delivery.answer(requestId, answers)
            : answerChatQuestion(
                requestId,
                answers,
                projectId === undefined
                  ? undefined
                  : mintFenceTokenFor(projectId),
              ),
      });
    },
    [
      answerChatQuestion,
      deliver,
      delivery,
      pending?.questions,
      projectId,
      requestId,
    ],
  );

  const prompt = useQuestionPrompt({
    requestId,
    questions: pending?.questions ?? NO_QUESTIONS,
    onSubmit: submit,
  });
  const { discard } = prompt;

  const skip = useCallback((): void => {
    if (!requestId) return;
    discard();
    deliver({
      requestId,
      kind: 'dismiss',
      send: () => dismissQuestion(requestId),
    });
  }, [deliver, discard, dismissQuestion, requestId]);

  const retry = useCallback((): void => {
    if (!activeFailure) return;
    discard();
    deliver(activeFailure);
  }, [activeFailure, deliver, discard]);

  const plainTextQuestion = isPlainTextQuestionPrompt(
    projectId,
    pending?.requestId,
  );
  const readOnlyHint =
    capabilities.chatQuestionAnswer !== true ||
    (capabilities.chatSecretAnswers !== true &&
      pending?.questions.some((question) => question.secret === true) === true)
      ? ANSWER_ELSEWHERE_HINT
      : activeFailure?.refusal;
  return {
    prompt,
    busy,
    errorKind,
    errorReason: activeFailure?.reason,
    disconnected,
    plainTextQuestion,
    readOnlyHint,
    skip,
    retry,
  };
}
