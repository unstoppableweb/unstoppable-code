/**
 * Pure re-export compatibility shim for Electron main visibility readers (CAN-9910).
 */
export {
  createBotVisibility,
  getBotVisibility,
  isBotsExperimentEnabled,
  projectVisible,
  readBotPinnedProjectIds,
  readMemoryBotIds,
  readVisibleBot,
  readVisibleBots,
  type BotVisibility,
  type BotVisibilityDependencies,
} from './bot-services-runtime';
