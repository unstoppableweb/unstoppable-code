import { createHash } from 'node:crypto';
import {
  BOT_DECISIONS_INSTRUCTION_DEFINITIONS,
  BOT_DECISIONS_QUERY_DEFINITIONS,
  BOT_GRANTS,
  type BotDecisionAnswerEntry,
  type BotDecisionChange,
  type BotDecisionId,
  type BotDecisionRecord,
  type BotDecisionRefusal,
  type BotDecisionsAnswerParams,
  type BotDecisionsAnswerResult,
  type BotDecisionsApplyParams,
  type BotDecisionsApplyResult,
  type BotDecisionsFile,
  type BotDecisionsListParams,
  type BotDecisionsListResult,
  type BotDecisionsReadArtifactParams,
  type BotDecisionsReadArtifactResult,
  BotDecisionsReadArtifactParamsSchema,
  type BotDecisionView,
  type BotWorkItem,
  BotDecisionsAnswerParamsSchema,
  BotDecisionsApplyParamsSchema,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  BotDecisionStoreError,
  createBotDecisionStore,
  type BotDecisionStore,
} from './decision-store';
import {
  answerBotDecision,
  applyBotDecisionChange,
  botDecisionAnswerMessage,
  botDecisionView,
  isBotDecisionOpen,
  linkBotDecisionsToWork,
  newBotDecisionId,
  type BotDecisionAnswerMessage,
  type BotDecisionRefused,
} from './decisions';
import { BotWorkStoreError } from './work-store';
import { readBotDecisionArtifactFile } from './decision-artifacts';
import {
  createBotDecisionWatch,
  type BotDecisionAlertSink,
} from './decision-watch';

export type BotDecisionDeliveryOutcome =
  | 'submitted'
  | 'already_delivered'
  | 'terminal_presenter'
  | 'parent_gone';

export interface CoreBotsDecisionsModuleOptions {
  readonly dataRoot: string;
  readonly isEnabled: () => boolean;
  readonly rolloutEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly botExists: (botId: BotId) => Promise<boolean>;
  readonly readWork: (botId: BotId) => Promise<readonly BotWorkItem[]>;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly deliver: (
    message: BotDecisionAnswerMessage,
  ) => Promise<BotDecisionDeliveryOutcome>;
  readonly canDeliver?: () => boolean;
  readonly onWritten?: (botId: BotId) => void;
  readonly alerts?: BotDecisionAlertSink;
  readonly artifactRoots?: (
    record: BotDecisionRecord,
  ) => Promise<readonly string[]>;
  readonly now?: () => Date;
  readonly log?: (message: string, error?: unknown) => void;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  readonly answerDeliveryWaitMs?: number;
  readonly deliveryRetryBaseMs?: number;
}

export interface CoreBotsDecisionsModuleResult {
  readonly module: RuntimeModule;
  readonly store: BotDecisionStore;
  flush(): Promise<void>;
  linkWork(): Promise<void>;
  removeBot(botId: BotId): Promise<void>;
  readonly recheck: () => void;
}

export const CORE_BOTS_DECISIONS_OWNER_GRANTS = [
  BOT_GRANTS.decisionsRead,
  BOT_GRANTS.decisionsWrite,
  BOT_GRANTS.decisionsAnswer,
] as const;

const MAX_DELIVERY_ATTEMPTS = 10;
type BotPassOutcome = number | 'done' | 'paused' | 'no_owner';

const DELIVERY_GIVE_UP_MS = 86_400_000;
const ANSWER_DELIVERY_WAIT_MS = 10_000;
const DELIVERY_RETRY_BASE_MS = 2_000;
const DELIVERY_RETRY_MAX_MS = 300_000;

const REFUSAL_ERRORS: Readonly<
  Record<
    BotDecisionRefusal,
    {
      readonly kind:
        | 'not_found'
        | 'conflict'
        | 'invalid_argument'
        | 'failed_precondition';
      readonly code:
        | 'core.bots.notFound'
        | 'core.bots.revisionConflict'
        | 'core.bots.invalidInput'
        | 'core.bots.decisionRefused';
    }
  >
