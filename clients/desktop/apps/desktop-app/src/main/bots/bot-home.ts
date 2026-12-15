/**
 * Pure re-export compatibility shim for Electron main callers (CAN-9910).
 */
export {
  BotHomeUnavailableError,
  type BotHomeAvailabilityOptions,
  type BotShareRecordOptions,
} from '@canopy/core-runtime/node/bots/bot-home';
export {
  assertBotTurnHomeAvailable,
  assertCustomBotHomeAvailable,
  assertCustomBotHomeAvailableForShareRecord,
  customBotLifecycleProbe,
  customHomeQueue,
  ensureBotTurnHome,
  flushBotInstructionsDurably,
  getBotHomeService,
  guardBotOwnedPath,
  guardCustomBotArchiveCapture,
  guardCustomBotProjectEntry,
  guardCustomBotStorage,
  readBotInstructions,
  saveBotInstructions,
  scaffoldNewBotHome,
} from './bot-services-runtime';
