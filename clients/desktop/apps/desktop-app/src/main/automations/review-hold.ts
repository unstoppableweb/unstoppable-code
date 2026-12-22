/**
 * CAN-9833 / CAN-9550: the shared Bot review hold. CAN-9910 BS-4 moved the
 * rules to `@canopy/core-runtime/node/bots` (`share/review-hold.ts`); main
 * keeps this path for its callers.
 */
export {
  BOT_TEMPLATE_REVIEW_HOLD,
  isReviewHeld,
  isSharedBotWorkflowId,
  REVIEW_HOLD_ACTION_MESSAGE,
  REVIEW_HOLD_CHANGED_MESSAGE,
  REVIEW_HOLD_DELETE_MESSAGE,
  REVIEW_HOLD_MOVE_MESSAGE,
  REVIEW_HOLD_OWN_RUN_MESSAGE,
  REVIEW_HOLD_OWN_TURN_ON_MESSAGE,
  REVIEW_HOLD_REVIEW_FIRST_MESSAGE,
  REVIEW_HOLD_RUN_MESSAGE,
  REVIEW_HOLD_SAVE_MESSAGE,
  REVIEW_HOLD_TURN_ON_MESSAGE,
  REVIEW_HOLD_UNFINISHED_MESSAGE,
  REVIEW_HOLD_WORKFLOW_ACTION_MESSAGE,
  REVIEW_HOLD_WORKFLOW_MESSAGE,
  readReviewHold,
  reviewHoldRunMessage,
  reviewHoldUpdateRefusal,
  SHARED_BOT_REVIEW_HOLD,
  SHARED_BOT_WORKFLOW_ID_PREFIX,
  sharedBotUpdateAction,
  TEMPLATE_HOLD_ACTION_MESSAGE,
  TEMPLATE_HOLD_RUN_MESSAGE,
  TEMPLATE_HOLD_TURN_ON_MESSAGE,
} from '@canopy/core-runtime/node/bots/share/review-hold';
