import { useCallback, useEffect, useRef, useState } from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type {
  RemoteControlAskUserQuestion,
  RemoteControlAskUserQuestionAnswer,
} from '@canopy/protocol/remote-control/shell';
import type { CanopyCapabilities } from '@canopy/app-core';
import { useChatSurfaceScope } from '@/stores/chat/surface-store';
import { useChatStore } from '@/stores/chatStore';
import { PairedQuestionAnswerRefusedError } from '@/stores/chat/paired-computer';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import {
  useQuestionPrompt,
  type QuestionPromptState,
} from '@canopy/ui-shared/components/chat/useQuestionPrompt';

/** A waiting request the composer asks: one or more questions. */
export interface ComposerPendingQuestion {
  readonly requestId: string;
  readonly questions: readonly RemoteControlAskUserQuestion[];
}

/**
 * Where a question's answer or skip goes. Chats answer through the chat
 * store's awaited actions; App Advisor answers through its own store.
 */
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
  readonly disconnected: boolean;
  readonly plainTextQuestion: boolean;
  /**
   * Why this question can't be answered here, shown in place of its
   * answers: no answers in this scope, a secret this scope can't enter, or
   * the paired computer's refusal (CAN-8566).
   */
  readonly readOnlyHint: string | undefined;
  readonly skip: () => void;
  /** Re-sends the last answers or skip after a delivery failure. */
  readonly retry: () => void;
}

/**
 * Paired-computer pending questions render as literal text so peer-supplied
 * Markdown cannot trigger local image loads or UNC/file:// links.
 */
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

/** The request the composer asks and where its answer or skip goes. */
export interface ComposerActiveQuestion {
  readonly pending: ComposerPendingQuestion | undefined;
  /** Undefined means the chat store's awaited answer and dismiss actions. */
  readonly delivery: ComposerQuestionDelivery | undefined;
}

/**
 * Picks the composer's question, App Advisor's own first, with the delivery
 * of the store it came from. An App Advisor chat also asks through the
 * chat's MCP questions (the injected AskUserQuestion tool), which only the
 * chat store can answer or skip, so delivery follows the question's source,
 * never the kind of composer.
 */
export function selectComposerQuestion(
  appAdvisor: ComposerPendingQuestion | undefined,
  appAdvisorDelivery: ComposerQuestionDelivery,
  chat: ComposerPendingQuestion | undefined,
): ComposerActiveQuestion {
  return appAdvisor
    ? { pending: appAdvisor, delivery: appAdvisorDelivery }
    : { pending: chat, delivery: undefined };
}

/** An answer or skip that failed: its request and the exact send to retry. */
interface FailedDelivery {
  readonly requestId: string;
  readonly kind: 'submit' | 'dismiss';
  readonly send: () => Promise<unknown>;
  /** The paired computer's reason for refusing it; no retry is offered. */
  readonly refusal?: string | undefined;
}

const ANSWER_ELSEWHERE_HINT = 'Answer on the paired computer.';

/**
 * Connects a pending question to the composer's question prompt: the
 * step-by-step answer state plus its delivery (the chat store's awaited
 * answer and dismiss actions unless `delivery` says otherwise). A request
 * stays mounted (through `onDeliveryChange`) until its delivery settles, so
 * a failure keeps the prompt open with a retry. `liveRequestIds` lists every
 * request the composer can still ask; a failure is forgotten, with the
 * answer it holds, once its request is no longer among them.
 */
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
  const [failures, setFailures] = useState<ReadonlyMap<string, FailedDelivery>>(
    () => new Map(),
  );
  const requestId = pending?.requestId ?? '';
  // Failures are kept per request: another request taking the composer (an
  // App Advisor question asks first) shows no error and cannot retry one,
  // since that would settle it with the other request's answer, and its own
  // sends leave the failed request's retry in place for when it returns.
  const activeFailure = failures.get(requestId) ?? null;
  const errorKind = activeFailure?.kind ?? null;

  // A request that expired, was cancelled or settled elsewhere takes its
  // failure with it, and a failure that lands after it ended is not kept.
  const live = useRef(liveRequestIds);
  useEffect(() => {
    live.current = liveRequestIds;
    setFailures((previous) => {
      const kept = [...previous].filter(([id]) => liveRequestIds.has(id));
      return kept.length === previous.size ? previous : new Map(kept);
    });
  }, [liveRequestIds]);

  const deliver = useCallback(
    (attempt: FailedDelivery): void => {
      const record = (failed: boolean, refusal?: string): void =>
        setFailures((previous) => {
          const keep = failed && live.current.has(attempt.requestId);
          if (!keep && !previous.has(attempt.requestId)) return previous;
          const next = new Map(previous);
          if (keep) next.set(attempt.requestId, { ...attempt, refusal });
          else next.delete(attempt.requestId);
          return next;
        });
      setBusy(attempt.kind === 'submit' ? 'answer' : 'dismiss');
      record(false);
      onDeliveryChange(attempt.requestId, true);
      void attempt
        .send()
        .then(() => onDeliveryChange(attempt.requestId, false))
        .catch((error: unknown) =>
          record(
            true,
            error instanceof PairedQuestionAnswerRefusedError
              ? error.message
              : undefined,
          ),
        )
        .finally(() => setBusy(null));
    },
    [onDeliveryChange],
  );

  const submit = useCallback(
    (answers: RemoteControlAskUserQuestionAnswer[]): void => {
      if (!requestId) return;
      deliver({
        requestId,
        kind: 'submit',
        // Sent at the press (and its retry's), under the fence it mints: a
        // paired computer's answer is held to the pairing (CAN-8566).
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
    [answerChatQuestion, deliver, delivery, projectId, requestId],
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
    // The form reopens after a failure, so edits since then saved again.
    discard();
    // The same request through the same delivery it failed on.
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
    disconnected,
    plainTextQuestion,
    readOnlyHint,
    skip,
    retry,
  };
}
