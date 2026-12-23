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

/** What a Bot's settings say about check-ins, as the work record reads it. */
export interface BotWorkCheckInSettings {
  readonly enabled: boolean;
  readonly offerDismissed: boolean;
  /** When the Bot may check in; null is any time. */
  readonly activeHours: BotActiveHours | null;
}

export interface CoreBotsWorkModuleOptions {
  readonly dataRoot: string;
  /** The Bots gate. */
  readonly isEnabled: () => boolean;
  /** The Bot work switch (`canopy-desktop-bot-work`); on when absent. */
  readonly rolloutEnabled?: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  /** Whether the Bot exists and is not deleted. An archived Bot exists. */
  readonly botExists: (botId: BotId) => Promise<boolean>;
  /** The Bot's check-in settings; off and not dismissed until it has any. */
  readonly checkInSettings: (botId: BotId) => Promise<BotWorkCheckInSettings>;
  /** When check-ins could next pick up an item of this Bot, or null. */
  readonly nextDueAt?: (
    botId: BotId,
    record: BotWorkFile,
    settings: BotWorkCheckInSettings,
  ) => Promise<string | null>;
  /** The Bot's suggestion settings; none allowed until it has any. */
  readonly suggestionSettings?: (
    botId: BotId,
  ) => Promise<BotSuggestionSettings>;
  /** After a write lands (the panel refreshes, the timer re-arms). */
  readonly onWritten?: (botId: BotId) => void;
  readonly now?: () => Date;
  readonly log?: (message: string, error?: unknown) => void;
}

export interface CoreBotsWorkModuleResult {
  readonly module: RuntimeModule;
  readonly store: BotWorkStore;
  readonly ids: BotWorkIds;
}

/**
 * The proven desktop owner's grant for `core.bots.work.apply`. The owner
 * sets who made each change; no window or peer caller holds it.
 */
export const CORE_BOTS_WORK_OWNER_GRANTS = [BOT_GRANTS.workWrite] as const;

/** Keyed retries remembered per process; enough for any retry window. */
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

/**
 * Serves `core.bots.work.list` and `core.bots.work.apply` over the per-Bot
 * work files in `<dataRoot>/bot-work/`. The core daemon composes it; Electron
 * main's in-process dispatcher never does, so the daemon is the record's
 * only writer. Access (the Bots gate) is checked before existence.
 */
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
    if (
      stopped ||
      !options.isEnabled() ||
      (options.rolloutEnabled !== undefined && !options.rolloutEnabled())
    ) {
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
    if (seen !== undefined) {
      if (seen.fingerprint === print) return seen.result;
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.bots.invalidInput',
        message: 'That request key was already used for another change.',
        details: { reason: 'invalid_change' },
        retry: { kind: 'never' },
      });
    }
    const outcome = await storage(() =>
      store.update(params.botId, (record, at) => {
        const applied = applyBotWorkChange(
          record,
          { actor: params.actor, change: params.change },
          at,
          ids,
        );
        return {
          record: applied.ok ? applied.record : record,
          result: applied,
        };
      }),
    );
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
    if (outcome.changed) options.onWritten?.(params.botId);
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

  // A resend with the same key while the first call is still running (a
  // provider retrying a tool call) waits for that call instead of applying
  // twice; once it settles, the receipts above answer.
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
