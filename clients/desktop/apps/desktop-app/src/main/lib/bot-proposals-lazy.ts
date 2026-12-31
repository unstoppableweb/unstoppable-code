/**
 * Main's one way to the Bot proposals code (CAN-10058): core-runtime's
 * `proposals`, `proposal-notices` and `proposal-view`, built as
 * `out/main/bot-proposals-logic.js` (see `build/main-module-leaf.ts`) and
 * loaded on first use, so they stay out of main's bundle.
 *
 * The leaf holds those three modules only. Every other module they import is
 * main's own instance, from `MAIN_MODULES`: `BotProposalError`,
 * `CanopyOperationError` and the instruction errors cross the boundary both
 * ways and are tested with `instanceof`, so a copy would turn a typed refusal
 * into `storage_failed`.
 *
 * - `check:main-bundle-eviction` refuses a static import of the three
 *   modules in main (MAIN_BUNDLE_FORBIDDEN_INPUTS).
 * - `require` and the factory call are synchronous, so two calls can't both
 *   start a load. A load that throws fails that call with its own error and
 *   keeps nothing, so the next call loads again.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  escapeInvisibleCharacters,
  screenWakeCheckCommand,
} from '@canopy/protocol/bot-wake-check';
import {
  BOT_GRANTS,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  botProposalChangeDecision,
  botProposalChangeOffersAlwaysAllow,
  botProposalPartsOf,
  botProposalSavedPart,
  botProposalSavedSentence,
  definedBotChangeKeys,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { botNameTaken } from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  applyBotInstructionsEdit,
  BotInstructionsChangeError,
  botInstructionsWritePlan,
  restoreBotInstructions,
  saveBotInstructionsEdit,
  saveNewBotInstructions,
} from '@canopy/core-runtime/node/bots/instructions-change';
import {
  botProposalOffersUndo,
  botUpdateUndo,
  mergeBotUndo,
  newerBotChangeOverlaps,
  planBotUndo,
} from '@canopy/core-runtime/node/bots/change-undo';
import {
  BOT_PROPOSAL_MAX_NOTICES,
  BOT_PROPOSAL_REFUSAL_REASONS,
  BotProposalError,
} from '@canopy/core-runtime/node/bots/proposal-store';
import { botArchiveLifecycle } from '@canopy/core-runtime/node/bots/registry-store';
import {
  wakeCheckCommandSha256,
  wakeCheckWriteOutcome,
} from '@canopy/core-runtime/node/bots/wake-check';
import { stringifyBotWatcherPayload } from '@canopy/core-runtime/node/bots/monitors';
import type * as BotProposalsLogic from './bot-proposals-logic';

export type BotProposalsLogicModule = typeof BotProposalsLogic;
export type BotProposalsLogicLoader = () => BotProposalsLogicModule;

/**
 * Each module the leaf imports, by the specifier its source uses, with the
 * values it imports. `bot-proposals-golden` checks the map against the
 * sources' imports and main's own exports.
 */
export const MAIN_MODULES: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
> = {
  '@canopy/protocol/bot-wake-check': {
    escapeInvisibleCharacters,
    screenWakeCheckCommand,
  },
  '@canopy/protocol/canopy-core': {
    BOT_GRANTS,
    BOT_INSTRUCTIONS_MAX_LENGTH,
    botProposalChangeDecision,
    botProposalChangeOffersAlwaysAllow,
    botProposalPartsOf,
    botProposalSavedPart,
    botProposalSavedSentence,
    definedBotChangeKeys,
  },
  '@canopy/protocol/chat-targets': {
    APP_ADVISOR_BOT_ID,
    APP_ADVISOR_PROJECT_ID,
    botIdForProjectId,
    isBotProjectId,
  },
  '@canopy/protocol/plans': { stableStringify },
  '@canopy/protocol/ui-labels': { botNameTaken },
  '../../runtime/errors': { CanopyOperationError },
  './instructions-change': {
    applyBotInstructionsEdit,
    BotInstructionsChangeError,
    botInstructionsWritePlan,
    restoreBotInstructions,
    saveBotInstructionsEdit,
    saveNewBotInstructions,
  },
  './change-undo': {
    botProposalOffersUndo,
    botUpdateUndo,
    mergeBotUndo,
    newerBotChangeOverlaps,
    planBotUndo,
  },
  './proposal-store': {
    BOT_PROPOSAL_MAX_NOTICES,
    BOT_PROPOSAL_REFUSAL_REASONS,
    BotProposalError,
  },
  './registry-store': { botArchiveLifecycle },
  './wake-check': { wakeCheckCommandSha256, wakeCheckWriteOutcome },
  './monitors': { stringifyBotWatcherPayload },
};

/** The leaf's `mainModule`: main's module for a specifier, or a throw. */
export function mainModule(
  specifier: unknown,
): Readonly<Record<string, unknown>> {
  if (
    typeof specifier === 'string' &&
    Object.prototype.hasOwnProperty.call(MAIN_MODULES, specifier)
  ) {
    const found = MAIN_MODULES[specifier];
    if (found !== undefined) return found;
  }
  throw new Error(
    `The Bot proposals file imports a module main does not provide: ${String(specifier)}.`,
  );
}

function isLeafFactory(
  value: unknown,
): value is (lookup: typeof mainModule) => unknown {
  return typeof value === 'function';
}

function isBotProposalsLogic(value: unknown): value is BotProposalsLogicModule {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'createBotProposalService' in value &&
    typeof value.createBotProposalService === 'function' &&
    'newBotProposalId' in value &&
    typeof value.newBotProposalId === 'function' &&
    'runBotProposalAnswer' in value &&
    typeof value.runBotProposalAnswer === 'function' &&
    'writeBotAlwaysAllow' in value &&
    typeof value.writeBotAlwaysAllow === 'function' &&
    'createBotProposalNoticeDelivery' in value &&
    typeof value.createBotProposalNoticeDelivery === 'function' &&
    'buildBotProposalView' in value &&
    typeof value.buildBotProposalView === 'function'
  );
}

/** Calls a built leaf's factory with `mainModule` and checks the result. */
export function instantiateBotProposalsLeaf(
  factory: unknown,
): BotProposalsLogicModule {
  if (!isLeafFactory(factory)) {
    throw new Error('The Bot proposals file is not a module factory.');
  }
  const built = factory(mainModule);
  if (!isBotProposalsLogic(built)) {
    throw new Error('The Bot proposals file is missing its functions.');
  }
  return built;
}

function loadBuiltBotProposalsLogic(): BotProposalsLogicModule {
  return instantiateBotProposalsLeaf(
    createRequire(__filename)(join(__dirname, 'bot-proposals-logic')),
  );
}

/** `load()` on the first call that succeeds, then the same module. */
export function lazyBotProposalsLogic(
  load: BotProposalsLogicLoader = loadBuiltBotProposalsLogic,
): BotProposalsLogicLoader {
  let loaded: BotProposalsLogicModule | null = null;
  return () => (loaded ??= load());
}

export const botProposalsLogic = lazyBotProposalsLogic();