> = {
  decision_not_found: { kind: 'not_found', code: 'core.bots.notFound' },
  revision_conflict: { kind: 'conflict', code: 'core.bots.revisionConflict' },
  not_open: { kind: 'failed_precondition', code: 'core.bots.decisionRefused' },
  open_limit: {
    kind: 'failed_precondition',
    code: 'core.bots.decisionRefused',
  },
  invalid_change: { kind: 'invalid_argument', code: 'core.bots.invalidInput' },
  invalid_answer: { kind: 'invalid_argument', code: 'core.bots.invalidInput' },
};

function fingerprint(value: unknown): string {
  return createHash('sha256')
    .update(stableStringify(value) ?? 'null')
    .digest('hex');
}

function refusalError(refusal: BotDecisionRefused): CanopyOperationError {
  const mapped = REFUSAL_ERRORS[refusal.reason];
  return new CanopyOperationError({
    kind: mapped.kind,
    code: mapped.code,
    message: refusal.message,
    details: {
      reason: refusal.reason,
      ...(refusal.currentRevision !== undefined && {
        currentRevision: refusal.currentRevision,
      }),
    },
    retry: { kind: 'never' },
  });
}

function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.bots.invalidInput',
    message: 'That request key was already used for another change.',
    details: { reason: 'invalid_change' },
    retry: { kind: 'never' },
  });
}

function requestExpired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.bots.decisionRefused',
    message:
      'That request was already applied, and its decision is no longer kept.',
    details: { reason: 'decision_not_found' },
    retry: { kind: 'never' },
  });
}

type Replayed<T> =
  | {
      readonly kind: 'replay';
      readonly record: BotDecisionRecord;
      readonly userMessageId: string | undefined;
    }
  | { readonly kind: 'applied'; readonly value: T };

function replayReceipt(
  file: BotDecisionsFile,
  key: string,
  print: string,
): {
  readonly record: BotDecisionRecord;
  readonly userMessageId: string | undefined;
} | null {
  const receipt = file.receipts.find((candidate) => candidate.key === key);
  if (receipt === undefined) return null;
  if (receipt.fingerprint !== print) throw keyReused();
  const record = file.decisions.find(
    (candidate) => candidate.decisionId === receipt.decisionId,
  );
  if (record === undefined) throw requestExpired();
  return { record, userMessageId: receipt.userMessageId };
}

