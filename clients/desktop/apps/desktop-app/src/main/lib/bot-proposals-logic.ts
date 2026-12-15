/**
 * Entry of the Bot proposals leaf, `out/main/bot-proposals-logic.js`
 * (CAN-10058). The leaf bundles these three modules only; every other module
 * they import is main's own, through `bot-proposals-lazy.ts`. Import only the
 * three modules here: the build refuses anything else.
 */
export {
  createBotProposalService,
  newBotProposalId,
  runBotProposalAnswer,
  writeBotAlwaysAllow,
} from '@canopy/core-runtime/node/bots/proposals';
export { createBotProposalNoticeDelivery } from '@canopy/core-runtime/node/bots/proposal-notices';
export { buildBotProposalView } from '@canopy/core-runtime/node/bots/proposal-view';
