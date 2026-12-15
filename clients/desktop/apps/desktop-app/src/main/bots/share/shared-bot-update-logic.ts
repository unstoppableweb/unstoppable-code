/**
 * The shared-Bot update logic main loads on first use (CAN-10050). It is
 * built as its own file, `out/main/shared-bot-update-logic.js`
 * (electron.vite.config.ts), so it stays out of main's bundle; main reaches
 * it only through `shared-bot-update-logic-lazy.ts`.
 *
 * Its imports are pure: main passes in its own error class and `provenance`,
 * so the built file holds no copy of main's state or classes.
 */
export { createSharedBotUpdateChecker } from './bot-update';
export { applySharedBotUpdate } from './bot-update-apply';