export function createCoreBotsDecisionsModule(
  options: CoreBotsDecisionsModuleOptions,
): CoreBotsDecisionsModuleResult {
  const now = options.now ?? ((): Date => new Date());
  const log = (message: string, error?: unknown): void =>
    options.log?.(message, error);
  const store = createBotDecisionStore({
    dataRoot: options.dataRoot,
    log,
    ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
  });
  let stopped = false;

  function enabled(): boolean {
    return !stopped && options.isEnabled() && options.rolloutEnabled();
  }

  const watch = createBotDecisionWatch({
    store,
    isEnabled: enabled,
    botExists: options.botExists,
    now,
    onSnoozeEnded: (botId) => options.onWritten?.(botId),
    ...(options.alerts && { alerts: options.alerts }),
    log,
  });

  function written(botId: BotId): void {
    options.onWritten?.(botId);
    watch.changed();
  }

  async function admit(botId: BotId | undefined): Promise<void> {
    if (options.refreshEnabled) await options.refreshEnabled();
    if (!enabled()) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'Bot decisions are not available.',
        details: { reason: 'experiment_off' },
        retry: { kind: 'never' },
      });
    }
    if (botId !== undefined && !(await options.botExists(botId))) {
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.bots.notFound',
        message: 'There is no Bot with that ID.',
        details: { reason: 'unknown_bot' },
        retry: { kind: 'never' },
      });
    }
  }

  async function storage<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (
        !(error instanceof BotDecisionStoreError) &&
        !(error instanceof BotWorkStoreError)
      )
        throw error;
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.bots.storageFailed',
        message: "The Bot's decisions could not be read or saved.",
        details: {
          reason: 'storage_failed',
          ...(error.outcomeUnknown && { outcomeUnknown: true }),
        },
        retry: { kind: 'never' },
      });
    }
  }

  async function readArtifact(
    input: BotDecisionsReadArtifactParams,
  ): Promise<BotDecisionsReadArtifactResult> {
    const params = BotDecisionsReadArtifactParamsSchema.parse(input);
    await admit(params.botId);
    const file = await storage(() => store.read(params.botId));
    const record = file.decisions.find(
      (candidate) => candidate.decisionId === params.decisionId,
    );
    if (record === undefined)
      throw refusalError({
        ok: false,
        reason: 'decision_not_found',
        message: 'There is no decision with that ID.',
      });
    const listed = record.content.artifacts.some(
      (artifact) => artifact.kind === 'file' && artifact.path === params.path,
    );
    if (!listed || options.artifactRoots === undefined)
      return { status: 'unreadable', reason: 'not_found' };
    const roots = await options.artifactRoots(record);
    return readBotDecisionArtifactFile(roots, params.path);
  }

  async function list(
    params: BotDecisionsListParams,
  ): Promise<BotDecisionsListResult> {
    await admit(params.botId);
    const botIds =
      params.botId !== undefined
        ? [params.botId]
        : await storage(() => store.botIds());
    const status = params.status ?? 'all';
    const at = now();
    const decisions: BotDecisionView[] = [];
    for (const botId of botIds) {
      if (params.botId === undefined && !(await options.botExists(botId)))
        continue;
      const file = await storage(() => store.read(botId));
      for (const record of file.decisions) {
        const open = isBotDecisionOpen(record);
        if (status === 'open' && !open) continue;
        if (status === 'closed' && open) continue;
        decisions.push(botDecisionView(record, at));
      }
    }
    decisions.sort((left, right) =>
      right.openedAt.localeCompare(left.openedAt),
    );
    return { decisions };
  }

  const inFlight = new Map<
    string,
    { readonly fingerprint: string; readonly result: Promise<unknown> }
  >();

  function singleFlight<T>(
    key: string,
    print: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const pending = inFlight.get(key);
    if (pending !== undefined && pending.fingerprint !== print)
      return Promise.reject(keyReused());
    const started =
      pending === undefined ? run() : pending.result.then(run, run);
    const result = started.finally(() => {
      if (inFlight.get(key)?.result === result) inFlight.delete(key);
    });
    inFlight.set(key, { fingerprint: print, result });
    return result;
  }

  async function workItemIdsFor(
    botId: BotId,
    change: BotDecisionChange,
  ): Promise<ReadonlySet<string>> {
    const sent =
      change.kind === 'open'
        ? change.content.links.workItemIds
        : change.kind === 'update'
          ? change.patch.links?.workItemIds
          : undefined;
    if (sent === undefined || sent.length === 0) return new Set();
    const items = await options.readWork(botId);
    return new Set(items.map((item) => item.itemId));
  }

  async function linkBotWork(botId: BotId): Promise<void> {
    if (!(await options.botExists(botId))) return;
    const pending = (await store.read(botId)).decisions.some(
      (record) =>
        isBotDecisionOpen(record) &&
        record.content.links.workItemIds === undefined,
    );
    if (!pending) return;
    const items = await options.readWork(botId);
    if (!items.some((item) => item.status === 'needs_you')) return;
    const linked = await store.update(botId, (file) => {
      const next = linkBotDecisionsToWork(file, items);
      return { file: next ?? file, result: next !== null };
    });
    if (linked) written(botId);
  }

  async function linkWork(): Promise<void> {
    if (!enabled()) return;
    let botIds: BotId[];
    try {
      botIds = await store.botIds();
    } catch (error) {
      log('[bots] Could not list Bot decisions to link their work', error);
      return;
    }
    for (const botId of botIds) {
      try {
        await linkBotWork(botId);
      } catch (error) {
        log('[bots] Could not link Bot decisions to their work', error);
      }
    }
  }

  function apply(
    input: BotDecisionsApplyParams,
  ): Promise<BotDecisionsApplyResult> {
    const params = BotDecisionsApplyParamsSchema.parse(input);
    const key = JSON.stringify(['apply', params.botId, params.requestKey]);
    const print = fingerprint(params.change);
    return singleFlight(key, print, async () => {
      await admit(params.botId);
      const knownWorkItemIds = await storage(() =>
        workItemIdsFor(params.botId, params.change),
      );
      const outcome = await storage(() =>
        store.update(
          params.botId,
          (
            file,
          ): {
            file: BotDecisionsFile;
            result: Replayed<{
              decision: BotDecisionRecord;
              replaced: BotDecisionRecord | null;
            }>;
          } => {
            const replay = replayReceipt(file, params.requestKey, print);
            if (replay !== null)
              return { file, result: { kind: 'replay', ...replay } };
            const applied = applyBotDecisionChange(
              file,
              {
                botId: params.botId,
                change: params.change,
                receipt: { key: params.requestKey, fingerprint: print },
                knownWorkItemIds,
              },
              now(),
              newBotDecisionId,
            );
            if (!applied.ok) throw refusalError(applied);
            return {
              file: applied.file,
              result: {
                kind: 'applied',
                value: {
                  decision: applied.decision,
                  replaced: applied.replaced,
                },
              },
            };
          },
        ),
      );
      const at = now();
      if (outcome.kind === 'replay') {
        const replaced =
          outcome.record.replaces === null
            ? null
            : ((await storage(() => store.read(params.botId))).decisions.find(
                (record) => record.decisionId === outcome.record.replaces,
              ) ?? null);
        return {
          decision: botDecisionView(outcome.record, at),
          replaced:
            replaced === null || params.change.kind !== 'open'
              ? null
              : botDecisionView(replaced, at),
        };
      }
      written(params.botId);
      return {
        decision: botDecisionView(outcome.value.decision, at),
        replaced:
          outcome.value.replaced === null
            ? null
            : botDecisionView(outcome.value.replaced, at),
      };
    });
  }

  let flushing: Promise<void> | null = null;
  let flushAgain = false;
  let pendingKnown: boolean | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDueAt = 0;

  function scheduleRetry(attempts: number): void {
    if (stopped) return;
    const base = options.deliveryRetryBaseMs ?? DELIVERY_RETRY_BASE_MS;
    const delay = Math.min(
      base * 2 ** Math.max(0, attempts - 1),
      DELIVERY_RETRY_MAX_MS,
    );
    const dueAt = now().getTime() + delay;
    if (retryTimer !== null) {
      if (dueAt >= retryDueAt) return;
      clearTimeout(retryTimer);
    }
    retryDueAt = dueAt;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flush();
    }, delay);
    retryTimer.unref?.();
  }

  async function deliverEntry(
    botId: BotId,
    record: BotDecisionRecord,
    entry: BotDecisionAnswerEntry,
  ): Promise<'delivered' | 'undeliverable' | 'retry'> {
    let next: 'delivered' | 'undeliverable' | 'retry';
    const exhausted =
      entry.delivery.attempts + 1 >= MAX_DELIVERY_ATTEMPTS &&
      now().getTime() - Date.parse(entry.answeredAt) >= DELIVERY_GIVE_UP_MS;
    try {
      const outcome = await options.deliver(
        botDecisionAnswerMessage(record, entry, options.brand),
      );
      if (outcome === 'submitted' || outcome === 'already_delivered')
        next = 'delivered';
      else if (outcome === 'terminal_presenter') next = 'undeliverable';
      else next = exhausted ? 'undeliverable' : 'retry';
    } catch (error) {
      log('[bots] Could not deliver a decision answer', error);
      next = exhausted ? 'undeliverable' : 'retry';
    }
    const deliveredAt = now().toISOString();
    try {
      await store.update(botId, (current) => ({
        file: {
          ...current,
          decisions: current.decisions.map((candidate) =>
            candidate.decisionId !== record.decisionId
              ? candidate
              : {
                  ...candidate,
                  answers: candidate.answers.map((answer) =>
                    answer.delivery.userMessageId !==
                      entry.delivery.userMessageId ||
                    answer.delivery.state !== 'pending'
                      ? answer
                      : {
                          ...answer,
                          delivery: {
                            ...answer.delivery,
                            attempts: answer.delivery.attempts + 1,
                            ...(next === 'delivered' && {
                              state: 'delivered' as const,
                              deliveredAt,
                            }),
                            ...(next === 'undeliverable' && {
                              state: 'undeliverable' as const,
                            }),
                          },
                        },
                  ),
                },
          ),
        },
        result: undefined,
      }));
    } catch (error) {
      log('[bots] Could not record a decision answer delivery', error);
      return 'retry';
    }
    written(botId);
    return next;
  }

  const storageFailures = new Map<BotId | null, number>();

  function storageFailure(key: BotId | null): number {
    const failures = Math.min(
      (storageFailures.get(key) ?? 0) + 1,
      MAX_DELIVERY_ATTEMPTS,
    );
    storageFailures.set(key, failures);
    return failures;
  }

  async function deliverBotPending(botId: BotId): Promise<BotPassOutcome> {
    let file: BotDecisionsFile;
    try {
      if (!(await options.botExists(botId))) {
        storageFailures.delete(botId);
        return 'done';
      }
      file = await store.read(botId);
    } catch (error) {
      log('[bots] Could not read Bot decisions to deliver answers', error);
      return storageFailure(botId);
    }
    storageFailures.delete(botId);
    let retryAttempts: number | null = null;
    for (const record of file.decisions) {
      for (const entry of record.answers) {
        if (entry.delivery.state !== 'pending') continue;
        if (!enabled()) return 'paused';
        if (options.canDeliver && !options.canDeliver()) return 'no_owner';
        const next = await deliverEntry(botId, record, entry);
        if (next === 'retry') {
          const attempts = entry.delivery.attempts + 1;
          retryAttempts =
            retryAttempts === null
              ? attempts
              : Math.min(retryAttempts, attempts);
          break;
        }
      }
    }
    return retryAttempts ?? 'done';
  }

  const botPasses = new Map<BotId, Promise<BotPassOutcome>>();

  function passForBot(botId: BotId): Promise<BotPassOutcome> {
    const previous = botPasses.get(botId);
    const run = (): Promise<BotPassOutcome> => deliverBotPending(botId);
    const started = previous === undefined ? run() : previous.then(run, run);
    const pass: Promise<BotPassOutcome> = started
      .catch((error: unknown) => {
        log('[bots] Could not deliver decision answers', error);
        return storageFailure(botId);
      })
      .finally(() => {
        if (botPasses.get(botId) === pass) botPasses.delete(botId);
      });
    botPasses.set(botId, pass);
    return pass;
  }

  async function settleBot(botId: BotId): Promise<void> {
    const outcome = await passForBot(botId);
    if (typeof outcome === 'number') {
      pendingKnown = true;
      scheduleRetry(outcome);
    } else if (outcome === 'paused') {
      pendingKnown = true;
      scheduleRetry(MAX_DELIVERY_ATTEMPTS);
    }
  }

  async function deliverPending(): Promise<BotPassOutcome> {
    if (!enabled()) return 'paused';
    if (options.canDeliver && !options.canDeliver()) return 'no_owner';
    let botIds: BotId[];
    try {
      botIds = await store.botIds();
    } catch (error) {
      log('[bots] Could not list Bot decisions to deliver answers', error);
      return storageFailure(null);
    }
    storageFailures.delete(null);
    const outcomes = await Promise.all(botIds.map(passForBot));
    if (outcomes.includes('paused')) return 'paused';
    if (outcomes.includes('no_owner')) return 'no_owner';
    const retries = outcomes.filter(
      (outcome): outcome is number => typeof outcome === 'number',
    );
    return retries.length > 0 ? Math.min(...retries) : 'done';
  }

  async function hasPendingAnswers(): Promise<boolean> {
    try {
      for (const botId of await store.botIds()) {
        const file = await store.read(botId);
        if (
          file.decisions.some((record) =>
            record.answers.some((entry) => entry.delivery.state === 'pending'),
          )
        )
          return true;
      }
      return false;
    } catch (error) {
      log('[bots] Could not check for decision answers to deliver', error);
      return true;
    }
  }

  function flush(): Promise<void> {
    if (flushing !== null) {
      flushAgain = true;
      return flushing;
    }
    const run = async (): Promise<void> => {
      let outcome: Awaited<ReturnType<typeof deliverPending>>;
      try {
        do {
          flushAgain = false;
          outcome = await deliverPending();
        } while (flushAgain && enabled());
      } catch (error) {
        log('[bots] Could not deliver decision answers', error);
        outcome = 1;
      } finally {
        flushing = null;
      }
      if (typeof outcome === 'number') {
        pendingKnown = true;
        scheduleRetry(outcome);
      } else if (outcome === 'done') {
        pendingKnown = false;
      } else if (outcome === 'paused') {
        pendingKnown ??= await hasPendingAnswers();
        if (pendingKnown) scheduleRetry(MAX_DELIVERY_ATTEMPTS);
      }
    };
    flushing = run();
    return flushing;
  }

  function answer(
    input: BotDecisionsAnswerParams,
  ): Promise<BotDecisionsAnswerResult> {
    const params = BotDecisionsAnswerParamsSchema.parse(input);
    const key = JSON.stringify([
      'answer',
      params.botId,
      params.decisionId,
      params.requestKey,
    ]);
    const print = fingerprint([
      'answer',
      params.decisionId,
      params.expectedRevision,
      params.answer,
    ]);
    return singleFlight(key, print, async () => {
      await admit(params.botId);
      const outcome = await storage(() =>
        store.update(
          params.botId,
          (
            file,
          ): {
            file: BotDecisionsFile;
            result: Replayed<{
              decision: BotDecisionRecord;
              userMessageId: string;
            }>;
          } => {
            const replay = replayReceipt(file, params.requestKey, print);
            if (replay !== null)
              return { file, result: { kind: 'replay', ...replay } };
            const answered = answerBotDecision(
              file,
              {
                decisionId: params.decisionId,
                expectedRevision: params.expectedRevision,
                answer: params.answer,
                ...(params.answeredFrom && {
                  answeredFrom: params.answeredFrom,
                }),
                receipt: { key: params.requestKey, fingerprint: print },
              },
              now(),
            );
            if (!answered.ok) throw refusalError(answered);
            return {
              file: answered.file,
              result: {
                kind: 'applied',
                value: {
                  decision: answered.decision,
                  userMessageId: answered.entry.delivery.userMessageId,
                },
              },
            };
          },
        ),
      );
      if (outcome.kind === 'applied') {
        pendingKnown = true;
        written(params.botId);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          settleBot(params.botId),
          new Promise<void>((resolve) => {
            timer = setTimeout(
              resolve,
              options.answerDeliveryWaitMs ?? ANSWER_DELIVERY_WAIT_MS,
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const recorded =
        outcome.kind === 'replay' ? outcome.record : outcome.value.decision;
      const userMessageId =
        outcome.kind === 'replay'
          ? outcome.userMessageId
          : outcome.value.userMessageId;
      const decisionId: BotDecisionId = recorded.decisionId;
      const current =
        (await storage(() => store.read(params.botId))).decisions.find(
          (record) => record.decisionId === decisionId,
        ) ?? recorded;
      const created = current.answers.find(
        (entry) => entry.delivery.userMessageId === userMessageId,
      );
      return {
        decision: botDecisionView(current, now()),
        delivery:
          created === undefined || created.delivery.state === 'pending'
            ? 'pending'
            : created.delivery.state,
      };
    });
  }

  const module = defineRuntimeModule({
    name: 'core.bots.decisions',
    plane: 'core',
    services: [
      {
        name: 'core.bots.decisions',
        plane: 'core',
        start: (): void => watch.start(),
        stop: {
          3: (): void => {
            stopped = true;
            watch.stop();
            if (retryTimer !== null) clearTimeout(retryTimer);
            retryTimer = null;
          },
        },
      },
    ],
    definitions: {
      queries: BOT_DECISIONS_QUERY_DEFINITIONS,
      instructions: BOT_DECISIONS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.decisions.list': (
          params: BotDecisionsListParams,
        ): Promise<BotDecisionsListResult> => list(params),
        'core.bots.decisions.readArtifact': (
          params: BotDecisionsReadArtifactParams,
        ): Promise<BotDecisionsReadArtifactResult> => readArtifact(params),
      },
      instructions: {
        'core.bots.decisions.apply': (
          params: BotDecisionsApplyParams,
        ): Promise<BotDecisionsApplyResult> => apply(params),
        'core.bots.decisions.answer': (
          params: BotDecisionsAnswerParams,
        ): Promise<BotDecisionsAnswerResult> => answer(params),
      },
      streams: {},
    },
  });

  async function removeBot(botId: BotId): Promise<void> {
    await store.remove(botId);
    watch.changed();
  }

  return {
    module,
    store,
    flush,
    linkWork,
    removeBot,
    recheck: (): void => watch.changed(),
  };
}
