import { createHash } from 'node:crypto';
import {
  BOT_GRANTS,
  BOT_WORK_INSTRUCTION_DEFINITIONS,
  BOT_WORK_QUERY_DEFINITIONS,
  type BotActiveHours,
  type BotWorkApplyParams,
  type BotWorkApplyRefusal,
  type BotWorkApplyResult,
  type BotWorkFile,
  type BotWorkListParams,
  type BotWorkListResult,
  type BotSuggestionClaimParams,
  type BotSuggestionClaimResult,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  applyBotWorkChange,
  createBotWorkIds,
  filterBotWorkItems,
  holdsBotWorkSecret,
  type BotWorkIds,
  type BotWorkApplyOutcome,
} from './work';
import {
  claimBotSuggestion,
  type BotSuggestionSettings,
} from './work-suggestions';
import {
  BotWorkStoreError,
  createBotWorkStore,
  type BotWorkStore,
} from './work-store';

export interface BotWorkCheckInSettings {
  readonly enabled: boolean;
  readonly offerDismissed: boolean;
  readonly activeHours: BotActiveHours | null;
}

export interface CoreBotsWorkModuleOptions {
  readonly dataRoot: string;
  readonly isEnabled: () => boolean;
  readonly rolloutEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly botExists: (botId: BotId) => Promise<boolean>;
  readonly checkInSettings: (botId: BotId) => Promise<BotWorkCheckInSettings>;
  readonly nextDueAt?: (
    botId: BotId,
    record: BotWorkFile,
    settings: BotWorkCheckInSettings,
  ) => Promise<string | null>;
  readonly suggestionSettings?: (
    botId: BotId,
  ) => Promise<BotSuggestionSettings>;
  readonly onWritten?: (
    botId: BotId,
    change: {
      readonly kind: BotWorkApplyParams['change']['kind'];
      readonly item: BotWorkApplyResult['item'];
    },
  ) => void;
  readonly now?: () => Date;
  readonly log?: (message: string, error?: unknown) => void;
}

export interface CoreBotsWorkModuleResult {
  readonly module: RuntimeModule;
  readonly store: BotWorkStore;
  readonly ids: BotWorkIds;
}

export const CORE_BOTS_WORK_OWNER_GRANTS = [BOT_GRANTS.workWrite] as const;

const MAX_RECEIPTS = 512;

const REFUSAL_ERRORS: Readonly<
  Record<
    BotWorkApplyRefusal,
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
        | 'core.bots.workRefused';
    }
  >
> = {
  item_not_found: { kind: 'not_found', code: 'core.bots.notFound' },
  revision_conflict: { kind: 'conflict', code: 'core.bots.revisionConflict' },
  invalid_change: { kind: 'invalid_argument', code: 'core.bots.invalidInput' },
  item_limit: { kind: 'failed_precondition', code: 'core.bots.workRefused' },
  not_allowed: { kind: 'failed_precondition', code: 'core.bots.workRefused' },
  text_secret: { kind: 'failed_precondition', code: 'core.bots.workRefused' },
};

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function questionProgressId(
  botId: string,
  requestKey: string,
  itemId: string,
  revision: number,
  outcome: 'answered' | 'withdrawn',
): string {
  return (
    'upd_' +
    fingerprint([botId, requestKey, itemId, revision, outcome]).slice(0, 26)
  );
}

export function matchesBotWorkAnswer(
  botId: BotId,
  item: BotWorkApplyResult['item'],
  requestKey: string,
): boolean {
  return (
    item.status === 'active' &&
    item.updates[item.updates.length - 1]?.updateId ===
      questionProgressId(
        botId,
        requestKey,
        item.itemId,
        item.revision - 1,
        'answered',
      )
  );
}

export function createCoreBotsWorkModule(
  options: CoreBotsWorkModuleOptions,
): CoreBotsWorkModuleResult {
  const now = options.now ?? ((): Date => new Date());
  const log = (message: string, error?: unknown): void =>
    options.log?.(message, error);
  const store = createBotWorkStore({ dataRoot: options.dataRoot, now, log });
  const ids = createBotWorkIds(now);
  const receipts = new Map<
    string,
    { readonly fingerprint: string; readonly result: BotWorkApplyResult }
  >();
  let stopped = false;

  async function admit(botId: BotId): Promise<void> {
    if (options.refreshEnabled) await options.refreshEnabled();
    if (stopped || !options.isEnabled() || !options.rolloutEnabled()) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'Bot work is not available.',
        details: { reason: 'experiment_off' },
        retry: { kind: 'never' },
      });
    }
    if (!(await options.botExists(botId))) {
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
      if (!(error instanceof BotWorkStoreError)) throw error;
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.bots.storageFailed',
        message: "The Bot's work could not be read or saved.",
        details: {
          reason: 'storage_failed',
          ...(error.outcomeUnknown && { outcomeUnknown: true }),
        },
        retry: { kind: 'never' },
      });
    }
  }

  function remember(
    key: string,
    print: string,
    result: BotWorkApplyResult,
  ): void {
    receipts.delete(key);
    receipts.set(key, { fingerprint: print, result });
    while (receipts.size > MAX_RECEIPTS) {
      const oldest = receipts.keys().next().value;
      if (oldest === undefined) break;
      receipts.delete(oldest);
    }
  }

  async function list(params: BotWorkListParams): Promise<BotWorkListResult> {
    await admit(params.botId);
    if (params.afterRequestKey) {
      const key = JSON.stringify([params.botId, params.afterRequestKey]);
      const pending = applyInFlight.get(key);
      if (pending) await Promise.allSettled([pending.result]);
    }
    const record = await storage(() => store.read(params.botId));
    const settings = await options.checkInSettings(params.botId);
    const nextDueAt = options.nextDueAt
      ? await options.nextDueAt(params.botId, record, settings)
      : null;
    return {
      items: filterBotWorkItems(record.items, params.status ?? 'all'),
      checkIns: {
        enabled: settings.enabled,
        offerDismissed: settings.offerDismissed,
        activeHours:
          settings.activeHours === null
            ? null
            : { ...settings.activeHours, days: [...settings.activeHours.days] },
        nextDueAt,
      },
    };
  }

  async function applyNow(
    params: BotWorkApplyParams,
  ): Promise<BotWorkApplyResult> {
    await admit(params.botId);
    const key = JSON.stringify([params.botId, params.requestKey]);
    const print = fingerprint([params.actor, params.change]);
    const seen = receipts.get(key);
    const change = params.change;
    if (seen !== undefined) {
      if (seen.fingerprint !== print) throw keyReused('change');
      if (change.kind !== 'question') return seen.result;
    }

    const questionUpdateId =
      change.kind === 'question'
        ? questionProgressId(
            params.botId,
            params.requestKey,
            change.itemId,
            change.expectedRevision,
            change.outcome,
          )
        : undefined;
    const commit = (): Promise<BotWorkApplyOutcome> =>
      store.update<BotWorkApplyOutcome>(params.botId, (record, at) => {
        if (questionUpdateId && change.kind === 'question') {
          const item = record.items.find(
            (entry) => entry.itemId === change.itemId,
          );
          if (
            item?.revision === change.expectedRevision + 1 &&
            item.updates[item.updates.length - 1]?.updateId === questionUpdateId
          ) {
            return {
              record,
              confirmDurability: !seen,
              result: {
                ok: true,
                record,
                item,
                created: false,
                changed: !seen,
              },
            };
          }
          if (
            change.outcome === 'withdrawn' &&
            (!change.answerRequestKey ||
              !item ||
              !matchesBotWorkAnswer(
                params.botId,
                item,
                change.answerRequestKey,
              ))
          ) {
            return {
              record,
              result: {
                ok: false,
                reason: 'not_allowed',
                message: 'This answer is no longer current.',
              },
            };
          }
        }
        const applied = applyBotWorkChange(
          record,
          { actor: params.actor, change },
          at,
          questionUpdateId
            ? { ...ids, update: (): string => questionUpdateId }
            : ids,
        );
        return {
          record: applied.ok ? applied.record : record,
          result: applied,
        };
      });
    const outcome = await storage(async () => {
      try {
        return await commit();
      } catch (error) {
        if (
          questionUpdateId &&
          error instanceof BotWorkStoreError &&
          error.outcomeUnknown
        )
          return commit();
        throw error;
      }
    });
    if (!outcome.ok) {
      const error = REFUSAL_ERRORS[outcome.reason];
      throw new CanopyOperationError({
        kind: error.kind,
        code: error.code,
        message: outcome.message,
        details: { reason: outcome.reason },
        retry: { kind: 'never' },
      });
    }
    if (outcome.changed)
      options.onWritten?.(params.botId, {
        kind: change.kind,
        item: outcome.item,
      });
    const settings = await options.checkInSettings(params.botId);
    const result: BotWorkApplyResult = {
      item: outcome.item,
      created: outcome.created,
      checkIns: {
        enabled: settings.enabled,
        offerDismissed: settings.offerDismissed,
      },
    };
    remember(key, print, result);
    return result;
  }

  const claimReceipts = new Map<
    string,
    { readonly fingerprint: string; readonly result: BotSuggestionClaimResult }
  >();

  async function claimNow(
    params: BotSuggestionClaimParams,
  ): Promise<BotSuggestionClaimResult> {
    await admit(params.botId);
    const key = JSON.stringify([params.botId, params.requestKey]);
    const print = fingerprint([params.text, params.itemId ?? null]);
    const seen = claimReceipts.get(key);
    if (seen !== undefined) {
      if (seen.fingerprint === print) return seen.result;
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.bots.invalidInput',
        message: 'That request key was already used for another suggestion.',
        details: { reason: 'invalid_change' },
        retry: { kind: 'never' },
      });
    }
    if (holdsBotWorkSecret([params.text]))
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.workRefused',
        message: 'That text looks like it holds a secret, so it was not saved.',
        details: { reason: 'text_secret' },
        retry: { kind: 'never' },
      });
    const settings: BotSuggestionSettings = options.suggestionSettings
      ? await options.suggestionSettings(params.botId)
      : { suggestionsPerDay: 0, activeHours: null };
    const result = await storage(() =>
      store.update(params.botId, (record, at) =>
        claimBotSuggestion(
          record,
          {
            text: params.text,
            itemId: params.itemId ?? null,
            personRepliedSince: params.personRepliedSince,
          },
          settings,
          at,
          ids,
        ),
      ),
    );
    claimReceipts.delete(key);
    claimReceipts.set(key, { fingerprint: print, result });
    while (claimReceipts.size > MAX_RECEIPTS) {
      const oldest = claimReceipts.keys().next().value;
      if (oldest === undefined) break;
      claimReceipts.delete(oldest);
    }
    return result;
  }

  const applyInFlight = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly result: Promise<BotWorkApplyResult>;
    }
  >();
  const claimInFlight = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly result: Promise<BotSuggestionClaimResult>;
    }
  >();

  function keyReused(what: 'change' | 'suggestion'): CanopyOperationError {
    return new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.bots.invalidInput',
      message: `That request key was already used for another ${what}.`,
      details: { reason: 'invalid_change' },
      retry: { kind: 'never' },
    });
  }

  function apply(params: BotWorkApplyParams): Promise<BotWorkApplyResult> {
    const key = JSON.stringify([params.botId, params.requestKey]);
    const print = fingerprint([params.actor, params.change]);
    const pending = applyInFlight.get(key);
    if (pending !== undefined)
      return pending.fingerprint === print
        ? pending.result
        : Promise.reject(keyReused('change'));
    const result = applyNow(params).finally(() => {
      applyInFlight.delete(key);
    });
    applyInFlight.set(key, { fingerprint: print, result });
    return result;
  }

  function claim(
    params: BotSuggestionClaimParams,
  ): Promise<BotSuggestionClaimResult> {
    const key = JSON.stringify([params.botId, params.requestKey]);
    const print = fingerprint([params.text, params.itemId ?? null]);
    const pending = claimInFlight.get(key);
    if (pending !== undefined)
      return pending.fingerprint === print
        ? pending.result
        : Promise.reject(keyReused('suggestion'));
    const result = claimNow(params).finally(() => {
      claimInFlight.delete(key);
    });
    claimInFlight.set(key, { fingerprint: print, result });
    return result;
  }

  const module = defineRuntimeModule({
    name: 'core.bots.work',
    plane: 'core',
    services: [
      {
        name: 'core.bots.work',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: BOT_WORK_QUERY_DEFINITIONS,
      instructions: BOT_WORK_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.work.list': (
          params: BotWorkListParams,
        ): Promise<BotWorkListResult> => list(params),
      },
      instructions: {
        'core.bots.work.apply': (
          params: BotWorkApplyParams,
        ): Promise<BotWorkApplyResult> => apply(params),
        'core.bots.suggestions.claim': (
          params: BotSuggestionClaimParams,
        ): Promise<BotSuggestionClaimResult> => claim(params),
      },
      streams: {},
    },
  });

  return { module, store, ids };
}
